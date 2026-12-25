import { D1Database } from '@cloudflare/workers-types';

/**
 * Simulation Clock
 *
 * Testing endpoints can move the bank forward in time. Anything that stamps a
 * record or compares against a deadline asks this clock rather than calling
 * `new Date()`, so advanced time is seen consistently everywhere.
 */
export async function getNow(db: D1Database): Promise<Date> {
  const row = await db
    .prepare(`SELECT time_offset_seconds FROM simulated_time WHERE id = 1`)
    .first();
  const offsetSeconds = (row?.time_offset_seconds as number) || 0;
  return new Date(Date.now() + offsetSeconds * 1000);
}

/** Timestamp used by end-of-day jobs so postings land on the day they cover. */
export function endOfDay(businessDate: string): string {
  return `${businessDate}T23:59:59.000Z`;
}
