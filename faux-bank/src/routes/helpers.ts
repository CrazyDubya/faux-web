import { Context } from 'hono';
import { createAgentService } from '../services/agents';
import { checkTransactionRateLimit, reserveDailyAmount } from '../middleware/rate-limit';
import { TransactionType } from '../types';
import { customerScope } from '../services/account-scope';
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

/** Throw unless the calling agent's scope covers a customer. None is not covered. */
export async function assertCustomerAccess(c: Context, customerId: string | undefined): Promise<void> {
  const agent = c.get('agent');
  if (!agent.account_patterns?.length) return;
  const scope = customerScope(agent);
  const covered =
    customerId !== undefined &&
    (await c.env.DB
      .prepare(`SELECT id FROM customers WHERE id = ? AND ${scope.on('customers.id')}`)
      .bind(customerId, ...scope.params())
      .first());
  if (!covered) throw Errors.insufficientPermissions('Access denied to this customer');
}

/** Throw unless the calling agent may post this type of transaction. */
export function assertTransactionType(c: Context, type: TransactionType): void {
  const allowed = c.get('agent').transaction_types;
  if (allowed?.length && !allowed.includes(type)) {
    throw Errors.insufficientPermissions(`${type} transactions`);
  }
}

/**
 * Move money within the agent's permitted types, velocity and daily limits.
 * Only a movement that succeeds counts toward the day's total.
 */
export async function withMovementLimits<T>(
  c: Context,
  type: TransactionType,
  amount: number,
  move: () => Promise<T>
): Promise<T> {
  assertTransactionType(c, type);
  if (!(await checkTransactionRateLimit(c, amount))) {
    throw Errors.velocityExceeded('transactions_per_minute');
  }
  const release = await reserveDailyAmount(c, amount);
  if (!release) {
    throw Errors.limitExceeded('daily_amount', c.get('agent').daily_amount_limit, amount);
  }
  try {
    return await move();
  } catch (error) {
    await release();
    throw error;
  }
}
