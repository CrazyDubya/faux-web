import { D1Database } from '@cloudflare/workers-types';
import {
  Loan,
  LoanStatus,
  LoanProduct,
  LoanScheduleEntry,
  OriginateLoanRequest,
  LoanPaymentRequest,
  PayoffQuoteRequest,
  UpdateEscrowRequest,
  DisburseEscrowRequest,
  PaymentApplication,
  PayoffQuote,
  EscrowAnalysis,
  DelinquencyBucket,
  delinquencyBucketFor,
  CHARGE_OFF_DAYS_PAST_DUE,
  LATE_FEE_GRACE_DAYS,
  ESCROW_SURPLUS_REFUND_THRESHOLD,
  AccountTypeCode,
  SegmentCode,
  CurrencyCode,
  InterestType,
} from '../types';
import { generateLoanId, generateLogId, generateUUID } from '../utils/ids';
import { Errors } from '../utils/errors';
import { endOfDay, getNow } from '../utils/clock';
import { generateAccountId, isValidAccountId } from '../utils/account-id';
import {
  addMonths,
  addDays,
  daysBetween,
  daysInYear,
  toBusinessDate,
} from '../utils/dates';
import {
  generateAmortizationSchedule,
  calculateMonthlyPayment,
  dailyAccrualMicros,
  microsToCents,
  monthlyInterestCents,
  allocatePayment,
  MICROS_PER_CENT,
} from '../utils/money';
import { accountScope, AccountScope } from './account-scope';
import { createCustomerService } from './customers';
import { createLedgerService, isDuplicateKey, PostTransactionRequest } from './ledger';
import { SYSTEM_ACCOUNTS } from './system-accounts';

/**
 * Loan Servicing Service
 *
 * Originates installment credit, maintains its amortization schedule, applies
 * payments through the servicing waterfall, administers escrow, and tracks
 * delinquency.
 *
 * The loan's ledger account carries the debt as a negative balance: a
 * disbursement debits it, and each principal payment credits it back toward
 * zero. Every movement is a real double-entry posting rather than a direct
 * balance edit.
 */

/** How long a payoff quote is customarily good for. */
const PAYOFF_QUOTE_DAYS = 10;

export interface ListLoansOptions {
  scope?: AccountScope;
  customer_id?: string;
  status?: LoanStatus;
  delinquency_bucket?: DelinquencyBucket;
  limit?: number;
}

export interface AccrualResult {
  loans_accrued: number;
  total_accrued_micros: number;
}

export interface CycleResult {
  loans_advanced: number;
  late_fees_assessed: number;
  late_fee_total: number;
  charged_off: number;
  /** One message per loan that could not be advanced. */
  errors: string[];
}

export interface LoanService {
  originateLoan(request: OriginateLoanRequest, agentId?: string): Promise<Loan>;
  getLoan(loanId: string): Promise<Loan | null>;
  listLoans(options?: ListLoansOptions): Promise<Loan[]>;
  getSchedule(loanId: string): Promise<LoanScheduleEntry[]>;
  makePayment(
    loanId: string,
    request: LoanPaymentRequest,
    agentId?: string
  ): Promise<PaymentApplication>;
  getPayoffQuote(loanId: string, request?: PayoffQuoteRequest): Promise<PayoffQuote>;
  /** Pay a tax or insurance bill out of the loan's escrow balance. */
  disburseEscrow(loanId: string, request: DisburseEscrowRequest, agentId?: string): Promise<Loan>;
  updateEscrow(loanId: string, request: UpdateEscrowRequest): Promise<Loan>;
  runEscrowAnalysis(loanId: string, asOfDate?: string): Promise<EscrowAnalysis>;
  /** Accrue one day of interest across every active loan. */
  accrueInterest(businessDate: string): Promise<AccrualResult>;
  /** Advance delinquency, assess late fees, and charge off aged loans. */
  advanceCycle(businessDate: string): Promise<CycleResult>;
}

/** Ledger account type and segment used for each loan product. */
const PRODUCT_ACCOUNT_MAPPING: Record<LoanProduct, { type: AccountTypeCode; segment: SegmentCode }> = {
  PERSONAL: { type: 'LN', segment: 'RETL' },
  AUTO: { type: 'LN', segment: 'RETL' },
  STUDENT: { type: 'LN', segment: 'RETL' },
  MORTGAGE: { type: 'MG', segment: 'RETL' },
  HELOC: { type: 'LC', segment: 'RETL' },
  BUSINESS: { type: 'LN', segment: 'COMM' },
};

export function createLoanService(db: D1Database): LoanService {
  const ledger = createLedgerService(db);

  async function readFee(key: string, fallback: number): Promise<number> {
    const row = await db.prepare(`SELECT value FROM system_config WHERE key = ?`).bind(key).first();
    const parsed = row ? Number(row.value) : NaN;
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  /** Carry a changed escrow amount into every installment still to be paid. */
  async function updateScheduledEscrow(loanId: string, monthly: number): Promise<void> {
    await db
      .prepare(
        `UPDATE loan_schedule SET payment = payment - escrow + ?, escrow = ?
         WHERE loan_id = ? AND paid = 0`
      )
      .bind(monthly, monthly, loanId)
      .run();
  }

  return {
    async originateLoan(request: OriginateLoanRequest, agentId?: string) {
      // Credit cannot be extended before identity is verified.
      await createCustomerService(db).assertCanTransact(request.customer_id);

      if (request.term_months < 1) {
        throw Errors.invalidLoanTerms('Term must be at least one month');
      }

      const principal = request.principal.value;
      const currency = request.principal.currency;
      if (principal <= 0) throw Errors.invalidLoanTerms('Principal must be positive');
      if (currency !== 'FXUSD') throw Errors.currencyMismatch('FXUSD', currency);

      // Escrow is a mortgage feature; the monthly amount is one twelfth of the
      // annual tax and insurance bill.
      const escrowEnabled = Boolean(
        request.escrow && (request.escrow.annual_tax > 0 || request.escrow.annual_insurance > 0)
      );
      const annualEscrow = escrowEnabled
        ? (request.escrow?.annual_tax ?? 0) + (request.escrow?.annual_insurance ?? 0)
        : 0;
      const escrowMonthly = escrowEnabled ? Math.ceil(annualEscrow / 12) : 0;
      // RESPA permits a cushion of up to two months of disbursements.
      const escrowCushion = escrowMonthly * 2;

      const mapping = PRODUCT_ACCOUNT_MAPPING[request.product];
      const loanAccountId = generateAccountId(mapping.type, mapping.segment);
      const loanId = generateLoanId();

      const now = await getNow(db);
      const nowIso = now.toISOString();
      const originationDate = toBusinessDate(nowIso);

      // The first payment falls due the month after origination unless the
      // caller specifies otherwise.
      const firstPaymentDate =
        request.first_payment_date ??
        setDayOfMonth(addMonths(originationDate, 1), request.payment_day);
      if (firstPaymentDate <= originationDate) {
        throw Errors.validationError({
          first_payment_date: ['The first payment must fall due after today'],
        });
      }
      const maturityDate = addMonths(firstPaymentDate, request.term_months - 1);

      const paymentAmount = calculateMonthlyPayment(
        principal,
        request.interest_rate_bps,
        request.term_months
      );

      const disbursementAccountId = request.disbursement_account_id;
      if (disbursementAccountId && !isValidAccountId(disbursementAccountId)) {
        throw Errors.invalidAccountFormat(disbursementAccountId);
      }
      if (disbursementAccountId) {
        // Check before writing anything, so a bad target leaves no orphaned loan.
        const target = await ledger.getAccount(disbursementAccountId);
        if (!target) throw Errors.accountNotFound(disbursementAccountId);
        if (target.owner_id !== request.customer_id) {
          throw Errors.validationError({
            disbursement_account_id: ['Account does not belong to the borrower'],
          });
        }
        if (target.status === 'FROZEN') throw Errors.accountFrozen(disbursementAccountId);
        if (target.status === 'CLOSED') throw Errors.accountClosed(disbursementAccountId);
        const owed = await db
          .prepare(`SELECT id FROM loans WHERE account_id = ?`)
          .bind(disbursementAccountId)
          .first();
        if (owed) {
          throw Errors.validationError({
            disbursement_account_id: ['Proceeds cannot be paid into a loan'],
          });
        }
        if (target.currency !== currency) throw Errors.currencyMismatch(target.currency, currency);
      }

      // The loan account carries the debt as a negative balance. Its interest is
      // tracked on the loan, so the account itself bears none.
      await db
        .prepare(
          `INSERT INTO accounts (
            id, type, segment, owner_id, name, status, currency,
            balance_available, balance_ledger, balance_pending, balance_held,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`
        )
        .bind(
          loanAccountId,
          mapping.type,
          mapping.segment,
          request.customer_id,
          `${request.product} loan ${loanId}`,
          'ACTIVE',
          currency,
          nowIso,
          nowIso
        )
        .run();

      await db
        .prepare(
          `INSERT INTO loans (
            id, account_id, customer_id, product, status,
            original_principal, current_principal, interest_rate_bps, interest_type,
            term_months, payment_amount, payment_day,
            accrued_interest_micros, fees_due,
            escrow_enabled, escrow_balance, escrow_monthly_amount,
            escrow_annual_tax, escrow_annual_insurance, escrow_cushion,
            origination_date, first_payment_date, maturity_date, next_due_date,
            last_accrual_date, days_past_due, delinquency_bucket, payments_made,
            metadata, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'CURRENT', 0, ?, ?, ?)`
        )
        .bind(
          loanId,
          loanAccountId,
          request.customer_id,
          request.product,
          'ACTIVE',
          principal,
          principal,
          request.interest_rate_bps,
          request.interest_type,
          request.term_months,
          paymentAmount,
          request.payment_day,
          escrowEnabled ? 1 : 0,
          escrowMonthly,
          request.escrow?.annual_tax ?? 0,
          request.escrow?.annual_insurance ?? 0,
          escrowCushion,
          originationDate,
          firstPaymentDate,
          maturityDate,
          firstPaymentDate,
          originationDate,
          request.metadata ? JSON.stringify(request.metadata) : null,
          nowIso,
          nowIso
        )
        .run();

      // Materialise the amortization schedule so the borrower can see every
      // future installment from day one.
      const schedule = generateAmortizationSchedule(
        principal,
        request.interest_rate_bps,
        request.term_months,
        paymentAmount
      );

      const scheduleStatements = schedule.map((entry) =>
        db
          .prepare(
            `INSERT INTO loan_schedule (loan_id, period, due_date, payment, principal, interest, escrow, balance_after, paid)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
          )
          .bind(
            loanId,
            entry.period,
            addMonths(firstPaymentDate, entry.period - 1),
            entry.payment + escrowMonthly,
            entry.principal,
            entry.interest,
            escrowMonthly,
            entry.balance
          )
      );

      // D1 caps how much a single batch can carry, so long mortgage schedules
      // are written in chunks.
      for (let i = 0; i < scheduleStatements.length; i += 50) {
        await db.batch(scheduleStatements.slice(i, i + 50));
      }

      // Disburse into the borrower's account. With none named, proceeds go to the
      // bank's funding account: a refinance or a direct-to-dealer payoff. The
      // debit takes the loan account negative, which is the debt itself.
      await ledger.postTransaction({
        type: 'LOAN_DISBURSEMENT',
        amount: request.principal,
        debit_account: loanAccountId,
        credit_account: disbursementAccountId ?? SYSTEM_ACCOUNTS.LOAN_PRINCIPAL,
        reference: loanId,
        memo: `${request.product} loan disbursement`,
        agent_id: agentId,
        allow_overdraft: true,
      });

      const created = await this.getLoan(loanId);
      if (!created) throw Errors.internalError('Loan origination did not persist');
      return created;
    },

    async getLoan(loanId: string) {
      const row = await db.prepare(`SELECT * FROM loans WHERE id = ?`).bind(loanId).first();
      return row ? mapRowToLoan(row) : null;
    },

    async listLoans(options: ListLoansOptions = {}) {
      const scope = options.scope ?? accountScope(null);
      let query = `SELECT * FROM loans WHERE ${scope.on('account_id')}`;
      const params: unknown[] = [...scope.params()];

      if (options.customer_id) {
        query += ` AND customer_id = ?`;
        params.push(options.customer_id);
      }
      if (options.status) {
        query += ` AND status = ?`;
        params.push(options.status);
      }
      if (options.delinquency_bucket) {
        query += ` AND delinquency_bucket = ?`;
        params.push(options.delinquency_bucket);
      }

      query += ` ORDER BY created_at DESC LIMIT ?`;
      params.push(Math.min(options.limit ?? 50, 200));

      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToLoan);
    },

    async getSchedule(loanId: string) {
      const result = await db
        .prepare(`SELECT * FROM loan_schedule WHERE loan_id = ? ORDER BY period`)
        .bind(loanId)
        .all();

      return (result.results || []).map((row) => {
        const r = row as Record<string, unknown>;
        return {
          loan_id: r.loan_id as string,
          period: r.period as number,
          due_date: r.due_date as string,
          payment: r.payment as number,
          principal: r.principal as number,
          interest: r.interest as number,
          escrow: (r.escrow as number) ?? 0,
          balance_after: r.balance_after as number,
          paid: Boolean(r.paid),
          paid_at: (r.paid_at as string) ?? undefined,
        };
      });
    },

    async makePayment(loanId: string, request: LoanPaymentRequest, agentId?: string) {
      const loan = await this.getLoan(loanId);
      if (!loan) throw Errors.loanNotFound(loanId);

      if (loan.status === 'PAID_OFF' || loan.status === 'CHARGED_OFF') {
        throw Errors.loanNotActive(loanId, loan.status);
      }

      if (request.idempotency_key) {
        const existing = await db
          .prepare(`SELECT id FROM loan_payments WHERE idempotency_key = ?`)
          .bind(request.idempotency_key)
          .first();
        if (existing) throw Errors.duplicateTransaction(request.idempotency_key);
      }

      const currency = request.amount.currency;
      if (request.amount.value <= 0) throw Errors.invalidAmount('Amount must be positive');

      const accruedInterest = microsToCents(loan.accrued_interest_micros);
      const escrowDue = loan.escrow.enabled ? loan.escrow.monthly_amount : 0;

      // A payment cannot exceed what it would take to retire the loan today.
      const maxPayoff = request.principal_only
        ? loan.current_principal
        : loan.current_principal + accruedInterest + loan.fees_due;
      // The exception is a payoff quote paid early: it includes interest up to its
      // good-through date, so collect only what is owed now and leave the rest.
      const mostAccepted = request.principal_only
        ? maxPayoff
        : (await this.getPayoffQuote(loanId)).total_payoff.value;
      if (request.amount.value > mostAccepted) {
        throw Errors.paymentExceedsPayoff(loanId, maxPayoff, request.amount.value);
      }
      const paymentAmount = Math.min(request.amount.value, maxPayoff);

      // Regulation Z requires a periodic payment to cover interest, principal
      // and escrow before any fees. Whatever remains reduces principal early.
      // A full payoff skips escrow, since there is nothing left to insure.
      const isPayoff = !request.principal_only && paymentAmount === maxPayoff;
      const scheduledPrincipal = Math.min(
        loan.current_principal,
        Math.max(0, loan.payment_amount - accruedInterest)
      );
      const buckets = request.principal_only
        ? [{ name: 'extra_principal', due: loan.current_principal }]
        : [
            { name: 'interest', due: accruedInterest },
            { name: 'principal', due: scheduledPrincipal },
            { name: 'escrow', due: isPayoff ? 0 : escrowDue },
            { name: 'fees', due: loan.fees_due },
            { name: 'extra_principal', due: loan.current_principal - scheduledPrincipal },
          ];

      const { allocations, overpayment } = allocatePayment(paymentAmount, buckets);
      const applied = (name: string) => allocations.find((a) => a.name === name)?.applied ?? 0;

      const toInterest = applied('interest');
      // Near payoff the escrow share can leave more than the loan can absorb;
      // it belongs in escrow, which is refunded when the loan closes.
      const toEscrow = applied('escrow') + overpayment;
      const toPrincipal = applied('principal') + applied('extra_principal');
      const toFees = applied('fees');

      const now = await getNow(db);
      const nowIso = now.toISOString();
      const today = toBusinessDate(nowIso);

      const newPrincipal = loan.current_principal - toPrincipal;
      // Interest paid is removed from the accrual in micro-units so the
      // sub-cent remainder is preserved.
      const newAccruedMicros = loan.accrued_interest_micros - toInterest * MICROS_PER_CENT;
      const newFeesDue = loan.fees_due - toFees;
      const newEscrowBalance = loan.escrow.balance + toEscrow;
      const paidOff =
        newPrincipal === 0 && microsToCents(newAccruedMicros) === 0 && newFeesDue === 0;

      // The due date moves only when a full installment has been received.
      // Partial payments accumulate; beyond that a payment satisfies whatever
      // is already due plus at most one installment ahead.
      let credit = request.principal_only
        ? loan.installment_credit
        : loan.installment_credit + paymentAmount - toFees;
      let nextDueDate: string | null = loan.next_due_date ?? null;
      const satisfied: number[] = [];

      if (!request.principal_only && !paidOff) {
        const unpaid = (await this.getSchedule(loanId)).filter((entry) => !entry.paid);
        for (const entry of unpaid) {
          if (credit < entry.payment) break;
          if (entry.due_date > today && satisfied.length > 0) {
            // The excess already went to principal, not to later installments.
            credit = 0;
            break;
          }
          credit -= entry.payment;
          satisfied.push(entry.period);
          if (entry.due_date > today) {
            credit = 0;
            break;
          }
        }
        if (satisfied.length > 0) {
          // Past the schedule's end, any stubborn balance stays due now.
          nextDueDate = unpaid[satisfied.length]?.due_date ?? today;
        }
      }
      if (paidOff) {
        credit = 0;
        nextDueDate = null;
      }

      const daysPastDue = nextDueDate ? Math.max(0, daysBetween(nextDueDate, today)) : 0;
      const status: LoanStatus = paidOff ? 'PAID_OFF' : statusFor(daysPastDue);

      // Each destination is a separate posting so the ledger shows exactly
      // where the money went.
      const paymentId = generateLogId();
      const entries: PostTransactionRequest[] = [];
      const addEntry = (
        type: PostTransactionRequest['type'],
        value: number,
        creditAccount: string,
        label: string
      ) => {
        if (value <= 0) return;
        entries.push({
          id: generateUUID(),
          type,
          amount: { value, currency },
          debit_account: request.from_account_id,
          credit_account: creditAccount,
          reference: loanId,
          memo: `Loan payment: ${label}`,
          agent_id: agentId,
          metadata: { loan_payment_id: paymentId },
        });
      };
      addEntry('LOAN_PAYMENT', toPrincipal, loan.account_id, 'principal');
      addEntry('LOAN_PAYMENT', toInterest, SYSTEM_ACCOUNTS.LOAN_INTEREST_INCOME, 'interest');
      addEntry('ESCROW', toEscrow, SYSTEM_ACCOUNTS.ESCROW_POOL, 'escrow');
      addEntry('FEE', toFees, SYSTEM_ACCOUNTS.FEE_INCOME, 'fees');
      const transactionIds = entries.map((entry) => entry.id!);
      // The split above is only right for the balances it was computed from.
      entries[0].only_if = {
        sql: `EXISTS (SELECT 1 FROM loans WHERE id = ? AND current_principal = ?
                AND accrued_interest_micros = ? AND fees_due = ? AND escrow_balance = ?
                AND payments_made = ?)`,
        params: [
          loanId,
          loan.current_principal,
          loan.accrued_interest_micros,
          loan.fees_due,
          loan.escrow.balance,
          loan.payments_made,
        ],
      };

      if (paidOff && newEscrowBalance > 0) {
        entries.push({
          type: 'ESCROW',
          amount: { value: newEscrowBalance, currency },
          debit_account: SYSTEM_ACCOUNTS.ESCROW_POOL,
          credit_account: request.from_account_id,
          reference: loanId,
          memo: 'Escrow balance refunded at payoff',
          agent_id: agentId,
        });
      }

      const statements = [
        db
          .prepare(
            `UPDATE loans SET
              current_principal = ?, accrued_interest_micros = ?, fees_due = ?,
              installment_credit = ?, escrow_balance = ?, payments_made = payments_made + 1,
              last_payment_date = ?, next_due_date = ?, status = ?,
              days_past_due = ?, delinquency_bucket = ?, closed_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            newPrincipal,
            newAccruedMicros,
            newFeesDue,
            credit,
            paidOff ? 0 : newEscrowBalance,
            today,
            nextDueDate,
            status,
            daysPastDue,
            delinquencyBucketFor(daysPastDue),
            paidOff ? nowIso : null,
            nowIso,
            loanId
          ),
        db
          .prepare(
            `INSERT INTO loan_payments (
              id, loan_id, transaction_id, amount,
              applied_to_interest, applied_to_principal, applied_to_escrow,
              applied_to_fees, principal_after, idempotency_key, agent_id, applied_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            paymentId,
            loanId,
            transactionIds[0],
            paymentAmount,
            toInterest,
            toPrincipal,
            toEscrow,
            toFees,
            newPrincipal,
            request.idempotency_key ?? null,
            agentId ?? null,
            nowIso
          ),
      ];
      for (const period of satisfied) {
        statements.push(
          db
            .prepare(`UPDATE loan_schedule SET paid = 1, paid_at = ? WHERE loan_id = ? AND period = ?`)
            .bind(nowIso, loanId, period)
        );
      }
      if (paidOff) {
        statements.push(
          db
            .prepare(`UPDATE loan_schedule SET paid = 1, paid_at = ? WHERE loan_id = ? AND paid = 0`)
            .bind(nowIso, loanId),
          db
            .prepare(`UPDATE accounts SET status = 'CLOSED', closed_at = ?, updated_at = ? WHERE id = ?`)
            .bind(nowIso, nowIso, loan.account_id)
        );
      }

      await ledger.postBatch(entries, statements).catch((error) => {
        throw request.idempotency_key && isDuplicateKey(error)
          ? Errors.duplicateTransaction(request.idempotency_key)
          : error;
      });

      return {
        loan_id: loanId,
        payment_id: paymentId,
        transaction_ids: transactionIds,
        amount: { value: paymentAmount, currency },
        applied_to_interest: toInterest,
        applied_to_principal: toPrincipal,
        applied_to_escrow: toEscrow,
        applied_to_fees: toFees,
        principal_after: newPrincipal,
        applied_at: nowIso,
      };
    },

    async getPayoffQuote(loanId: string, request: PayoffQuoteRequest = {}) {
      const loan = await this.getLoan(loanId);
      if (!loan) throw Errors.loanNotFound(loanId);

      const today = toBusinessDate((await getNow(db)).toISOString());
      const goodThrough = request.payoff_date ?? addDays(today, PAYOFF_QUOTE_DAYS);

      if (goodThrough < today) {
        throw Errors.validationError({
          payoff_date: ['Payoff date cannot be in the past'],
        });
      }

      const currency: CurrencyCode = 'FXUSD';

      // Interest keeps accruing until the funds actually arrive.
      const perDiemMicros = dailyAccrualMicros(
        loan.current_principal,
        loan.interest_rate_bps,
        daysInYear(today)
      );
      const daysToPayoff = Math.max(0, daysBetween(today, goodThrough));
      const projectedMicros = loan.accrued_interest_micros + perDiemMicros * daysToPayoff;
      const accruedInterest = microsToCents(projectedMicros);

      // Escrow is refunded to the borrower once the payoff posts, so it is
      // disclosed here but not netted against the amount owed.
      const escrowBalance = loan.escrow.balance;
      const total = loan.current_principal + accruedInterest + loan.fees_due;

      return {
        loan_id: loanId,
        quote_date: today,
        good_through_date: goodThrough,
        principal: { value: loan.current_principal, currency },
        accrued_interest: { value: accruedInterest, currency },
        fees: { value: loan.fees_due, currency },
        escrow_balance: { value: escrowBalance, currency },
        total_payoff: { value: total, currency },
        per_diem_interest: { value: microsToCents(perDiemMicros), currency },
      };
    },

    async disburseEscrow(loanId: string, request: DisburseEscrowRequest, agentId?: string) {
      const loan = await this.getLoan(loanId);
      if (!loan) throw Errors.loanNotFound(loanId);
      if (request.amount > loan.escrow.balance) {
        throw Errors.insufficientFunds(
          SYSTEM_ACCOUNTS.ESCROW_POOL,
          loan.escrow.balance,
          request.amount
        );
      }

      await ledger.postBatch(
        [
          {
            type: 'ESCROW',
            amount: { value: request.amount, currency: 'FXUSD' },
            debit_account: SYSTEM_ACCOUNTS.ESCROW_POOL,
            credit_account: SYSTEM_ACCOUNTS.EXTERNAL,
            reference: loanId,
            memo: `Escrow ${request.purpose} paid to ${request.payee}`,
            agent_id: agentId,
            only_if: {
              sql: `(SELECT escrow_balance FROM loans WHERE id = ?) >= ?`,
              params: [loanId, request.amount],
            },
          },
        ],
        [
          db
            .prepare(
              `UPDATE loans SET escrow_balance = escrow_balance - ?, updated_at = ? WHERE id = ?`
            )
            .bind(request.amount, (await getNow(db)).toISOString(), loanId),
        ]
      );

      return (await this.getLoan(loanId))!;
    },

    async updateEscrow(loanId: string, request: UpdateEscrowRequest) {
      const loan = await this.getLoan(loanId);
      if (!loan) throw Errors.loanNotFound(loanId);

      const annualTax = request.annual_tax ?? loan.escrow.annual_tax;
      const annualInsurance = request.annual_insurance ?? loan.escrow.annual_insurance;
      const annual = annualTax + annualInsurance;
      const monthly = annual > 0 ? Math.ceil(annual / 12) : 0;

      await db
        .prepare(
          `UPDATE loans SET
            escrow_enabled = ?, escrow_annual_tax = ?, escrow_annual_insurance = ?,
            escrow_monthly_amount = ?, escrow_cushion = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(
          annual > 0 ? 1 : 0,
          annualTax,
          annualInsurance,
          monthly,
          monthly * 2,
          (await getNow(db)).toISOString(),
          loanId
        )
        .run();
      await updateScheduledEscrow(loanId, monthly);

      const updated = await this.getLoan(loanId);
      if (!updated) throw Errors.loanNotFound(loanId);
      return updated;
    },

    async runEscrowAnalysis(loanId: string, asOfDate?: string) {
      const loan = await this.getLoan(loanId);
      if (!loan) throw Errors.loanNotFound(loanId);

      if (!loan.escrow.enabled) {
        throw Errors.validationError({ loan_id: ['This loan has no escrow account'] });
      }

      const analysisDate = asOfDate ?? toBusinessDate((await getNow(db)).toISOString());
      const currency = 'FXUSD' as CurrencyCode;

      const projectedDisbursements = loan.escrow.annual_tax + loan.escrow.annual_insurance;
      // Bills are modelled as falling due on the loan's anniversary, so by now
      // the balance should hold one twelfth of a year's bills for each month
      // since the last one, plus the permitted two-month cushion.
      const [startYear, startMonth] = loan.origination_date.split('-').map(Number);
      const [year, month] = analysisDate.split('-').map(Number);
      const monthsIntoCycle = ((year - startYear) * 12 + (month - startMonth)) % 12;
      const requiredBalance =
        Math.ceil((projectedDisbursements * monthsIntoCycle) / 12) + loan.escrow.cushion;

      const difference = loan.escrow.balance - requiredBalance;
      const shortage = difference < 0 ? -difference : 0;
      const surplus = difference > 0 ? difference : 0;

      // A shortage is spread across the next twelve payments.
      const baseMonthly = Math.ceil(projectedDisbursements / 12);
      const newMonthly = shortage > 0 ? baseMonthly + Math.ceil(shortage / 12) : baseMonthly;

      // Only a surplus above the threshold must be refunded.
      const refundDue = surplus >= ESCROW_SURPLUS_REFUND_THRESHOLD ? surplus : 0;

      const now = (await getNow(db)).toISOString();

      await db
        .prepare(
          `INSERT INTO escrow_analyses (
            id, loan_id, analysis_date, current_balance, required_balance,
            projected_disbursements, shortage, surplus, new_monthly_amount,
            refund_due, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          generateLogId(),
          loanId,
          analysisDate,
          loan.escrow.balance,
          requiredBalance,
          projectedDisbursements,
          shortage,
          surplus,
          newMonthly,
          refundDue,
          now
        )
        .run();

      await db
        .prepare(
          `UPDATE loans SET escrow_monthly_amount = ?, escrow_last_analysis_date = ?, updated_at = ? WHERE id = ?`
        )
        .bind(newMonthly, analysisDate, now, loanId)
        .run();
      await updateScheduledEscrow(loanId, newMonthly);

      return {
        loan_id: loanId,
        analysis_date: analysisDate,
        current_balance: { value: loan.escrow.balance, currency },
        required_balance: { value: requiredBalance, currency },
        projected_disbursements: { value: projectedDisbursements, currency },
        shortage: { value: shortage, currency },
        surplus: { value: surplus, currency },
        new_monthly_amount: { value: newMonthly, currency },
        refund_due: { value: refundDue, currency },
      };
    },

    async accrueInterest(businessDate: string) {
      const result = await db
        .prepare(
          `SELECT id, current_principal, interest_rate_bps, last_accrual_date
           FROM loans
           WHERE status IN ('ACTIVE', 'DELINQUENT', 'DEFAULT')
             AND current_principal > 0
             AND interest_rate_bps > 0
             AND (last_accrual_date IS NULL OR last_accrual_date < ?)`
        )
        .bind(businessDate)
        .all();

      const yearLength = daysInYear(businessDate);
      let accruedCount = 0;
      let totalMicros = 0;

      for (const row of result.results || []) {
        const r = row as Record<string, unknown>;
        const loanId = r.id as string;
        const principal = r.current_principal as number;
        const rateBps = r.interest_rate_bps as number;
        const lastAccrual = (r.last_accrual_date as string) ?? businessDate;

        // Catch up any days missed since the last accrual so a skipped run
        // does not silently forgive interest.
        const elapsedDays = Math.max(0, daysBetween(lastAccrual, businessDate));
        if (elapsedDays === 0) continue;

        const perDiem = dailyAccrualMicros(principal, rateBps, yearLength);
        const accrual = perDiem * elapsedDays;

        // Unless an overlapping run has accrued these days already.
        const accrued = await db
          .prepare(
            `UPDATE loans SET
              accrued_interest_micros = accrued_interest_micros + ?,
              last_accrual_date = ?, updated_at = ?
             WHERE id = ? AND last_accrual_date IS ?`
          )
          .bind(
            accrual,
            businessDate,
            (await getNow(db)).toISOString(),
            loanId,
            (r.last_accrual_date as string) ?? null
          )
          .run();
        if (accrued.meta.changes === 0) continue;

        accruedCount++;
        totalMicros += accrual;
      }

      return { loans_accrued: accruedCount, total_accrued_micros: totalMicros };
    },

    async advanceCycle(businessDate: string) {
      const lateFee = await readFee('late_payment_fee', 3900);

      const result = await db
        .prepare(
          `SELECT id, account_id, next_due_date, days_past_due, current_principal
           FROM loans
           WHERE status IN ('ACTIVE', 'DELINQUENT', 'DEFAULT')
             AND next_due_date IS NOT NULL
             AND next_due_date < ?`
        )
        .bind(businessDate)
        .all();

      let advanced = 0;
      let feesAssessed = 0;
      let feeTotal = 0;
      let chargedOff = 0;
      const errors: string[] = [];
      const now = (await getNow(db)).toISOString();

      for (const row of result.results || []) {
        const r = row as Record<string, unknown>;
        const loanId = r.id as string;
        const nextDue = r.next_due_date as string;
        const previousDpd = r.days_past_due as number;
        const currentPrincipal = r.current_principal as number;

        const daysPastDue = Math.max(0, daysBetween(nextDue, businessDate));
        const bucket = delinquencyBucketFor(daysPastDue);

        // Closing out an old day late must not turn the count back, or the
        // grace period would lapse, and be charged for, a second time.
        if (daysPastDue < previousDpd) continue;

        // The late fee is assessed once, when the grace period lapses.
        const crossedGracePeriod =
          previousDpd < LATE_FEE_GRACE_DAYS && daysPastDue >= LATE_FEE_GRACE_DAYS;

        const status = statusFor(daysPastDue);

        // Consumer loans are written off once they reach the charge-off point.
        if (daysPastDue >= CHARGE_OFF_DAYS_PAST_DUE && currentPrincipal > 0) {
          const chargeOff = ledger.postBatch(
            [
              {
                type: 'CHARGE_OFF',
                amount: { value: currentPrincipal, currency: 'FXUSD' },
                debit_account: SYSTEM_ACCOUNTS.CHARGE_OFF,
                credit_account: r.account_id as string,
                reference: loanId,
                memo: `Charged off at ${daysPastDue} days past due`,
                idempotency_key: `system:CHARGEOFF-${loanId}`,
                effective_at: endOfDay(businessDate),
                only_if: {
                  sql: `(SELECT current_principal FROM loans WHERE id = ?) = ?`,
                  params: [loanId, currentPrincipal],
                },
              },
            ],
            [
              db
                .prepare(
                  `UPDATE loans SET status = 'CHARGED_OFF', current_principal = 0,
                    days_past_due = ?, delinquency_bucket = ?, closed_at = ?, updated_at = ?
                   WHERE id = ?`
                )
                .bind(daysPastDue, bucket, now, now, loanId),
            ]
          );

          // One loan that cannot be written off, such as a frozen one, must not
          // hold up the rest. It stays in default and is retried.
          try {
            await chargeOff;
            chargedOff++;
            advanced++;
          } catch (error) {
            errors.push(`${loanId}: ${error instanceof Error ? error.message : String(error)}`);
          }
          continue;
        }

        // Unless a payment or an overlapping run has changed it meanwhile.
        const updated = await db
          .prepare(
            `UPDATE loans SET
              days_past_due = ?, delinquency_bucket = ?, status = ?,
              fees_due = fees_due + ?, updated_at = ?
             WHERE id = ? AND days_past_due = ? AND next_due_date = ?`
          )
          .bind(
            daysPastDue,
            bucket,
            status,
            crossedGracePeriod ? lateFee : 0,
            now,
            loanId,
            previousDpd,
            nextDue
          )
          .run();
        if (updated.meta.changes === 0) continue;

        if (crossedGracePeriod) {
          feesAssessed++;
          feeTotal += lateFee;
        }
        advanced++;
      }

      return {
        loans_advanced: advanced,
        late_fees_assessed: feesAssessed,
        late_fee_total: feeTotal,
        charged_off: chargedOff,
        errors,
      };
    },
  };
}

function statusFor(daysPastDue: number): LoanStatus {
  if (daysPastDue >= 90) return 'DEFAULT';
  return daysPastDue > 0 ? 'DELINQUENT' : 'ACTIVE';
}

/** Replace the day-of-month component of a date, clamping to the month end. */
function setDayOfMonth(date: string, day: number): string {
  const [year, month] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const clamped = Math.min(day, lastDay);
  return `${date.slice(0, 7)}-${String(clamped).padStart(2, '0')}`;
}

/** Re-exported for callers that want a schedule without persisting a loan. */
export function previewAmortization(
  principalCents: number,
  annualRateBps: number,
  termMonths: number
) {
  const payment = calculateMonthlyPayment(principalCents, annualRateBps, termMonths);
  const schedule = generateAmortizationSchedule(principalCents, annualRateBps, termMonths, payment);
  const totalInterest = schedule.reduce((sum, e) => sum + e.interest, 0);

  return {
    monthly_payment: payment,
    total_interest: totalInterest,
    total_repaid: principalCents + totalInterest,
    first_period_interest: monthlyInterestCents(principalCents, annualRateBps),
    schedule,
  };
}

function mapRowToLoan(row: Record<string, unknown>): Loan {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    customer_id: row.customer_id as string,
    product: row.product as LoanProduct,
    status: row.status as LoanStatus,

    original_principal: row.original_principal as number,
    current_principal: row.current_principal as number,
    interest_rate_bps: row.interest_rate_bps as number,
    interest_type: (row.interest_type as InterestType) ?? 'FIXED',
    term_months: row.term_months as number,

    payment_amount: row.payment_amount as number,
    payment_day: row.payment_day as number,

    accrued_interest_micros: (row.accrued_interest_micros as number) ?? 0,
    fees_due: (row.fees_due as number) ?? 0,
    installment_credit: (row.installment_credit as number) ?? 0,

    escrow: {
      enabled: Boolean(row.escrow_enabled),
      balance: (row.escrow_balance as number) ?? 0,
      monthly_amount: (row.escrow_monthly_amount as number) ?? 0,
      annual_tax: (row.escrow_annual_tax as number) ?? 0,
      annual_insurance: (row.escrow_annual_insurance as number) ?? 0,
      cushion: (row.escrow_cushion as number) ?? 0,
      last_analysis_date: (row.escrow_last_analysis_date as string) ?? undefined,
    },

    origination_date: row.origination_date as string,
    first_payment_date: row.first_payment_date as string,
    maturity_date: row.maturity_date as string,
    next_due_date: (row.next_due_date as string) ?? undefined,
    last_payment_date: (row.last_payment_date as string) ?? undefined,
    last_accrual_date: (row.last_accrual_date as string) ?? undefined,

    days_past_due: (row.days_past_due as number) ?? 0,
    delinquency_bucket: (row.delinquency_bucket as DelinquencyBucket) ?? 'CURRENT',
    payments_made: (row.payments_made as number) ?? 0,

    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    closed_at: (row.closed_at as string) ?? undefined,
  };
}
