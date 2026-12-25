import { D1Database } from '@cloudflare/workers-types';
import { FailureInjectionRequest } from '../types';
import { Errors } from '../utils/errors';
import { getNow } from '../utils/clock';

export type InjectedFailure = FailureInjectionRequest['failure_type'];

/**
 * Decide whether an active failure injection applies to an operation.
 */
export async function checkFailureInjection(
  db: D1Database,
  network: FailureInjectionRequest['network'],
  amount: number
): Promise<InjectedFailure | null> {
  const now = await getNow(db);
  const result = await db
    .prepare(
      `SELECT failure_type, probability, filters FROM failure_injections
       WHERE network = ? AND active = 1 AND expires_at > ?`
    )
    .bind(network, now.toISOString())
    .first();

  if (!result || Math.random() > (result.probability as number)) return null;

  if (result.filters) {
    const filters = JSON.parse(result.filters as string);
    if (filters.amount_above && amount < filters.amount_above) return null;
    if (filters.amount_below && amount > filters.amount_below) return null;
  }

  return result.failure_type as InjectedFailure;
}

/** Raise the API error a transfer network would produce for a failure. */
export async function assertNetworkAvailable(
  db: D1Database,
  network: 'FAUXACH' | 'FAUXWIRE',
  amount: number
): Promise<void> {
  const failure = await checkFailureInjection(db, network, amount);
  if (!failure) return;
  if (failure === 'DECLINED') throw Errors.transactionBlocked(`Declined by ${network}`);
  if (failure === 'DUPLICATE_DETECTED') throw Errors.duplicateTransaction(`${network} duplicate`);
  throw Errors.serviceUnavailable(network);
}
