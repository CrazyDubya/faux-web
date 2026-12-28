import { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
  Account,
  Transaction,
  TransactionType,
  TransactionStatus,
  AccountStatus,
  Amount,
  AccountBalances,
} from '../types';
import { generateUUID } from '../utils/ids';
import { Errors } from '../utils/errors';
import { isValidAccountId } from '../utils/account-id';
import { getNow } from '../utils/clock';
import { applyCursor, encodeCursor } from '../utils/cursor';
import { AccountScope } from './account-scope';

/**
 * Core Ledger Service
 *
 * Implements double-entry accounting for all balance modifications.
 * Every transaction debits one account and credits another.
 */

export interface LedgerService {
  getAccount(accountId: string): Promise<Account | null>;
  getBalance(accountId: string): Promise<AccountBalances>;
  postTransaction(request: PostTransactionRequest): Promise<Transaction>;
  /**
   * Post several entries atomically. `extraStatements` run in the same SQL
   * transaction, so domain records cannot drift from the ledger.
   */
  postBatch(
    requests: PostTransactionRequest[],
    extraStatements?: D1PreparedStatement[]
  ): Promise<Transaction[]>;
  getTransaction(transactionId: string): Promise<Transaction | null>;
  getTransactionHistory(
    accountId: string,
    options?: TransactionHistoryOptions
  ): Promise<{ transactions: Transaction[]; next_cursor?: string }>;
  /** Newest first across all accounts, with the total matching the filters. */
  listTransactions(options: ListTransactionsOptions): Promise<{
    transactions: Transaction[];
    total: number;
    next_cursor?: string;
  }>;
  validateFunds(accountId: string, amount: number): Promise<boolean>;
}

export interface PostTransactionRequest {
  /** Pre-assigned ID, for callers that reference the entry in the same batch. */
  id?: string;
  /** Post even if the debit overdraws the account (bank-initiated entries). */
  allow_overdraft?: boolean;
  /**
   * SQL condition that must still hold when the entry is written, for state the
   * caller read beforehand. If it does not, nothing in the batch is posted.
   */
  only_if?: PostingCondition;
  /** Timestamp override used by end-of-day jobs. */
  effective_at?: string;
  type: TransactionType;
  amount: Amount;
  debit_account: string;
  credit_account: string;
  reference?: string;
  memo?: string;
  idempotency_key?: string;
  parent_transaction_id?: string;
  agent_id?: string;
  session_id?: string;
  metadata?: Record<string, unknown>;
}

export interface ListTransactionsOptions {
  scope: AccountScope;
  /** Text found in the ID, memo, reference or either account. */
  q?: string;
  type?: TransactionType;
  status?: TransactionStatus;
  account_id?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

export interface PostingCondition {
  sql: string;
  params: unknown[];
}

/**
 * The amount to insert for an entry: the real one while every condition holds,
 * otherwise zero. The table's CHECK (amount > 0) rejects zero, which rolls the
 * whole batch back. Balances are read before the batch starts, so this is what
 * stops two requests from both spending the same money.
 */
export function guardedAmount(
  amount: number,
  conditions: PostingCondition[]
): { sql: string; params: unknown[] } {
  if (conditions.length === 0) return { sql: '?', params: [amount] };
  return {
    sql: `CASE WHEN ${conditions.map((c) => `(${c.sql})`).join(' AND ')} THEN ? ELSE 0 END`,
    params: [...conditions.flatMap((c) => c.params), amount],
  };
}

/** Condition: the account can still cover an amount, overdraft included. */
export function canCover(accountId: string, amount: number): PostingCondition {
  return {
    sql: `(SELECT balance_available + overdraft_limit FROM accounts WHERE id = ?) >= ?`,
    params: [accountId, amount],
  };
}

/** Condition: neither account has been frozen or closed since it was read. */
function bothOpen(request: PostTransactionRequest): PostingCondition {
  return {
    sql: `NOT EXISTS (SELECT 1 FROM accounts WHERE id IN (?, ?) AND status IN ('FROZEN', 'CLOSED'))`,
    params: [request.debit_account, request.credit_account],
  };
}

/** Entries that keep a loan's ledger account in step with the loan itself. */
const LOAN_ENTRY_TYPES: readonly TransactionType[] = ['LOAN_DISBURSEMENT', 'LOAN_PAYMENT', 'CHARGE_OFF'];

/** Whether a write failed on an idempotency key that is already taken. */
export function isDuplicateKey(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: \w+\.idempotency_key/.test(error.message);
}

/** Whether a batch failed because a guarded amount came out as zero. */
export function isGuardFailure(error: unknown): boolean {
  return error instanceof Error && /CHECK constraint failed: amount\b/.test(error.message);
}

export interface TransactionHistoryOptions {
  from?: string;
  to?: string;
  type?: TransactionType;
  limit?: number;
  cursor?: string;
}

/**
 * Create a ledger service instance
 */
export function createLedgerService(db: D1Database): LedgerService {
  async function isLoanAccount(accountId: string): Promise<boolean> {
    const row = await db.prepare(`SELECT 1 AS found FROM loans WHERE account_id = ?`).bind(accountId).first();
    return row !== null;
  }

  /** Turn a constraint raised by a competing request into the error it means. */
  async function explainFailure(requests: PostTransactionRequest[], error: unknown) {
    if (error instanceof Error && error.message.includes('transactions.idempotency_key')) {
      return Errors.duplicateTransaction(
        requests.find((request) => request.idempotency_key)?.idempotency_key ?? ''
      );
    }
    if (!isGuardFailure(error)) return error;

    for (const request of requests) {
      for (const id of [request.debit_account, request.credit_account]) {
        const row = await db.prepare(`SELECT status FROM accounts WHERE id = ?`).bind(id).first();
        if (row?.status === 'FROZEN') return Errors.accountFrozen(id);
        if (row?.status === 'CLOSED') return Errors.accountClosed(id);
      }
      if (request.allow_overdraft) continue;
      const row = await db
        .prepare(`SELECT balance_available + overdraft_limit AS funds FROM accounts WHERE id = ?`)
        .bind(request.debit_account)
        .first();
      const funds = (row?.funds as number) ?? 0;
      if (funds < request.amount.value) {
        return Errors.insufficientFunds(request.debit_account, funds, request.amount.value);
      }
    }
    return Errors.conflict();
  }

  return {
    async getAccount(accountId: string): Promise<Account | null> {
      if (!isValidAccountId(accountId)) {
        throw Errors.invalidAccountFormat(accountId);
      }

      const result = await db
        .prepare(
          `SELECT * FROM accounts WHERE id = ?`
        )
        .bind(accountId)
        .first();

      if (!result) {
        return null;
      }

      return mapRowToAccount(result);
    },

    async getBalance(accountId: string): Promise<AccountBalances> {
      if (!isValidAccountId(accountId)) {
        throw Errors.invalidAccountFormat(accountId);
      }

      const result = await db
        .prepare(
          `SELECT balance_available, balance_ledger, balance_pending, balance_held, currency
           FROM accounts WHERE id = ?`
        )
        .bind(accountId)
        .first();

      if (!result) {
        throw Errors.accountNotFound(accountId);
      }

      const currency = (result.currency as string) || 'FXUSD';

      return {
        available: { value: result.balance_available as number, currency: currency as 'FXUSD' },
        ledger: { value: result.balance_ledger as number, currency: currency as 'FXUSD' },
        pending: { value: result.balance_pending as number, currency: currency as 'FXUSD' },
        held: { value: result.balance_held as number, currency: currency as 'FXUSD' },
      };
    },

    async postTransaction(request: PostTransactionRequest): Promise<Transaction> {
      const [transaction] = await this.postBatch([request]);
      return transaction;
    },

    async postBatch(
      requests: PostTransactionRequest[],
      extraStatements: D1PreparedStatement[] = []
    ): Promise<Transaction[]> {
      const accounts = new Map<string, Account>();
      const available = new Map<string, number>();

      const load = async (accountId: string): Promise<Account> => {
        const cached = accounts.get(accountId);
        if (cached) return cached;

        const account = await this.getAccount(accountId);
        if (!account) throw Errors.accountNotFound(accountId);
        if (account.status === 'FROZEN') throw Errors.accountFrozen(accountId);
        if (account.status === 'CLOSED') throw Errors.accountClosed(accountId);

        accounts.set(accountId, account);
        available.set(accountId, account.balances.available.value);
        return account;
      };

      const now = (await getNow(db)).toISOString();
      const statements: D1PreparedStatement[] = [];
      const posted: Transaction[] = [];

      for (const request of requests) {
        // Validate account IDs
        if (!isValidAccountId(request.debit_account)) {
          throw Errors.invalidAccountFormat(request.debit_account);
        }
        if (!isValidAccountId(request.credit_account)) {
          throw Errors.invalidAccountFormat(request.credit_account);
        }

        // Validate amount
        if (request.amount.value <= 0) {
          throw Errors.invalidAmount('Amount must be positive');
        }

        // Check for duplicate transaction via idempotency key
        if (request.idempotency_key) {
          const existing = await db
            .prepare(`SELECT id FROM transactions WHERE idempotency_key = ?`)
            .bind(request.idempotency_key)
            .first();

          if (existing) {
            throw Errors.duplicateTransaction(request.idempotency_key);
          }
        }

        const debitAccount = await load(request.debit_account);
        const creditAccount = await load(request.credit_account);

        // Money for a loan has to go through the loan, or its records would
        // no longer match its account.
        if (!LOAN_ENTRY_TYPES.includes(request.type)) {
          for (const { id, type } of [debitAccount, creditAccount]) {
            if (['LN', 'MG', 'LC'].includes(type) && (await isLoanAccount(id))) {
              throw Errors.validationError({ account: [`${id} is a loan; pay it as a loan payment`] });
            }
          }
        }

        // Both accounts and the amount must agree on currency
        if (debitAccount.currency !== creditAccount.currency) {
          throw Errors.currencyMismatch(debitAccount.currency, creditAccount.currency);
        }
        if (request.amount.currency !== debitAccount.currency) {
          throw Errors.currencyMismatch(debitAccount.currency, request.amount.currency);
        }

        // Check sufficient funds (including overdraft), counting the effect of
        // earlier entries in the same batch
        const balance = available.get(request.debit_account)!;
        const availableFunds = balance + debitAccount.overdraft_limit;
        if (!request.allow_overdraft && request.amount.value > availableFunds) {
          throw Errors.insufficientFunds(
            request.debit_account,
            availableFunds,
            request.amount.value
          );
        }
        available.set(request.debit_account, balance - request.amount.value);
        available.set(
          request.credit_account,
          available.get(request.credit_account)! + request.amount.value
        );

        const transactionId = request.id ?? generateUUID();
        const timestamp = request.effective_at ?? now;
        const amount = guardedAmount(request.amount.value, [
          bothOpen(request),
          ...(request.allow_overdraft
            ? []
            : [canCover(request.debit_account, request.amount.value)]),
          ...(request.only_if ? [request.only_if] : []),
        ]);

        statements.push(
          // Insert transaction record
          db.prepare(
            `INSERT INTO transactions (
              id, type, status, debit_account_id, credit_account_id,
              amount, currency, reference, memo, idempotency_key,
              parent_transaction_id, agent_id, session_id, metadata,
              created_at, posted_at
            ) VALUES (?, ?, ?, ?, ?, ${amount.sql}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            transactionId,
            request.type,
            'POSTED',
            request.debit_account,
            request.credit_account,
            ...amount.params,
            request.amount.currency,
            request.reference || null,
            request.memo || null,
            request.idempotency_key || null,
            request.parent_transaction_id || null,
            request.agent_id || null,
            request.session_id || null,
            request.metadata ? JSON.stringify(request.metadata) : null,
            timestamp,
            timestamp
          ),

          // Debit the source account
          db.prepare(
            `UPDATE accounts SET
              balance_available = balance_available - ?,
              balance_ledger = balance_ledger - ?,
              updated_at = ?
             WHERE id = ?`
          ).bind(request.amount.value, request.amount.value, now, request.debit_account),

          // Credit the destination account
          db.prepare(
            `UPDATE accounts SET
              balance_available = balance_available + ?,
              balance_ledger = balance_ledger + ?,
              updated_at = ?
             WHERE id = ?`
          ).bind(request.amount.value, request.amount.value, now, request.credit_account)
        );

        posted.push({
          id: transactionId,
          type: request.type,
          status: 'POSTED',
          amount: request.amount,
          debit_account: request.debit_account,
          credit_account: request.credit_account,
          reference: request.reference,
          memo: request.memo,
          idempotency_key: request.idempotency_key,
          parent_transaction_id: request.parent_transaction_id,
          agent_id: request.agent_id,
          session_id: request.session_id,
          metadata: request.metadata,
          created_at: timestamp,
          posted_at: timestamp,
          risk_score: 0,
        });
      }

      // A D1 batch is a single SQL transaction: every entry lands or none do
      try {
        await db.batch([...statements, ...extraStatements]);
      } catch (error) {
        throw await explainFailure(requests, error);
      }

      return posted;
    },

    async getTransaction(transactionId: string): Promise<Transaction | null> {
      const result = await db
        .prepare(`SELECT * FROM transactions WHERE id = ?`)
        .bind(transactionId)
        .first();

      if (!result) {
        return null;
      }

      return mapRowToTransaction(result);
    },

    async getTransactionHistory(
      accountId: string,
      options: TransactionHistoryOptions = {}
    ): Promise<{ transactions: Transaction[]; next_cursor?: string }> {
      if (!isValidAccountId(accountId)) {
        throw Errors.invalidAccountFormat(accountId);
      }

      const limit = Math.min(options.limit || 50, 500);
      let query = `
        SELECT * FROM transactions
        WHERE (debit_account_id = ? OR credit_account_id = ?)
      `;
      const params: unknown[] = [accountId, accountId];

      if (options.from) {
        query += ` AND created_at >= ?`;
        params.push(options.from);
      }

      if (options.to) {
        query += ` AND created_at <= ?`;
        params.push(options.to);
      }

      if (options.type) {
        query += ` AND type = ?`;
        params.push(options.type);
      }

      if (options.cursor) {
        query = applyCursor(query, params, options.cursor);
      }

      query += ` ORDER BY created_at DESC, id DESC LIMIT ?`;
      params.push(limit + 1); // Fetch one extra to determine if there's a next page

      const results = await db
        .prepare(query)
        .bind(...params)
        .all();

      const transactions = (results.results || []).map(mapRowToTransaction);

      let next_cursor: string | undefined;
      if (transactions.length > limit) {
        transactions.pop();
        next_cursor = encodeCursor(transactions[transactions.length - 1]);
      }

      return { transactions, next_cursor };
    },

    async listTransactions(options: ListTransactionsOptions) {
      const limit = Math.min(options.limit ?? 50, 200);
      let where = `WHERE ${options.scope.any('debit_account_id', 'credit_account_id')}`;
      const params: unknown[] = [...options.scope.params(2)];
      const filter = (sql: string, ...values: unknown[]) => {
        where += ` AND ${sql}`;
        params.push(...values);
      };
      if (options.type) filter('type = ?', options.type);
      if (options.status) filter('status = ?', options.status);
      if (options.from) filter('created_at >= ?', options.from);
      if (options.to) filter('created_at <= ?', options.to);
      if (options.account_id) {
        filter('(debit_account_id = ? OR credit_account_id = ?)', options.account_id, options.account_id);
      }
      if (options.q) {
        filter(
          `instr(lower(id || ' ' || COALESCE(memo, '') || ' ' || COALESCE(reference, '') || ' ' ||
             debit_account_id || ' ' || credit_account_id), lower(?))`,
          options.q
        );
      }

      const count = await db
        .prepare(`SELECT COUNT(*) AS n FROM transactions ${where}`)
        .bind(...params)
        .first();
      let query = `SELECT * FROM transactions ${where}`;
      if (options.cursor) query = applyCursor(query, params, options.cursor);
      const result = await db
        .prepare(`${query} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .bind(...params, limit + 1)
        .all();

      const transactions = (result.results || []).map(mapRowToTransaction);
      const more = transactions.length > limit;
      if (more) transactions.pop();
      return {
        transactions,
        total: count!.n as number,
        next_cursor: more ? encodeCursor(transactions[transactions.length - 1]) : undefined,
      };
    },

    async validateFunds(accountId: string, amount: number): Promise<boolean> {
      const balance = await this.getBalance(accountId);
      const account = await this.getAccount(accountId);

      if (!account) {
        return false;
      }

      const availableFunds = balance.available.value + account.overdraft_limit;
      return amount <= availableFunds;
    },
  };
}

/**
 * Map a database row to an Account object
 */
function mapRowToAccount(row: Record<string, unknown>): Account {
  const currency = (row.currency as string) || 'FXUSD';

  return {
    id: row.id as string,
    type: row.type as Account['type'],
    segment: row.segment as Account['segment'],
    status: row.status as AccountStatus,
    owner_id: row.owner_id as string,
    name: row.name as string | undefined,
    currency: currency as 'FXUSD',
    balances: {
      available: { value: row.balance_available as number, currency: currency as 'FXUSD' },
      ledger: { value: row.balance_ledger as number, currency: currency as 'FXUSD' },
      pending: { value: row.balance_pending as number, currency: currency as 'FXUSD' },
      held: { value: row.balance_held as number, currency: currency as 'FXUSD' },
    },
    overdraft_limit: row.overdraft_limit as number,
    daily_withdrawal_limit: row.daily_withdrawal_limit as number,
    daily_transfer_limit: row.daily_transfer_limit as number,
    interest_rate_bps: row.interest_rate_bps as number,
    monthly_fee: row.monthly_fee as number,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    closed_at: row.closed_at as string | undefined,
  };
}

/**
 * Map a database row to a Transaction object
 */
function mapRowToTransaction(row: Record<string, unknown>): Transaction {
  const currency = (row.currency as string) || 'FXUSD';

  return {
    id: row.id as string,
    type: row.type as TransactionType,
    status: row.status as TransactionStatus,
    amount: { value: row.amount as number, currency: currency as 'FXUSD' },
    debit_account: row.debit_account_id as string,
    credit_account: row.credit_account_id as string,
    reference: row.reference as string | undefined,
    memo: row.memo as string | undefined,
    idempotency_key: row.idempotency_key as string | undefined,
    parent_transaction_id: row.parent_transaction_id as string | undefined,
    agent_id: row.agent_id as string | undefined,
    session_id: row.session_id as string | undefined,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    posted_at: row.posted_at as string | undefined,
    risk_score: row.risk_score as number,
  };
}
