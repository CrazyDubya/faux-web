import { Context } from 'hono';
import { Agent } from '../types';
import { Errors } from '../utils/errors';

/**
 * Rate Limiting
 *
 * Counters live in one database row per agent per minute. Each is raised and
 * read back in a single statement, so simultaneous requests cannot slip past a
 * limit. KV is unsuitable: it is eventually consistent and accepts about one
 * write per second to a key.
 */

const MINUTE_MS = 60_000;
const KEEP_MS = 2 * 24 * 60 * MINUTE_MS;

function minuteStart(now: number = Date.now()): string {
  return new Date(Math.floor(now / MINUTE_MS) * MINUTE_MS).toISOString();
}

/** Raise one of this minute's counters and return its new value. */
async function increment(
  c: Context,
  agentId: string,
  counter: 'request_count' | 'transaction_count'
): Promise<number> {
  const row = await c.env.DB
    .prepare(
      `INSERT INTO agent_rate_limits (agent_id, window_start, window_type, ${counter})
       VALUES (?, ?, 'MINUTE', 1)
       ON CONFLICT (agent_id, window_start, window_type)
       DO UPDATE SET ${counter} = ${counter} + 1
       RETURNING ${counter} AS count`
    )
    .bind(agentId, minuteStart())
    .first();
  return row!.count as number;
}

/** Count a request against the agent's limit, throwing once it is used up. */
export async function enforceRequestRateLimit(c: Context, agent: Agent): Promise<void> {
  const limit = agent.requests_per_minute;
  const count = await increment(c, agent.id, 'request_count');

  c.header('X-RateLimit-Limit', limit.toString());
  c.header('X-RateLimit-Remaining', Math.max(0, limit - count).toString());

  if (count === 1) {
    // First request of a new minute: drop windows too old to matter.
    await c.env.DB
      .prepare(`DELETE FROM agent_rate_limits WHERE agent_id = ? AND window_start < ?`)
      .bind(agent.id, new Date(Date.now() - KEEP_MS).toISOString())
      .run();
  }
  if (count > limit) {
    const retryAfter = Math.ceil((MINUTE_MS - (Date.now() % MINUTE_MS)) / 1000);
    c.header('Retry-After', retryAfter.toString());
    throw Errors.tooManyRequests(retryAfter);
  }
}

/**
 * Transaction rate limit check (call from transaction endpoints)
 */
export async function checkTransactionRateLimit(c: Context, amount: number): Promise<boolean> {
  const agent = c.get('agent') as Agent | undefined;
  if (!agent) return true;

  if (amount > agent.single_transaction_limit) {
    throw Errors.limitExceeded('single_transaction', agent.single_transaction_limit, amount);
  }
  return (await increment(c, agent.id, 'transaction_count')) <= agent.transactions_per_minute;
}

/**
 * Set an amount aside from the agent's daily limit before moving the money, in
 * one statement so that simultaneous requests cannot share the same headroom.
 * Returns a function that gives it back if the movement fails, or null when the
 * limit does not allow the amount.
 */
export async function reserveDailyAmount(
  c: Context,
  amount: number
): Promise<(() => Promise<void>) | null> {
  const agent = c.get('agent') as Agent | undefined;
  if (!agent) return async () => {};

  const window = minuteStart();
  const dayStart = `${window.slice(0, 10)}T00:00:00.000Z`;
  const reserved = await c.env.DB
    .prepare(
      `INSERT INTO agent_rate_limits (agent_id, window_start, window_type, amount_total)
       SELECT ?1, ?2, 'MINUTE', ?3
       WHERE (SELECT COALESCE(SUM(amount_total), 0) FROM agent_rate_limits
              WHERE agent_id = ?1 AND window_start >= ?4 AND window_type = 'MINUTE') + ?3 <= ?5
       ON CONFLICT (agent_id, window_start, window_type)
       DO UPDATE SET amount_total = amount_total + excluded.amount_total`
    )
    .bind(agent.id, window, amount, dayStart, agent.daily_amount_limit)
    .run();
  if (reserved.meta.changes === 0) return null;

  return async () => {
    await c.env.DB
      .prepare(
        `UPDATE agent_rate_limits SET amount_total = amount_total - ?
         WHERE agent_id = ? AND window_start = ? AND window_type = 'MINUTE'`
      )
      .bind(amount, agent.id, window)
      .run();
  };
}
