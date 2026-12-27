import { Context } from 'hono';
import { createAgentService } from '../services/agents';
import {
  checkDailyAmountLimit,
  checkTransactionRateLimit,
  recordDailyAmount,
} from '../middleware/rate-limit';
import { Errors } from '../utils/errors';

export type Env = {
  DB: D1Database;
  SESSIONS: KVNamespace;
};

/** Whether the calling agent's account scope covers an account. */
export function canAccessAccount(c: Context, accountId: string): boolean {
  return createAgentService(c.env.DB).checkAccountAccess(c.get('agent'), accountId);
}

/** Throw unless the calling agent's scope covers every account given. */
export function assertAccountAccess(c: Context, ...accountIds: string[]): void {
  for (const accountId of accountIds) {
    if (!canAccessAccount(c, accountId)) {
      throw Errors.insufficientPermissions(`Access denied to account ${accountId}`);
    }
  }
}

/**
 * Move money within the agent's velocity and daily limits. Only a movement that
 * succeeds counts toward the day's total.
 */
export async function withMovementLimits<T>(
  c: Context,
  amount: number,
  move: () => Promise<T>
): Promise<T> {
  if (!(await checkTransactionRateLimit(c, amount))) {
    throw Errors.velocityExceeded('transactions_per_minute');
  }
  if (!(await checkDailyAmountLimit(c, amount))) {
    throw Errors.limitExceeded('daily_amount', c.get('agent').daily_amount_limit, amount);
  }
  const result = await move();
  await recordDailyAmount(c, amount);
  return result;
}
