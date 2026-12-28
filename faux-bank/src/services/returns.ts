import { D1Database } from '@cloudflare/workers-types';
import { Transaction, TransactionType } from '../types';
import { PostingCondition } from './ledger';

/**
 * Returned payments
 *
 * A payer can get money back as a refund from the payee, as a chargeback, or as
 * a credit from the bank while a dispute is decided. Together these never
 * exceed the payment. One taken back because the payee won no longer counts.
 */

/** Payments that can be refunded, charged back or disputed. */
export const RETURNABLE_TYPES: readonly TransactionType[] = ['CAPTURE', 'PAYMENT', 'TRANSFER'];

const RETURNED = `(
  SELECT COALESCE(SUM(r.amount), 0) FROM transactions r
  WHERE (
    (r.parent_transaction_id = ? AND r.type IN ('REFUND', 'CHARGEBACK'))
    OR r.id IN (SELECT provisional_credit_transaction_id FROM disputes WHERE transaction_id = ?)
  ) AND r.id NOT IN (
    SELECT provisional_credit_transaction_id FROM disputes
    WHERE transaction_id = ? AND status = 'RESOLVED_MERCHANT'
      AND provisional_credit_transaction_id IS NOT NULL
  )
)`;

/** How much of a payment has not gone back to the payer yet. */
export async function returnable(db: D1Database, payment: Transaction): Promise<number> {
  const row = await db
    .prepare(`SELECT ${RETURNED} AS returned`)
    .bind(payment.id, payment.id, payment.id)
    .first();
  return payment.amount.value - (row!.returned as number);
}

/** Condition: everything returned, this amount included, stays within the payment. */
export function withinPayment(payment: Transaction, amount: number): PostingCondition {
  return {
    sql: `${RETURNED} + ? <= ?`,
    params: [payment.id, payment.id, payment.id, amount, payment.amount.value],
  };
}
