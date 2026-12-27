import { D1Database } from '@cloudflare/workers-types';
import { getNow } from '../utils/clock';
import { addDays, toBusinessDate } from '../utils/dates';
import { AccountScope } from './account-scope';

/**
 * Console Service
 *
 * What the operator console shows and edits that belongs to no single domain:
 * the overview figures and the fee schedule.
 */

/** Fees charged from system_config, and therefore safe to offer for editing. */
export const EDITABLE_FEES = [
  'wire_domestic_fee',
  'wire_international_fee',
  'ach_return_fee',
  'late_payment_fee',
  'merchant_discount_rate_bps',
  'merchant_per_transaction_fee',
] as const;
export type EditableFee = (typeof EDITABLE_FEES)[number];

interface DayTotals {
  transactions: number;
  /** FXUSD only; amounts in different currencies cannot be added up. */
  volume: number;
}

export interface Summary {
  as_of: string;
  accounts: { total: number; active: number; by_type: { type: string; count: number }[] };
  today: DayTotals;
  yesterday: DayTotals;
  hourly: ({ hour: number } & DayTotals)[];
  pending_authorizations: number;
  open_disputes: number;
  pending_kyc: number;
  active_agents: number;
}

export function createConsoleService(db: D1Database) {
  return {
    /** Overview of the simulated day so far, within an agent's account scope. */
    async getSummary(scope: AccountScope): Promise<Summary> {
      const now = (await getNow(db)).toISOString();
      const today = toBusinessDate(now);
      const inScope = `${scope.any('debit_account_id', 'credit_account_id')}`;
      const count = async (sql: string, ...params: unknown[]) =>
        (await db.prepare(sql).bind(...params).first())!.n as number;

      const [types, activity, authorizations, disputes, kyc, agents] = await Promise.all([
        db
          .prepare(
            `SELECT type, COUNT(*) AS count, SUM(status = 'ACTIVE') AS active FROM accounts
             WHERE owner_id IN (SELECT id FROM customers WHERE type != 'SYSTEM') AND ${scope.on('id')}
             GROUP BY type ORDER BY count DESC, type`
          )
          .bind(...scope.params())
          .all(),
        db
          .prepare(
            `SELECT substr(created_at, 1, 10) AS day, CAST(substr(created_at, 12, 2) AS INTEGER) AS hour,
               COUNT(*) AS transactions,
               SUM(CASE WHEN currency = 'FXUSD' THEN amount ELSE 0 END) AS volume
             FROM transactions WHERE created_at >= ? AND created_at < ? AND ${inScope}
             GROUP BY day, hour`
          )
          .bind(addDays(today, -1), addDays(today, 1), ...scope.params(2))
          .all(),
        count(
          `SELECT COUNT(*) AS n FROM authorizations
           WHERE status = 'APPROVED' AND ${scope.any('merchant_account_id', 'customer_account_id')}`,
          ...scope.params(2)
        ),
        count(
          `SELECT COUNT(*) AS n FROM disputes d JOIN transactions t ON t.id = d.transaction_id
           WHERE d.status NOT LIKE 'RESOLVED%' AND ${inScope}`,
          ...scope.params(2)
        ),
        count(`SELECT COUNT(*) AS n FROM kyc_verifications WHERE status = 'PENDING'`),
        count(`SELECT COUNT(*) AS n FROM agents WHERE status = 'ACTIVE'`),
      ]);

      const rows = (activity.results || []) as unknown as ({ day: string; hour: number } & DayTotals)[];
      const totals = (day: string): DayTotals => {
        const sum = { transactions: 0, volume: 0 };
        for (const row of rows.filter((r) => r.day === day)) {
          sum.transactions += row.transactions;
          sum.volume += row.volume;
        }
        return sum;
      };
      const byType = (types.results || []) as unknown as {
        type: string;
        count: number;
        active: number;
      }[];

      return {
        as_of: now,
        accounts: {
          total: byType.reduce((sum, row) => sum + row.count, 0),
          active: byType.reduce((sum, row) => sum + row.active, 0),
          by_type: byType.map(({ type, count: n }) => ({ type, count: n })),
        },
        today: totals(today),
        yesterday: totals(addDays(today, -1)),
        hourly: Array.from({ length: Number(now.slice(11, 13)) + 1 }, (_, hour) => {
          const row = rows.find((r) => r.day === today && r.hour === hour);
          return { hour, transactions: row?.transactions ?? 0, volume: row?.volume ?? 0 };
        }),
        pending_authorizations: authorizations,
        open_disputes: disputes,
        pending_kyc: kyc,
        active_agents: agents,
      };
    },

    async listFees() {
      const result = await db
        .prepare(
          `SELECT key, value, description, updated_by, updated_at FROM system_config
           WHERE key IN (${EDITABLE_FEES.map(() => '?').join(', ')})`
        )
        .bind(...EDITABLE_FEES)
        .all();
      return (result.results || []).map((row) => ({ ...row, value: Number(row.value) }));
    },

    async updateFees(fees: Partial<Record<EditableFee, number>>, agentId: string): Promise<void> {
      const now = (await getNow(db)).toISOString();
      await db.batch(
        Object.entries(fees).map(([key, value]) =>
          db
            .prepare(`UPDATE system_config SET value = ?, updated_by = ?, updated_at = ? WHERE key = ?`)
            .bind(String(value), agentId, now, key)
        )
      );
    },
  };
}
