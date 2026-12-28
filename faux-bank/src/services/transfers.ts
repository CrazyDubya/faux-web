import { D1Database } from '@cloudflare/workers-types';
import {
  AchTransfer,
  AchTransferStatus,
  AchBatch,
  AchBatchStatus,
  AchDirection,
  AchSecCode,
  AchSettlementSpeed,
  AchReturnCode,
  ACH_RETURN_CODES,
  SAME_DAY_ACH_LIMIT,
  CreateAchTransferRequest,
  ReturnAchTransferRequest,
  WireTransfer,
  WireStatus,
  WireType,
  CreateWireTransferRequest,
  RecallWireRequest,
  Counterparty,
  WireBeneficiary,
  CurrencyCode,
} from '../types';
import {
  generateAchTransferId,
  generateAchBatchId,
  generateTraceNumber,
  generateWireId,
  generateImad,
  generateOmad,
  generateUUID,
} from '../utils/ids';
import { Errors, FauxBankAPIError } from '../utils/errors';
import { endOfDay, getNow } from '../utils/clock';
import { isValidAccountId } from '../utils/account-id';
import {
  addBusinessDays,
  addDays,
  isBusinessDay,
  nextBusinessDay,
  toBusinessDate,
} from '../utils/dates';
import { createLedgerService, isDuplicateKey, PostTransactionRequest } from './ledger';
import { createRegulatoryService } from './regulatory';
import { accountScope, AccountScope } from './account-scope';
import { createCustomerService } from './customers';
import { assertNetworkAvailable } from './failure-injection';
import { SYSTEM_ACCOUNTS } from './system-accounts';

/**
 * External Transfer Service
 *
 * ACH entries queue into batches that settle on a business-day calendar and
 * may be returned by the receiving institution within a code-specific window.
 * Wires clear sanctions screening, settle same-day, and are final once
 * settled — reversing one requires a recall the beneficiary bank may refuse.
 */

/**
 * Same Day ACH closes its final window in the late afternoon Eastern time.
 * Entries submitted after the cutoff roll to the next banking day.
 */
export const SAME_DAY_CUTOFF_UTC_HOUR = 21;

export interface ListAchOptions {
  scope?: AccountScope;
  account_id?: string;
  status?: AchTransferStatus;
  direction?: AchDirection;
  limit?: number;
}

export interface ListWireOptions {
  scope?: AccountScope;
  account_id?: string;
  status?: WireStatus;
  limit?: number;
}

export interface BatchProcessingResult {
  batches_submitted: number;
  batches_settled: number;
  entries_settled: number;
  total_settled: number;
}

export interface TransferService {
  // ACH
  createAchTransfer(request: CreateAchTransferRequest, agentId?: string): Promise<AchTransfer>;
  getAchTransfer(transferId: string): Promise<AchTransfer | null>;
  listAchTransfers(options?: ListAchOptions): Promise<AchTransfer[]>;
  cancelAchTransfer(transferId: string): Promise<AchTransfer>;
  returnAchTransfer(
    transferId: string,
    request: ReturnAchTransferRequest,
    agentId?: string
  ): Promise<AchTransfer>;
  /** Submit open batches at cutoff and settle batches reaching their effective date. */
  processBatches(businessDate: string): Promise<BatchProcessingResult>;
  listBatches(options?: { status?: AchBatchStatus; limit?: number }): Promise<AchBatch[]>;

  // Wires
  createWireTransfer(request: CreateWireTransferRequest, agentId?: string): Promise<WireTransfer>;
  getWireTransfer(wireId: string): Promise<WireTransfer | null>;
  listWireTransfers(options?: ListWireOptions): Promise<WireTransfer[]>;
  /** Release a wire that has cleared screening, settling it same-day. */
  releaseWire(wireId: string, agentId?: string): Promise<WireTransfer>;
  rejectWire(wireId: string, reason: string): Promise<WireTransfer>;
  recallWire(wireId: string, request: RecallWireRequest, agentId?: string): Promise<WireTransfer>;
}

/**
 * Validate an ABA routing number's check digit.
 *
 * The weighted sum 3·(d1+d4+d7) + 7·(d2+d5+d8) + 1·(d3+d6+d9) must be a
 * multiple of ten.
 */
export function isValidRoutingNumber(routingNumber: string): boolean {
  if (!/^\d{9}$/.test(routingNumber)) return false;

  const d = routingNumber.split('').map(Number);
  const checksum =
    3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + 1 * (d[2] + d[5] + d[8]);

  return checksum % 10 === 0;
}

export function createTransferService(db: D1Database): TransferService {
  const ledger = createLedgerService(db);
  const regulatory = createRegulatoryService(db);
  const customers = createCustomerService(db);

  /** Find or open the batch an entry belongs to. */
  async function resolveBatch(
    speed: AchSettlementSpeed,
    effectiveDate: string
  ): Promise<string> {
    // Two requests may open the day's batch at once; the loser joins the winner's.
    await db
      .prepare(
        `INSERT OR IGNORE INTO ach_batches (id, status, settlement_speed, effective_date, created_at)
         VALUES (?, 'OPEN', ?, ?, ?)`
      )
      .bind(generateAchBatchId(), speed, effectiveDate, (await getNow(db)).toISOString())
      .run();
    const batch = await db
      .prepare(
        `SELECT id FROM ach_batches
         WHERE settlement_speed = ? AND effective_date = ? AND status = 'OPEN'`
      )
      .bind(speed, effectiveDate)
      .first();
    if (!batch) throw Errors.conflict();
    return batch.id as string;
  }

  /** Report a key taken by a simultaneous request like one found beforehand. */
  const orDuplicate = (key: string | undefined) => (error: unknown) => {
    throw key && isDuplicateKey(error) ? Errors.duplicateTransaction(key) : error;
  };

  async function readFee(key: string, fallback: number): Promise<number> {
    const row = await db
      .prepare(`SELECT value FROM system_config WHERE key = ?`)
      .bind(key)
      .first();
    const parsed = row ? Number(row.value) : NaN;
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  return {
    async createAchTransfer(request: CreateAchTransferRequest, agentId?: string) {
      if (!isValidAccountId(request.account_id)) {
        throw Errors.invalidAccountFormat(request.account_id);
      }

      if (!isValidRoutingNumber(request.counterparty.routing_number)) {
        throw Errors.invalidRoutingNumber(request.counterparty.routing_number);
      }

      if (
        request.settlement_speed === 'SAME_DAY' &&
        request.amount.value > SAME_DAY_ACH_LIMIT
      ) {
        throw Errors.sameDayLimitExceeded(SAME_DAY_ACH_LIMIT, request.amount.value);
      }

      if (request.idempotency_key) {
        const duplicate = await db
          .prepare(`SELECT id FROM ach_transfers WHERE idempotency_key = ?`)
          .bind(request.idempotency_key)
          .first();
        if (duplicate) throw Errors.duplicateTransaction(request.idempotency_key);
      }

      const account = await ledger.getAccount(request.account_id);
      if (!account) throw Errors.accountNotFound(request.account_id);
      if (account.status === 'FROZEN') throw Errors.accountFrozen(request.account_id);
      if (account.status === 'CLOSED') throw Errors.accountClosed(request.account_id);
      if (request.amount.value <= 0) throw Errors.invalidAmount('Amount must be positive');
      if (request.amount.currency !== account.currency || account.currency !== 'FXUSD') {
        throw Errors.currencyMismatch('FXUSD', request.amount.currency);
      }
      await customers.assertCanTransact(account.owner_id);
      await assertNetworkAvailable(db, 'FAUXACH', request.amount.value);

      const screening = await regulatory.screenName({
        name: request.counterparty.name,
        context: 'ACH_TRANSFER',
        customer_id: account.owner_id,
      });
      const cleared =
        screening.status === 'CLEAR' ||
        (screening.status === 'POTENTIAL_MATCH' &&
          (await regulatory.wasCleared(account.owner_id, request.counterparty.name)));
      if (!cleared) {
        throw Errors.sanctionsMatch(
          request.counterparty.name,
          screening.highest_score,
          screening.id
        );
      }

      const now = await getNow(db);
      const today = toBusinessDate(now.toISOString());
      const effectiveDate = resolveEffectiveDate(
        request.effective_date ?? today,
        request.settlement_speed,
        now
      );

      const transferId = generateAchTransferId();
      const batchId = await resolveBatch(request.settlement_speed, effectiveDate);
      const traceNumber = generateTraceNumber();
      const nowIso = now.toISOString();

      // An outbound credit debits the customer immediately and parks the funds
      // in settlement until they leave the bank. An inbound debit posts nothing
      // until it settles, because the money has not arrived yet.
      const transactionId = request.direction === 'CREDIT' ? generateUUID() : undefined;
      const entries: PostTransactionRequest[] = [];
      if (transactionId) {
        entries.push({
          id: transactionId,
          type: 'ACH_CREDIT',
          amount: request.amount,
          debit_account: request.account_id,
          credit_account: SYSTEM_ACCOUNTS.ACH_SETTLEMENT,
          reference: transferId,
          memo: request.company_entry_description ?? `ACH credit to ${request.counterparty.name}`,
          agent_id: agentId,
        });
      }

      const returnInfo = ACH_RETURN_CODES.R01;
      const returnDeadline = addBusinessDays(effectiveDate, returnInfo.return_window_days);

      // The posting, the transfer and the batch totals land together.
      await ledger.postBatch(entries, [
        db
          .prepare(
            `INSERT INTO ach_transfers (
              id, account_id, direction, sec_code, settlement_speed, status,
              amount, currency,
              counterparty_name, counterparty_routing_number, counterparty_account_last4,
              counterparty_account_type, counterparty_institution,
              trace_number, batch_id, effective_date, return_deadline,
              company_entry_description, addenda, transaction_id,
              agent_id, idempotency_key, metadata, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            transferId,
            request.account_id,
            request.direction,
            request.sec_code,
            request.settlement_speed,
            'PENDING',
            request.amount.value,
            request.amount.currency,
            request.counterparty.name,
            request.counterparty.routing_number,
            request.counterparty.account_last4,
            request.counterparty.account_type,
            request.counterparty.institution_name ?? null,
            traceNumber,
            batchId,
            effectiveDate,
            returnDeadline,
            request.company_entry_description ?? null,
            request.addenda ?? null,
            transactionId ?? null,
            agentId ?? null,
            request.idempotency_key ?? null,
            request.metadata ? JSON.stringify(request.metadata) : null,
            nowIso,
            nowIso
          ),
        db
          .prepare(
            `UPDATE ach_batches SET
              entry_count = entry_count + 1,
              total_credits = total_credits + ?,
              total_debits = total_debits + ?
             WHERE id = ?`
          )
          .bind(
            request.direction === 'CREDIT' ? request.amount.value : 0,
            request.direction === 'DEBIT' ? request.amount.value : 0,
            batchId
          ),
      ]).catch(orDuplicate(request.idempotency_key));

      const created = await this.getAchTransfer(transferId);
      if (!created) throw Errors.internalError('ACH transfer did not persist');
      return created;
    },

    async getAchTransfer(transferId: string) {
      const row = await db
        .prepare(`SELECT * FROM ach_transfers WHERE id = ?`)
        .bind(transferId)
        .first();
      return row ? mapRowToAch(row) : null;
    },

    async listAchTransfers(options: ListAchOptions = {}) {
      const scope = options.scope ?? accountScope(null);
      let query = `SELECT * FROM ach_transfers WHERE ${scope.on('account_id')}`;
      const params: unknown[] = [...scope.params()];

      if (options.account_id) {
        query += ` AND account_id = ?`;
        params.push(options.account_id);
      }
      if (options.status) {
        query += ` AND status = ?`;
        params.push(options.status);
      }
      if (options.direction) {
        query += ` AND direction = ?`;
        params.push(options.direction);
      }

      query += ` ORDER BY created_at DESC LIMIT ?`;
      params.push(Math.min(options.limit ?? 50, 200));

      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToAch);
    },

    async cancelAchTransfer(transferId: string) {
      const transfer = await this.getAchTransfer(transferId);
      if (!transfer) throw Errors.transferNotFound(transferId);

      // Once an entry is in a submitted batch it is with the operator and can
      // only come back as a return.
      if (transfer.status !== 'PENDING') {
        throw Errors.transferNotCancelable(transferId, transfer.status);
      }

      const now = (await getNow(db)).toISOString();

      // Everything depends on the entry still being pending as it is written, so
      // it cannot also be submitted, or taken out of its batch twice.
      const pending = `EXISTS (SELECT 1 FROM ach_transfers WHERE id = ? AND status = 'PENDING')`;
      const entries: PostTransactionRequest[] = [];
      if (transfer.direction === 'CREDIT' && transfer.transaction_id) {
        entries.push({
          type: 'REVERSAL',
          amount: transfer.amount,
          debit_account: SYSTEM_ACCOUNTS.ACH_SETTLEMENT,
          credit_account: transfer.account_id,
          reference: `CANCEL-${transferId}`,
          idempotency_key: `system:ACHCANCEL-${transferId}`,
          memo: 'ACH transfer canceled before submission',
          only_if: { sql: pending, params: [transferId] },
          parent_transaction_id: transfer.transaction_id,
        });
      }

      await ledger.postBatch(entries, [
        db
          .prepare(
            `UPDATE ach_batches SET
              entry_count = entry_count - 1,
              total_credits = total_credits - ?,
              total_debits = total_debits - ?
             WHERE id = ? AND ${pending}`
          )
          .bind(
            transfer.direction === 'CREDIT' ? transfer.amount.value : 0,
            transfer.direction === 'DEBIT' ? transfer.amount.value : 0,
            transfer.batch_id ?? null,
            transferId
          ),
        db
          .prepare(
            `UPDATE ach_transfers SET status = 'CANCELED', updated_at = ?
             WHERE id = ? AND status = 'PENDING'`
          )
          .bind(now, transferId),
      ]);

      const canceled = await this.getAchTransfer(transferId);
      if (!canceled) throw Errors.transferNotFound(transferId);
      if (canceled.status !== 'CANCELED') {
        throw Errors.transferNotCancelable(transferId, canceled.status);
      }
      return canceled;
    },

    async returnAchTransfer(
      transferId: string,
      request: ReturnAchTransferRequest,
      agentId?: string
    ) {
      const transfer = await this.getAchTransfer(transferId);
      if (!transfer) throw Errors.transferNotFound(transferId);

      // Before settlement no money has changed hands, so there is nothing to return.
      if (transfer.status !== 'SETTLED') {
        throw Errors.validationError({
          status: [`Cannot return an entry in ${transfer.status} status`],
        });
      }

      const codeInfo = ACH_RETURN_CODES[request.return_code];
      const now = await getNow(db);
      const today = toBusinessDate(now.toISOString());

      // Administrative returns run on a short business-day clock; unauthorized
      // consumer returns get a far longer calendar-day window.
      const deadline = codeInfo.unauthorized
        ? addDays(transfer.effective_date, codeInfo.return_window_days)
        : addBusinessDays(transfer.effective_date, codeInfo.return_window_days);

      if (today > deadline) {
        throw Errors.returnWindowExpired(transferId, deadline);
      }

      // Unwind the settlement in the opposite direction, and charge the
      // originator for the return. The bank must honour a return even when the
      // customer has since spent the money, so both may overdraw the account.
      const returnFee = await readFee('ach_return_fee', 1500);
      const returnTransactionId = generateUUID();
      const returnEntries: PostTransactionRequest[] = [
        {
          id: returnTransactionId,
          type: 'ACH_RETURN',
          amount: transfer.amount,
          debit_account:
            transfer.direction === 'CREDIT' ? SYSTEM_ACCOUNTS.EXTERNAL : transfer.account_id,
          credit_account:
            transfer.direction === 'CREDIT' ? transfer.account_id : SYSTEM_ACCOUNTS.EXTERNAL,
          reference: `RETURN-${transferId}`,
          memo: `${request.return_code}: ${codeInfo.description}`,
          idempotency_key: `system:ACHRETURN-${transferId}`,
          parent_transaction_id: transfer.transaction_id,
          agent_id: agentId,
          allow_overdraft: true,
        },
      ];
      if (returnFee > 0) {
        returnEntries.push({
          type: 'FEE',
          amount: { value: returnFee, currency: transfer.amount.currency },
          debit_account: transfer.account_id,
          credit_account: SYSTEM_ACCOUNTS.FEE_INCOME,
          reference: `RETURNFEE-${transferId}`,
          memo: `ACH return fee (${request.return_code})`,
          agent_id: agentId,
          allow_overdraft: true,
        });
      }

      const nowIso = now.toISOString();
      await ledger.postBatch(returnEntries, [
        db
          .prepare(
            `UPDATE ach_transfers SET
              status = 'RETURNED', return_code = ?, return_reason = ?,
              returned_at = ?, return_transaction_id = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            request.return_code,
            request.reason ?? codeInfo.description,
            nowIso,
            returnTransactionId,
            nowIso,
            transferId
          ),
      ]);

      const returned = await this.getAchTransfer(transferId);
      if (!returned) throw Errors.transferNotFound(transferId);
      return returned;
    },

    async processBatches(businessDate: string) {
      const now = endOfDay(businessDate);
      let batchesSubmitted = 0;
      let batchesSettled = 0;
      let entriesSettled = 0;
      let totalSettled = 0;

      // Send batches to the operator the banking day before they settle.
      const openBatches = await db
        .prepare(
          `SELECT id FROM ach_batches WHERE status = 'OPEN' AND effective_date <= ?`
        )
        .bind(nextBusinessDay(businessDate))
        .all();

      for (const row of openBatches.results || []) {
        const batchId = (row as Record<string, unknown>).id as string;

        await db
          .prepare(`UPDATE ach_batches SET status = 'SUBMITTED', submitted_at = ? WHERE id = ?`)
          .bind(now, batchId)
          .run();

        await db
          .prepare(
            `UPDATE ach_transfers SET status = 'SUBMITTED', updated_at = ?
             WHERE batch_id = ? AND status = 'PENDING'`
          )
          .bind(now, batchId)
          .run();

        batchesSubmitted++;
      }

      // Settle submitted batches that have reached their effective date.
      const dueBatches = await db
        .prepare(
          `SELECT id FROM ach_batches WHERE status = 'SUBMITTED' AND effective_date <= ?`
        )
        .bind(businessDate)
        .all();

      for (const row of dueBatches.results || []) {
        const batchId = (row as Record<string, unknown>).id as string;

        // An entry can join a batch in the moment it is being submitted.
        await db
          .prepare(
            `UPDATE ach_transfers SET status = 'SUBMITTED', updated_at = ?
             WHERE batch_id = ? AND status = 'PENDING'`
          )
          .bind(now, batchId)
          .run();

        const entries = await db
          .prepare(`SELECT * FROM ach_transfers WHERE batch_id = ? AND status = 'SUBMITTED'`)
          .bind(batchId)
          .all();

        for (const entryRow of entries.results || []) {
          const entry = mapRowToAch(entryRow as Record<string, unknown>);

          try {
            let settlementTransactionId = entry.transaction_id;

            if (entry.direction === 'CREDIT') {
              // Funds move from the settlement account out of the bank.
              await ledger.postTransaction({
                type: 'SETTLEMENT',
                amount: entry.amount,
                debit_account: SYSTEM_ACCOUNTS.ACH_SETTLEMENT,
                credit_account: SYSTEM_ACCOUNTS.EXTERNAL,
                reference: `SETTLE-${entry.id}`,
                idempotency_key: `system:ACHSETTLE-${entry.id}`,
                effective_at: now,
                memo: `ACH credit settled to ${entry.counterparty.name}`,
              });
            } else {
              // An inbound debit makes funds available on the effective date.
              const settlement = await ledger.postTransaction({
                type: 'ACH_DEBIT',
                amount: entry.amount,
                debit_account: SYSTEM_ACCOUNTS.EXTERNAL,
                credit_account: entry.account_id,
                reference: `SETTLE-${entry.id}`,
                idempotency_key: `system:ACHSETTLE-${entry.id}`,
                effective_at: now,
                memo: `ACH debit collected from ${entry.counterparty.name}`,
              });
              settlementTransactionId = settlement.id;
            }

            await db
              .prepare(
                `UPDATE ach_transfers SET status = 'SETTLED', settled_at = ?,
                  transaction_id = COALESCE(?, transaction_id), updated_at = ?
                 WHERE id = ?`
              )
              .bind(now, settlementTransactionId ?? null, now, entry.id)
              .run();

            entriesSettled++;
            totalSettled += entry.amount.value;
          } catch (error) {
            // Already settled by an earlier, interrupted run.
            if (error instanceof FauxBankAPIError && error.code === 'FB-3003') {
              await db
                .prepare(`UPDATE ach_transfers SET status = 'SETTLED', settled_at = ?, updated_at = ? WHERE id = ?`)
                .bind(now, now, entry.id)
                .run();
              continue;
            }

            // A database fault is not the entry's doing: stop here, leaving the
            // batch submitted so the next run picks up where this one ended.
            if (!(error instanceof FauxBankAPIError)) throw error;

            // A settlement that cannot post — an account closed since
            // origination, for instance — fails the single entry and leaves
            // the rest of the batch to settle normally.
            await db
              .prepare(`UPDATE ach_transfers SET status = 'FAILED', updated_at = ? WHERE id = ?`)
              .bind(now, entry.id)
              .run();
          }
        }

        await db
          .prepare(`UPDATE ach_batches SET status = 'SETTLED', settled_at = ? WHERE id = ?`)
          .bind(now, batchId)
          .run();

        batchesSettled++;
      }

      return {
        batches_submitted: batchesSubmitted,
        batches_settled: batchesSettled,
        entries_settled: entriesSettled,
        total_settled: totalSettled,
      };
    },

    async listBatches(options: { status?: AchBatchStatus; limit?: number } = {}) {
      let query = `SELECT * FROM ach_batches WHERE 1 = 1`;
      const params: unknown[] = [];

      if (options.status) {
        query += ` AND status = ?`;
        params.push(options.status);
      }

      query += ` ORDER BY created_at DESC LIMIT ?`;
      params.push(Math.min(options.limit ?? 50, 200));

      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToBatch);
    },

    async createWireTransfer(request: CreateWireTransferRequest, agentId?: string) {
      if (!isValidAccountId(request.account_id)) {
        throw Errors.invalidAccountFormat(request.account_id);
      }

      // A domestic wire routes by ABA number; an international wire by SWIFT.
      if (request.wire_type === 'DOMESTIC') {
        if (!request.beneficiary.routing_number) {
          throw Errors.validationError({
            'beneficiary.routing_number': ['Domestic wires require a routing number'],
          });
        }
        if (!isValidRoutingNumber(request.beneficiary.routing_number)) {
          throw Errors.invalidRoutingNumber(request.beneficiary.routing_number);
        }
      } else if (!request.beneficiary.swift_bic) {
        throw Errors.validationError({
          'beneficiary.swift_bic': ['International wires require a SWIFT/BIC code'],
        });
      }

      if (request.idempotency_key) {
        const duplicate = await db
          .prepare(`SELECT id FROM wire_transfers WHERE idempotency_key = ?`)
          .bind(request.idempotency_key)
          .first();
        if (duplicate) throw Errors.duplicateTransaction(request.idempotency_key);
      }

      const account = await ledger.getAccount(request.account_id);
      if (!account) throw Errors.accountNotFound(request.account_id);
      if (account.status === 'FROZEN') throw Errors.accountFrozen(request.account_id);
      if (account.status === 'CLOSED') throw Errors.accountClosed(request.account_id);
      if (request.amount.value <= 0) throw Errors.invalidAmount('Amount must be positive');
      // Wires settle in FXUSD; other currencies convert through FX first.
      if (request.amount.currency !== account.currency || account.currency !== 'FXUSD') {
        throw Errors.currencyMismatch('FXUSD', request.amount.currency);
      }
      await customers.assertCanTransact(account.owner_id);

      const fee = await readFee(
        request.wire_type === 'INTERNATIONAL' ? 'wire_international_fee' : 'wire_domestic_fee',
        request.wire_type === 'INTERNATIONAL' ? 4500 : 2500
      );

      // The account must cover both the principal and the fee.
      const available = account.balances.available.value + account.overdraft_limit;
      if (request.amount.value + fee > available) {
        throw Errors.insufficientFunds(
          request.account_id,
          available,
          request.amount.value + fee
        );
      }

      const wireId = generateWireId();
      const now = await getNow(db);
      const nowIso = now.toISOString();
      const today = toBusinessDate(nowIso);
      const valueDate = isBusinessDay(today) ? today : nextBusinessDay(today);

      // Every wire beneficiary is screened before the funds can be released.
      const screening = await regulatory.screenName({
        name: request.beneficiary.name,
        country: request.beneficiary.country,
        context: 'WIRE_TRANSFER',
        customer_id: account.owner_id,
        reference_id: wireId,
      });

      const cleared = screening.status === 'CLEAR';
      const status: WireStatus = cleared ? 'PENDING' : 'SCREENING';

      await db
        .prepare(
          `INSERT INTO wire_transfers (
            id, account_id, wire_type, status, amount, currency, fee,
            beneficiary_name, beneficiary_address, beneficiary_account_last4,
            beneficiary_bank_name, beneficiary_routing_number, beneficiary_swift_bic,
            beneficiary_iban, beneficiary_country, intermediary_bank, intermediary_swift,
            purpose, reference, originator_to_beneficiary_info,
            screening_id, screening_cleared, value_date,
            agent_id, idempotency_key, metadata, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          wireId,
          request.account_id,
          request.wire_type,
          status,
          request.amount.value,
          request.amount.currency,
          fee,
          request.beneficiary.name,
          request.beneficiary.address ?? null,
          request.beneficiary.account_number_last4,
          request.beneficiary.bank_name,
          request.beneficiary.routing_number ?? null,
          request.beneficiary.swift_bic ?? null,
          request.beneficiary.iban ?? null,
          request.beneficiary.country,
          request.beneficiary.intermediary_bank ?? null,
          request.beneficiary.intermediary_swift ?? null,
          request.purpose ?? null,
          request.reference ?? null,
          request.originator_to_beneficiary_info ?? null,
          screening.id,
          cleared ? 1 : 0,
          valueDate,
          agentId ?? null,
          request.idempotency_key ?? null,
          request.metadata ? JSON.stringify(request.metadata) : null,
          nowIso,
          nowIso
        )
        .run()
        .catch(orDuplicate(request.idempotency_key));

      // A wire that cleared screening goes out immediately.
      if (cleared) {
        return this.releaseWire(wireId, agentId);
      }

      const created = await this.getWireTransfer(wireId);
      if (!created) throw Errors.internalError('Wire transfer did not persist');
      return created;
    },

    async getWireTransfer(wireId: string) {
      const row = await db
        .prepare(`SELECT * FROM wire_transfers WHERE id = ?`)
        .bind(wireId)
        .first();
      return row ? mapRowToWire(row) : null;
    },

    async listWireTransfers(options: ListWireOptions = {}) {
      const scope = options.scope ?? accountScope(null);
      let query = `SELECT * FROM wire_transfers WHERE ${scope.on('account_id')}`;
      const params: unknown[] = [...scope.params()];

      if (options.account_id) {
        query += ` AND account_id = ?`;
        params.push(options.account_id);
      }
      if (options.status) {
        query += ` AND status = ?`;
        params.push(options.status);
      }

      query += ` ORDER BY created_at DESC LIMIT ?`;
      params.push(Math.min(options.limit ?? 50, 200));

      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToWire);
    },

    async releaseWire(wireId: string, agentId?: string) {
      const wire = await this.getWireTransfer(wireId);
      if (!wire) throw Errors.transferNotFound(wireId);

      if (wire.status === 'SETTLED') return wire;

      if (wire.status !== 'PENDING' && wire.status !== 'SCREENING') {
        throw Errors.validationError({
          status: [`Cannot release a wire in ${wire.status} status`],
        });
      }

      // A wire held for screening cannot go out until the match is cleared.
      if (wire.status === 'SCREENING' && !wire.screening_cleared) {
        const screening = wire.screening_id
          ? await regulatory.getScreening(wire.screening_id)
          : null;

        if (!screening || (screening.status !== 'CLEAR' && screening.status !== 'FALSE_POSITIVE')) {
          throw Errors.screeningRequired(wireId);
        }
      }

      // The customer may have been barred while the wire was held.
      const account = await ledger.getAccount(wire.account_id);
      if (!account) throw Errors.accountNotFound(wire.account_id);
      await customers.assertCanTransact(account.owner_id);

      await assertNetworkAvailable(db, 'FAUXWIRE', wire.amount.value);

      const now = await getNow(db);
      const nowIso = now.toISOString();
      const principalId = generateUUID();
      const feeId = wire.fee.value > 0 ? generateUUID() : undefined;

      // Principal, fee and the wire's settled status land together. The
      // idempotency key makes a concurrent second release fail outright.
      const entries: PostTransactionRequest[] = [
        {
          id: principalId,
          type: 'WIRE_OUT',
          amount: wire.amount,
          debit_account: wire.account_id,
          credit_account: SYSTEM_ACCOUNTS.EXTERNAL,
          reference: wireId,
          memo: `Wire to ${wire.beneficiary.name}`,
          idempotency_key: `system:WIRE-${wireId}`,
          only_if: {
            sql: `EXISTS (SELECT 1 FROM wire_transfers WHERE id = ? AND status IN ('PENDING', 'SCREENING'))`,
            params: [wireId],
          },
          agent_id: agentId,
        },
      ];
      if (feeId) {
        entries.push({
          id: feeId,
          type: 'FEE',
          amount: wire.fee,
          debit_account: wire.account_id,
          credit_account: SYSTEM_ACCOUNTS.FEE_INCOME,
          reference: `WIREFEE-${wireId}`,
          memo: `${wire.wire_type === 'INTERNATIONAL' ? 'International' : 'Domestic'} wire fee`,
          agent_id: agentId,
        });
      }

      await ledger.postBatch(entries, [
        db
          .prepare(
            `UPDATE wire_transfers SET
              status = 'SETTLED', screening_cleared = 1, imad = ?, omad = ?,
              settled_at = ?, transaction_id = ?, fee_transaction_id = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            generateImad(now),
            generateOmad(now),
            nowIso,
            principalId,
            feeId ?? null,
            nowIso,
            wireId
          ),
      ]);

      const settled = await this.getWireTransfer(wireId);
      if (!settled) throw Errors.transferNotFound(wireId);
      return settled;
    },

    async rejectWire(wireId: string, reason: string) {
      const wire = await this.getWireTransfer(wireId);
      if (!wire) throw Errors.transferNotFound(wireId);

      if (wire.status === 'SETTLED') {
        throw Errors.transferFinal(wireId);
      }
      if (wire.status !== 'PENDING' && wire.status !== 'SCREENING') {
        throw Errors.transferNotCancelable(wireId, wire.status);
      }

      // Nothing is debited before release, so there is no posting to unwind.

      const now = (await getNow(db)).toISOString();
      const refused = await db
        .prepare(
          `UPDATE wire_transfers SET status = 'REJECTED', rejection_reason = ?, updated_at = ?
           WHERE id = ? AND status IN ('PENDING', 'SCREENING')`
        )
        .bind(reason, now, wireId)
        .run();
      if (refused.meta.changes === 0) throw Errors.conflict();

      const rejected = await this.getWireTransfer(wireId);
      if (!rejected) throw Errors.transferNotFound(wireId);
      return rejected;
    },

    async recallWire(wireId: string, request: RecallWireRequest, agentId?: string) {
      const wire = await this.getWireTransfer(wireId);
      if (!wire) throw Errors.transferNotFound(wireId);

      if (wire.status !== 'SETTLED') {
        throw Errors.validationError({
          status: [`Only settled wires can be recalled; wire is ${wire.status}`],
        });
      }

      // A recall is a request the beneficiary bank may refuse. This simulation
      // treats it as honoured and returns the principal — but not the fee,
      // which the originating bank keeps for work already performed.
      const now = (await getNow(db)).toISOString();
      await ledger.postBatch(
        [
          {
            type: 'WIRE_RETURN',
            amount: wire.amount,
            debit_account: SYSTEM_ACCOUNTS.EXTERNAL,
            credit_account: wire.account_id,
            reference: `RECALL-${wireId}`,
            idempotency_key: `system:RECALL-${wireId}`,
            memo: `Wire recall: ${request.reason}`,
            parent_transaction_id: wire.transaction_id,
            agent_id: agentId,
          },
        ],
        [
          db
            .prepare(
              `UPDATE wire_transfers SET status = 'RECALLED', rejection_reason = ?, updated_at = ? WHERE id = ?`
            )
            .bind(request.reason, now, wireId),
        ]
      );

      const recalled = await this.getWireTransfer(wireId);
      if (!recalled) throw Errors.transferNotFound(wireId);
      return recalled;
    },
  };
}

/**
 * Resolve the date an entry will actually settle.
 *
 * Standard entries settle on the next banking day. Same-day entries settle
 * today when submitted before the final window closes, and otherwise roll to
 * the next banking day.
 */
export function resolveEffectiveDate(
  requested: string,
  speed: AchSettlementSpeed,
  now: Date
): string {
  const today = toBusinessDate(now.toISOString());

  if (speed === 'SAME_DAY') {
    const beforeCutoff = now.getUTCHours() < SAME_DAY_CUTOFF_UTC_HOUR;
    if (isBusinessDay(today) && beforeCutoff) return today;
    return nextBusinessDay(today);
  }

  // A standard entry settles no earlier than the next banking day.
  const earliest = nextBusinessDay(today);
  const target = requested > earliest ? requested : earliest;
  return isBusinessDay(target) ? target : nextBusinessDay(target);
}

function mapRowToAch(row: Record<string, unknown>): AchTransfer {
  const currency = ((row.currency as string) || 'FXUSD') as CurrencyCode;

  const counterparty: Counterparty = {
    name: row.counterparty_name as string,
    routing_number: row.counterparty_routing_number as string,
    account_last4: row.counterparty_account_last4 as string,
    account_type: (row.counterparty_account_type as Counterparty['account_type']) ?? 'CHECKING',
    institution_name: (row.counterparty_institution as string) ?? undefined,
  };

  return {
    id: row.id as string,
    account_id: row.account_id as string,
    direction: row.direction as AchDirection,
    sec_code: row.sec_code as AchSecCode,
    settlement_speed: row.settlement_speed as AchSettlementSpeed,
    status: row.status as AchTransferStatus,
    amount: { value: row.amount as number, currency },
    counterparty,
    trace_number: (row.trace_number as string) ?? undefined,
    batch_id: (row.batch_id as string) ?? undefined,
    effective_date: row.effective_date as string,
    settled_at: (row.settled_at as string) ?? undefined,
    return_code: (row.return_code as AchReturnCode) ?? undefined,
    return_reason: (row.return_reason as string) ?? undefined,
    returned_at: (row.returned_at as string) ?? undefined,
    return_deadline: (row.return_deadline as string) ?? undefined,
    company_entry_description: (row.company_entry_description as string) ?? undefined,
    addenda: (row.addenda as string) ?? undefined,
    transaction_id: (row.transaction_id as string) ?? undefined,
    return_transaction_id: (row.return_transaction_id as string) ?? undefined,
    agent_id: (row.agent_id as string) ?? undefined,
    idempotency_key: (row.idempotency_key as string) ?? undefined,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

function mapRowToBatch(row: Record<string, unknown>): AchBatch {
  return {
    id: row.id as string,
    status: row.status as AchBatchStatus,
    settlement_speed: row.settlement_speed as AchSettlementSpeed,
    effective_date: row.effective_date as string,
    entry_count: row.entry_count as number,
    total_credits: row.total_credits as number,
    total_debits: row.total_debits as number,
    submitted_at: (row.submitted_at as string) ?? undefined,
    settled_at: (row.settled_at as string) ?? undefined,
    created_at: row.created_at as string,
  };
}

function mapRowToWire(row: Record<string, unknown>): WireTransfer {
  const currency = ((row.currency as string) || 'FXUSD') as CurrencyCode;

  const beneficiary: WireBeneficiary = {
    name: row.beneficiary_name as string,
    address: (row.beneficiary_address as string) ?? undefined,
    account_number_last4: row.beneficiary_account_last4 as string,
    bank_name: row.beneficiary_bank_name as string,
    routing_number: (row.beneficiary_routing_number as string) ?? undefined,
    swift_bic: (row.beneficiary_swift_bic as string) ?? undefined,
    iban: (row.beneficiary_iban as string) ?? undefined,
    country: (row.beneficiary_country as string) ?? 'US',
    intermediary_bank: (row.intermediary_bank as string) ?? undefined,
    intermediary_swift: (row.intermediary_swift as string) ?? undefined,
  };

  return {
    id: row.id as string,
    account_id: row.account_id as string,
    wire_type: row.wire_type as WireType,
    status: row.status as WireStatus,
    amount: { value: row.amount as number, currency },
    fee: { value: (row.fee as number) ?? 0, currency },
    beneficiary,
    imad: (row.imad as string) ?? undefined,
    omad: (row.omad as string) ?? undefined,
    purpose: (row.purpose as string) ?? undefined,
    reference: (row.reference as string) ?? undefined,
    originator_to_beneficiary_info: (row.originator_to_beneficiary_info as string) ?? undefined,
    screening_id: (row.screening_id as string) ?? undefined,
    screening_cleared: Boolean(row.screening_cleared),
    rejection_reason: (row.rejection_reason as string) ?? undefined,
    value_date: row.value_date as string,
    settled_at: (row.settled_at as string) ?? undefined,
    transaction_id: (row.transaction_id as string) ?? undefined,
    fee_transaction_id: (row.fee_transaction_id as string) ?? undefined,
    agent_id: (row.agent_id as string) ?? undefined,
    idempotency_key: (row.idempotency_key as string) ?? undefined,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}
