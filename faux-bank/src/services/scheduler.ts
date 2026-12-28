import { D1Database } from '@cloudflare/workers-types';
import {
  CurrencyCode,
  ERROR_CODES,
  JobRunStatus,
  MerchantSettlement,
  ScheduledJobName,
  ScheduledJobRun,
  SettlementStatus,
  MERCHANT_DISCOUNT_RATE_BPS,
  MERCHANT_PER_TRANSACTION_FEE,
} from '../types';
import { generateJobRunId, generateSettlementBatchId, generateUUID } from '../utils/ids';
import { Errors, FauxBankAPIError } from '../utils/errors';
import { endOfDay, getNow } from '../utils/clock';
import {
  addDays,
  daysInYear,
  isBusinessDay,
  isEndOfMonth,
  startOfMonth,
  toBusinessDate,
} from '../utils/dates';
import { applyBps, dailyAccrualMicros, microsRemainder, microsToCents } from '../utils/money';
import { accountScope, AccountScope } from './account-scope';
import { createCardService } from './cards';
import { createLedgerService } from './ledger';
import { createLoanService } from './loans';
import { createMerchantService } from './merchant';
import { createRegulatoryService } from './regulatory';
import { createStatementService } from './statements';
import { createTransferService } from './transfers';
import { FX_POSITION_ACCOUNTS, SYSTEM_ACCOUNTS } from './system-accounts';

/**
 * Scheduler Service
 *
 * The bank's end-of-day cycle. Every job is safe to repeat: each record it
 * touches is keyed or marked, so a retry after a partial failure picks up only
 * what was missed.
 */

/** Run every day, in this order. */
const DAILY_JOBS: ScheduledJobName[] = [
  'EXPIRE_AUTHORIZATIONS',
  'EXPIRE_CARDS',
  'PROCESS_ACH_BATCHES',
  'SETTLE_MERCHANTS',
  'ACCRUE_INTEREST',
  'ADVANCE_LOAN_CYCLE',
  'AGGREGATE_CTR',
  'DETECT_STRUCTURING',
];

/** Run additionally on the last day of a month; statements come last. */
const MONTH_END_JOBS: ScheduledJobName[] = [
  'CAPITALIZE_INTEREST',
  'ASSESS_MONTHLY_FEES',
  'GENERATE_STATEMENTS',
];

interface JobOutcome {
  processed: number;
  failed?: number;
  amount?: number;
  errors?: string[];
  details?: Record<string, unknown>;
}

export interface SchedulerService {
  runJob(jobName: ScheduledJobName, businessDate?: string, force?: boolean): Promise<ScheduledJobRun>;
  /** Run the full end-of-day cycle, skipping jobs already completed. */
  runEndOfDay(businessDate: string): Promise<ScheduledJobRun[]>;
  listRuns(options?: {
    job_name?: ScheduledJobName;
    business_date?: string;
    limit?: number;
  }): Promise<ScheduledJobRun[]>;
  listSettlements(options?: {
  scope?: AccountScope;
    merchant_account_id?: string;
    settlement_date?: string;
    limit?: number;
  }): Promise<MerchantSettlement[]>;
}

export function createSchedulerService(db: D1Database): SchedulerService {
  const ledger = createLedgerService(db);
  const loans = createLoanService(db);
  const merchant = createMerchantService(db);
  const regulatory = createRegulatoryService(db);
  const statements = createStatementService(db);

  /** Apply a step to each row, so one bad record does not stop the rest. */
  async function forEachRow(
    rows: Record<string, unknown>[],
    step: (row: Record<string, unknown>) => Promise<number | null>
  ): Promise<JobOutcome> {
    const outcome = { processed: 0, failed: 0, amount: 0, errors: [] as string[] };
    for (const row of rows) {
      try {
        const amount = await step(row);
        if (amount === null) continue;
        outcome.processed++;
        outcome.amount += amount;
      } catch (error) {
        outcome.failed++;
        outcome.errors.push(`${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return outcome;
  }

  async function readConfig(key: string, fallback: number): Promise<number> {
    const row = await db.prepare(`SELECT value FROM system_config WHERE key = ?`).bind(key).first();
    const parsed = row ? Number(row.value) : NaN;
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  /**
   * Accrue a day of interest: owed to depositors on positive balances, and by
   * credit customers on negative ones. Loans accrue on their own records.
   */
  async function accrueInterest(businessDate: string): Promise<JobOutcome> {
    const result = await db
      .prepare(
        `SELECT id, balance_ledger, interest_rate_bps, type FROM accounts
         WHERE status IN ('ACTIVE', 'FROZEN') AND interest_rate_bps > 0
           AND ((type IN ('CH', 'SV', 'MM', 'CD', 'TR') AND balance_ledger > 0)
             OR (type IN ('CC', 'LC') AND balance_ledger < 0))
           AND id NOT IN (SELECT account_id FROM loans)
           AND id NOT IN (SELECT account_id FROM interest_accruals WHERE accrual_date = ?)`
      )
      .bind(businessDate)
      .all();

    const yearLength = daysInYear(businessDate);
    const deposits = await forEachRow(result.results || [], async (row) => {
      const balance = row.balance_ledger as number;
      const rate = row.interest_rate_bps as number;
      const micros = Math.sign(balance) * dailyAccrualMicros(Math.abs(balance), rate, yearLength);
      if (micros === 0) return null;

      await db
        .prepare(
          `INSERT INTO interest_accruals (account_id, accrual_date, balance, rate_bps, accrued_micros)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(row.id as string, businessDate, balance, rate, micros)
        .run();
      return micros;
    });

    const loanResult = await loans.accrueInterest(businessDate);
    return {
      ...deposits,
      processed: deposits.processed + loanResult.loans_accrued,
      // Nothing posts until capitalization, so no value has moved yet.
      amount: 0,
      details: {
        account_accrual_micros: deposits.amount,
        loan_accrual_micros: loanResult.total_accrued_micros,
      },
    };
  }

  /** Post accrued interest, carrying the sub-cent remainder forward. */
  async function capitalizeInterest(businessDate: string): Promise<JobOutcome> {
    const result = await db
      .prepare(
        `SELECT a.id, a.currency, a.interest_carry_micros AS carry, SUM(i.accrued_micros) AS micros
         FROM interest_accruals i JOIN accounts a ON a.id = i.account_id
         WHERE i.posted = 0 AND i.accrual_date <= ? AND a.status = 'ACTIVE'
         GROUP BY a.id`
      )
      .bind(businessDate)
      .all();

    return forEachRow(result.results || [], async (row) => {
      const accountId = row.id as string;
      const currency = row.currency as CurrencyCode;
      const total = (row.micros as number) + (row.carry as number);
      const cents = microsToCents(total);
      // Under a cent stays unposted and simply joins next month's total.
      if (cents === 0) return null;

      const transactionId = generateUUID();
      const timestamp = endOfDay(businessDate);
      const income = currency === 'FXUSD' ? SYSTEM_ACCOUNTS.LOAN_INTEREST_INCOME : FX_POSITION_ACCOUNTS[currency];
      const expense = currency === 'FXUSD' ? SYSTEM_ACCOUNTS.INTEREST_EXPENSE : FX_POSITION_ACCOUNTS[currency];

      await ledger.postBatch(
        [
          {
            id: transactionId,
            type: 'INTEREST',
            amount: { value: Math.abs(cents), currency },
            debit_account: cents > 0 ? expense : accountId,
            credit_account: cents > 0 ? accountId : income,
            memo: cents > 0 ? 'Interest earned' : 'Interest charged',
            idempotency_key: `system:INTEREST-${accountId}-${businessDate}`,
            effective_at: timestamp,
            allow_overdraft: true,
          },
        ],
        [
          db
            .prepare(
              `UPDATE interest_accruals SET posted = 1, posted_transaction_id = ?, posted_at = ?
               WHERE account_id = ? AND posted = 0 AND accrual_date <= ?`
            )
            .bind(transactionId, timestamp, accountId, businessDate),
          db
            .prepare(`UPDATE accounts SET interest_carry_micros = ? WHERE id = ?`)
            .bind(microsRemainder(total), accountId),
        ]
      );
      return cents;
    });
  }

  async function assessMonthlyFees(businessDate: string): Promise<JobOutcome> {
    const month = businessDate.slice(0, 7);
    const result = await db
      .prepare(
        `SELECT id, monthly_fee FROM accounts
         WHERE status = 'ACTIVE' AND monthly_fee > 0 AND currency = 'FXUSD'
           AND owner_id NOT IN ('SYSTEM', 'EXTERNAL') AND date(created_at) <= ?
           AND NOT EXISTS (
             SELECT 1 FROM transactions t WHERE t.idempotency_key = 'system:MONTHLYFEE-' || accounts.id || '-' || ?
           )`
      )
      .bind(businessDate, month)
      .all();

    return forEachRow(result.results || [], async (row) => {
      const fee = row.monthly_fee as number;
      await ledger.postTransaction({
        type: 'FEE',
        amount: { value: fee, currency: 'FXUSD' },
        debit_account: row.id as string,
        credit_account: SYSTEM_ACCOUNTS.FEE_INCOME,
        memo: `Monthly maintenance fee ${month}`,
        idempotency_key: `system:MONTHLYFEE-${row.id}-${month}`,
        effective_at: endOfDay(businessDate),
        allow_overdraft: true,
      });
      return fee;
    });
  }

  async function generateStatements(businessDate: string): Promise<JobOutcome> {
    const periodStart = startOfMonth(businessDate);
    const result = await db
      .prepare(
        `SELECT id FROM accounts
         WHERE owner_id NOT IN ('SYSTEM', 'EXTERNAL') AND date(created_at) <= ?
           AND (closed_at IS NULL OR date(closed_at) >= ?)`
      )
      .bind(businessDate, periodStart)
      .all();

    return forEachRow(result.results || [], async (row) => {
      await statements.generateStatement(row.id as string, periodStart, businessDate);
      return 0;
    });
  }

  /** Total each merchant's day and withhold processing fees. */
  async function settleMerchants(businessDate: string): Promise<JobOutcome> {
    const rateBps = await readConfig('merchant_discount_rate_bps', MERCHANT_DISCOUNT_RATE_BPS);
    const perItem = await readConfig('merchant_per_transaction_fee', MERCHANT_PER_TRANSACTION_FEE);

    const result = await db
      .prepare(
        `SELECT a.id, a.currency,
           SUM(CASE WHEN t.type = 'CAPTURE' THEN t.amount ELSE 0 END) AS sales,
           SUM(CASE WHEN t.type = 'REFUND' THEN t.amount ELSE 0 END) AS refunds,
           SUM(CASE WHEN t.type = 'CHARGEBACK' THEN t.amount ELSE 0 END) AS chargebacks,
           SUM(CASE WHEN t.type = 'CAPTURE' THEN 1 ELSE 0 END) AS sale_count,
           COUNT(*) AS entries
         FROM transactions t
         JOIN accounts a ON a.type = 'MC' AND (
           (t.type = 'CAPTURE' AND a.id = t.credit_account_id) OR
           (t.type IN ('REFUND', 'CHARGEBACK') AND a.id = t.debit_account_id))
         WHERE t.status = 'POSTED' AND date(t.created_at) = ?1
           AND a.id NOT IN (
             SELECT merchant_account_id FROM merchant_settlements WHERE settlement_date = ?1)
         GROUP BY a.id`
      )
      .bind(businessDate)
      .all();

    return forEachRow(result.results || [], async (row) => {
      const merchantId = row.id as string;
      const currency = row.currency as CurrencyCode;
      const sales = row.sales as number;
      const refunds = row.refunds as number;
      const chargebacks = row.chargebacks as number;
      const fees = applyBps(sales, rateBps) + perItem * (row.sale_count as number);
      const net = sales - refunds - chargebacks - fees;
      const settlementId = generateSettlementBatchId();
      const feeId = fees > 0 ? generateUUID() : null;
      const timestamp = endOfDay(businessDate);

      const record = db
        .prepare(
          `INSERT INTO merchant_settlements (
            id, merchant_account_id, settlement_date, status, gross_sales, refunds,
            chargebacks, fees, net_amount, transaction_count, currency, funded_at,
            transaction_id, created_at
          ) VALUES (?, ?, ?, 'FUNDED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          settlementId,
          merchantId,
          businessDate,
          sales,
          refunds,
          chargebacks,
          fees,
          net,
          row.entries as number,
          currency,
          timestamp,
          feeId,
          timestamp
        );

      if (feeId) {
        await ledger.postBatch(
          [
            {
              id: feeId,
              type: 'FEE',
              amount: { value: fees, currency },
              debit_account: merchantId,
              credit_account:
                currency === 'FXUSD' ? SYSTEM_ACCOUNTS.FEE_INCOME : FX_POSITION_ACCOUNTS[currency],
              reference: settlementId,
              memo: `Card processing fees ${businessDate}`,
              effective_at: timestamp,
              allow_overdraft: true,
            },
          ],
          [record]
        );
      } else {
        await record.run();
      }
      return net;
    });
  }

  async function execute(jobName: ScheduledJobName, businessDate: string): Promise<JobOutcome> {
    switch (jobName) {
      case 'ACCRUE_INTEREST':
        return accrueInterest(businessDate);
      case 'CAPITALIZE_INTEREST':
        return capitalizeInterest(businessDate);
      case 'ASSESS_MONTHLY_FEES':
        return assessMonthlyFees(businessDate);
      case 'GENERATE_STATEMENTS':
        return generateStatements(businessDate);
      case 'SETTLE_MERCHANTS':
        return settleMerchants(businessDate);
      case 'EXPIRE_AUTHORIZATIONS': {
        const result = await merchant.expireAuthorizations(endOfDay(businessDate));
        return { processed: result.expired, amount: result.released };
      }
      case 'EXPIRE_CARDS':
        return {
          processed: await createCardService(db).expireCards(new Date(endOfDay(businessDate))),
        };
      case 'PROCESS_ACH_BATCHES': {
        // The ACH operator is closed on weekends and holidays.
        if (!isBusinessDay(businessDate)) return { processed: 0 };
        const result = await createTransferService(db).processBatches(businessDate);
        return {
          processed: result.entries_settled,
          amount: result.total_settled,
          details: { ...result },
        };
      }
      case 'ADVANCE_LOAN_CYCLE': {
        const result = await loans.advanceCycle(businessDate);
        return {
          processed: result.loans_advanced,
          failed: result.errors.length,
          errors: result.errors,
          amount: result.late_fee_total,
          details: { ...result },
        };
      }
      case 'AGGREGATE_CTR': {
        const result = await regulatory.aggregateCtrs(businessDate);
        return {
          processed: result.reports_created + result.reports_updated,
          amount: result.total_reported,
        };
      }
      case 'DETECT_STRUCTURING': {
        const result = await regulatory.detectStructuring(businessDate);
        return { processed: result.reports_created };
      }
    }
  }

  return {
    async runJob(jobName: ScheduledJobName, businessDate?: string, force: boolean = false) {
      const now = await getNow(db);
      const today = toBusinessDate(now.toISOString());
      const date = businessDate ?? addDays(today, -1);
      // Closing a day early would miss whatever still happens in it.
      if (date >= today) {
        throw Errors.validationError({ business_date: ['That day has not ended yet'] });
      }

      const completed = await db
        .prepare(
          `SELECT id FROM scheduled_job_runs
           WHERE job_name = ? AND business_date = ? AND status = 'COMPLETED'`
        )
        .bind(jobName, date)
        .first();
      if (completed) {
        if (!force) throw Errors.jobAlreadyRun(jobName, date);
        await db
          .prepare(`UPDATE scheduled_job_runs SET status = 'SUPERSEDED' WHERE id = ?`)
          .bind(completed.id as string)
          .run();
      }

      const runId = generateJobRunId();
      await db
        .prepare(
          `INSERT INTO scheduled_job_runs (id, job_name, business_date, status, started_at)
           VALUES (?, ?, ?, 'RUNNING', ?)`
        )
        .bind(runId, jobName, date, now.toISOString())
        .run();

      let outcome: JobOutcome;
      try {
        outcome = await execute(jobName, date);
      } catch (error) {
        outcome = {
          processed: 0,
          failed: 1,
          errors: [error instanceof Error ? error.message : String(error)],
        };
      }

      // Any failed record leaves the run FAILED so the next attempt retries it.
      const finish = async (status: JobRunStatus) =>
        db
        .prepare(
          `UPDATE scheduled_job_runs SET
            status = ?, records_processed = ?, records_failed = ?, total_amount = ?,
            error = ?, details = ?, completed_at = ?
           WHERE id = ?`
        )
        .bind(
          status,
          outcome.processed,
          outcome.failed ?? 0,
          outcome.amount ?? 0,
          outcome.errors?.length ? outcome.errors.join('; ').slice(0, 1000) : null,
          outcome.details ? JSON.stringify(outcome.details) : null,
          (await getNow(db)).toISOString(),
          runId
        )
        .run();
      await finish(outcome.failed ? 'FAILED' : 'COMPLETED').catch((error) => {
        // Only one run a day may stand as completed, and an overlapping one is.
        if (!/UNIQUE constraint failed: scheduled_job_runs/.test(String(error))) throw error;
        return finish('SUPERSEDED');
      });

      const row = await db
        .prepare(`SELECT * FROM scheduled_job_runs WHERE id = ?`)
        .bind(runId)
        .first();
      return mapRowToRun(row!);
    },

    async runEndOfDay(businessDate: string) {
      const jobs = isEndOfMonth(businessDate) ? [...DAILY_JOBS, ...MONTH_END_JOBS] : DAILY_JOBS;
      const done = new Set(
        (await this.listRuns({ business_date: businessDate, limit: 200 }))
          .filter((run) => run.status === 'COMPLETED')
          .map((run) => run.job_name)
      );

      const runs: ScheduledJobRun[] = [];
      for (const job of jobs) {
        if (done.has(job)) continue;
        try {
          runs.push(await this.runJob(job, businessDate));
        } catch (error) {
          // An overlapping cycle got to this one first.
          if (!(error instanceof FauxBankAPIError && error.code === ERROR_CODES.JOB_ALREADY_RUN)) throw error;
        }
      }
      return runs;
    },

    async listRuns(options = {}) {
      let query = `SELECT * FROM scheduled_job_runs WHERE 1 = 1`;
      const params: unknown[] = [];
      if (options.job_name) {
        query += ` AND job_name = ?`;
        params.push(options.job_name);
      }
      if (options.business_date) {
        query += ` AND business_date = ?`;
        params.push(options.business_date);
      }
      query += ` ORDER BY business_date DESC, started_at DESC LIMIT ?`;
      params.push(Math.min(options.limit ?? 50, 200));

      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToRun);
    },

    async listSettlements(options = {}) {
      const scope = options.scope ?? accountScope(null);
      let query = `SELECT * FROM merchant_settlements WHERE ${scope.on('merchant_account_id')}`;
      const params: unknown[] = [...scope.params()];
      if (options.merchant_account_id) {
        query += ` AND merchant_account_id = ?`;
        params.push(options.merchant_account_id);
      }
      if (options.settlement_date) {
        query += ` AND settlement_date = ?`;
        params.push(options.settlement_date);
      }
      query += ` ORDER BY settlement_date DESC LIMIT ?`;
      params.push(Math.min(options.limit ?? 50, 200));

      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToSettlement);
    },
  };
}

/** How many past days a nightly run looks back over. */
const CATCH_UP_DAYS = 7;

/**
 * Cron entry point: closes out the day that has just ended, after any recent
 * day that was missed or left with failed jobs. Jobs already done are skipped.
 */
export async function runScheduledCycle(db: D1Database): Promise<ScheduledJobRun[]> {
  const today = toBusinessDate((await getNow(db)).toISOString());
  const yesterday = addDays(today, -1);
  const first = await db
    .prepare(`SELECT MIN(business_date) AS day FROM scheduled_job_runs WHERE business_date >= ?`)
    .bind(addDays(today, -CATCH_UP_DAYS))
    .first();
  const earlier = await db
    .prepare(`SELECT 1 AS found FROM scheduled_job_runs WHERE business_date < ?`)
    .bind(addDays(today, -CATCH_UP_DAYS))
    .first();

  // A bank that has run before owes every day since; a new one only yesterday.
  let day = earlier ? addDays(today, -CATCH_UP_DAYS) : ((first?.day as string) ?? yesterday);
  const scheduler = createSchedulerService(db);
  const runs: ScheduledJobRun[] = [];
  for (; day < today; day = addDays(day, 1)) runs.push(...(await scheduler.runEndOfDay(day)));
  return runs;
}

function mapRowToRun(row: Record<string, unknown>): ScheduledJobRun {
  return {
    id: row.id as string,
    job_name: row.job_name as ScheduledJobName,
    business_date: row.business_date as string,
    status: row.status as JobRunStatus,
    records_processed: row.records_processed as number,
    records_failed: row.records_failed as number,
    total_amount: row.total_amount as number,
    error: (row.error as string) ?? undefined,
    details: row.details ? JSON.parse(row.details as string) : undefined,
    started_at: row.started_at as string,
    completed_at: (row.completed_at as string) ?? undefined,
  };
}

function mapRowToSettlement(row: Record<string, unknown>): MerchantSettlement {
  const amount = (key: string) => ({
    value: row[key] as number,
    currency: row.currency as CurrencyCode,
  });
  return {
    id: row.id as string,
    merchant_account_id: row.merchant_account_id as string,
    settlement_date: row.settlement_date as string,
    status: row.status as SettlementStatus,
    gross_sales: amount('gross_sales'),
    refunds: amount('refunds'),
    chargebacks: amount('chargebacks'),
    fees: amount('fees'),
    net_amount: amount('net_amount'),
    transaction_count: row.transaction_count as number,
    funded_at: (row.funded_at as string) ?? undefined,
    transaction_id: (row.transaction_id as string) ?? undefined,
    created_at: row.created_at as string,
  };
}
