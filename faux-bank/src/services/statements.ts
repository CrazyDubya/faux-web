import { D1Database } from '@cloudflare/workers-types';
import { CurrencyCode, Statement, StatementStatus } from '../types';
import { generateStatementId } from '../utils/ids';
import { Errors } from '../utils/errors';
import { getNow } from '../utils/clock';
import { addDays, daysBetween } from '../utils/dates';

/**
 * Statement Service
 *
 * Statements are derived by walking back from the current ledger balance, so
 * they reconcile to the ledger by construction.
 */
export interface StatementService {
  /** Create the statement for a period, or return the one already issued. */
  generateStatement(accountId: string, periodStart: string, periodEnd: string): Promise<Statement>;
  getStatement(statementId: string): Promise<Statement | null>;
  listStatements(accountId: string, limit?: number): Promise<Statement[]>;
}

export function createStatementService(db: D1Database): StatementService {
  return {
    async generateStatement(accountId: string, periodStart: string, periodEnd: string) {
      if (periodEnd < periodStart) {
        throw Errors.validationError({ period_end: ['Period must end on or after its start'] });
      }
      const now = await getNow(db);
      if (periodEnd >= now.toISOString().slice(0, 10)) {
        throw Errors.validationError({ period_end: ['Period has not ended yet'] });
      }

      const existing = await db
        .prepare(
          `SELECT * FROM statements WHERE account_id = ? AND period_start = ? AND period_end = ?`
        )
        .bind(accountId, periodStart, periodEnd)
        .first();
      if (existing) return mapRowToStatement(existing);

      const account = await db
        .prepare(`SELECT owner_id, currency, balance_ledger FROM accounts WHERE id = ?`)
        .bind(accountId)
        .first();
      if (!account) throw Errors.accountNotFound(accountId);

      // Per-day movement from the start of the period up to the present.
      const result = await db
        .prepare(
          `SELECT date(created_at) AS day,
             SUM(CASE WHEN credit_account_id = ?1 THEN amount ELSE 0 END) AS credits,
             SUM(CASE WHEN debit_account_id = ?1 THEN amount ELSE 0 END) AS debits,
             SUM(CASE WHEN type = 'INTEREST' AND credit_account_id = ?1 THEN amount ELSE 0 END) AS interest,
             SUM(CASE WHEN type = 'FEE' AND debit_account_id = ?1 THEN amount ELSE 0 END) AS fees,
             COUNT(*) AS entries
           FROM transactions
           WHERE (credit_account_id = ?1 OR debit_account_id = ?1)
             AND status = 'POSTED' AND date(created_at) >= ?2
           GROUP BY day`
        )
        .bind(accountId, periodStart)
        .all();

      const net = new Map<string, number>();
      const totals = { credits: 0, debits: 0, interest: 0, fees: 0, entries: 0 };
      let movementSinceStart = 0;
      for (const row of result.results || []) {
        const credits = row.credits as number;
        const debits = row.debits as number;
        movementSinceStart += credits - debits;
        if ((row.day as string) > periodEnd) continue;

        net.set(row.day as string, credits - debits);
        totals.credits += credits;
        totals.debits += debits;
        totals.interest += row.interest as number;
        totals.fees += row.fees as number;
        totals.entries += row.entries as number;
      }

      const opening = (account.balance_ledger as number) - movementSinceStart;
      const closing = opening + totals.credits - totals.debits;

      const days = daysBetween(periodStart, periodEnd) + 1;
      let balance = opening;
      let balanceSum = 0;
      for (let i = 0; i < days; i++) {
        balance += net.get(addDays(periodStart, i)) ?? 0;
        balanceSum += balance;
      }

      const statementId = generateStatementId();
      await db
        .prepare(
          `INSERT INTO statements (
            id, account_id, customer_id, period_start, period_end,
            opening_balance, closing_balance, total_credits, total_debits,
            interest_earned, fees_charged, transaction_count, average_daily_balance,
            currency, generated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          statementId,
          accountId,
          account.owner_id as string,
          periodStart,
          periodEnd,
          opening,
          closing,
          totals.credits,
          totals.debits,
          totals.interest,
          totals.fees,
          totals.entries,
          Math.round(balanceSum / days),
          account.currency as string,
          now.toISOString()
        )
        .run();

      return (await this.getStatement(statementId))!;
    },

    async getStatement(statementId: string) {
      const row = await db.prepare(`SELECT * FROM statements WHERE id = ?`).bind(statementId).first();
      return row ? mapRowToStatement(row) : null;
    },

    async listStatements(accountId: string, limit: number = 50) {
      const result = await db
        .prepare(`SELECT * FROM statements WHERE account_id = ? ORDER BY period_end DESC LIMIT ?`)
        .bind(accountId, Math.min(limit, 200))
        .all();
      return (result.results || []).map(mapRowToStatement);
    },
  };
}

function mapRowToStatement(row: Record<string, unknown>): Statement {
  const amount = (key: string) => ({
    value: row[key] as number,
    currency: row.currency as CurrencyCode,
  });
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    customer_id: row.customer_id as string,
    status: row.status as StatementStatus,
    period_start: row.period_start as string,
    period_end: row.period_end as string,
    opening_balance: amount('opening_balance'),
    closing_balance: amount('closing_balance'),
    total_credits: amount('total_credits'),
    total_debits: amount('total_debits'),
    interest_earned: amount('interest_earned'),
    fees_charged: amount('fees_charged'),
    transaction_count: row.transaction_count as number,
    average_daily_balance: amount('average_daily_balance'),
    generated_at: row.generated_at as string,
    delivered_at: (row.delivered_at as string) ?? undefined,
  };
}
