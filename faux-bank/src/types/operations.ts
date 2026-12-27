import { z } from 'zod';
import { AccountId, Amount, CurrencyCode } from './core';

// =============================================================================
// SCHEDULED OPERATIONS
//
// The periodic work a bank performs outside of any customer request: interest
// accrual, fee assessment, statement cutting, and end-of-day settlement.
// =============================================================================

export const ScheduledJobName = z.enum([
  'ACCRUE_INTEREST', // Daily interest accrual on deposit and loan balances
  'CAPITALIZE_INTEREST', // Monthly posting of accrued interest
  'ASSESS_MONTHLY_FEES', // Monthly maintenance fee assessment
  'EXPIRE_AUTHORIZATIONS', // Release holds on stale card authorizations
  'EXPIRE_CARDS', // Expire cards past their expiry month
  'GENERATE_STATEMENTS', // Cut monthly account statements
  'SETTLE_MERCHANTS', // End-of-day merchant settlement
  'PROCESS_ACH_BATCHES', // Submit and settle ACH batches
  'ADVANCE_LOAN_CYCLE', // Assess late fees and advance delinquency buckets
  'AGGREGATE_CTR', // Detect reportable currency activity
  'DETECT_STRUCTURING', // Flag potential structuring for SAR review
]);
export type ScheduledJobName = z.infer<typeof ScheduledJobName>;

export const JobRunStatus = z.enum(['RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED']);
export type JobRunStatus = z.infer<typeof JobRunStatus>;

/**
 * A record of one execution of a scheduled job.
 *
 * Runs are keyed by job name and business date so that a retried or
 * duplicated cron invocation cannot post the same interest or fee twice.
 */
export const ScheduledJobRun = z.object({
  id: z.string(),
  job_name: ScheduledJobName,
  business_date: z.string(),
  status: JobRunStatus,
  records_processed: z.number().int().nonnegative().default(0),
  records_failed: z.number().int().nonnegative().default(0),
  /** Net value moved by the run, for reconciliation. */
  total_amount: z.number().int().default(0),
  error: z.string().max(1000).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  started_at: z.string().datetime(),
  completed_at: z.string().datetime().optional(),
});
export type ScheduledJobRun = z.infer<typeof ScheduledJobRun>;

// =============================================================================
// STATEMENTS
// =============================================================================

export const StatementStatus = z.enum(['GENERATED', 'DELIVERED']);
export type StatementStatus = z.infer<typeof StatementStatus>;

/** A periodic account statement. */
export const Statement = z.object({
  id: z.string(),
  account_id: AccountId,
  customer_id: z.string(),
  status: StatementStatus,

  period_start: z.string(),
  period_end: z.string(),

  opening_balance: Amount,
  closing_balance: Amount,
  total_credits: Amount,
  total_debits: Amount,
  interest_earned: Amount,
  fees_charged: Amount,
  transaction_count: z.number().int().nonnegative(),

  /** Average daily balance over the period, used for interest disclosure. */
  average_daily_balance: Amount,

  generated_at: z.string().datetime(),
  delivered_at: z.string().datetime().optional(),
});
export type Statement = z.infer<typeof Statement>;

// =============================================================================
// MERCHANT SETTLEMENT
// =============================================================================

export const SettlementStatus = z.enum(['OPEN', 'CLOSED', 'FUNDED']);
export type SettlementStatus = z.infer<typeof SettlementStatus>;

/**
 * One merchant's net position for a settlement date.
 *
 * Captures credit the merchant as they happen; settlement totals the day and
 * withholds processing fees. The net is gross sales less refunds, chargebacks
 * and fees.
 */
export const MerchantSettlement = z.object({
  id: z.string(),
  merchant_account_id: AccountId,
  settlement_date: z.string(),
  status: SettlementStatus,

  gross_sales: Amount,
  refunds: Amount,
  chargebacks: Amount,
  /** Interchange and processing fees withheld from the payout. */
  fees: Amount,
  net_amount: z.object({ value: z.number().int(), currency: CurrencyCode }), // negative when refunds exceed sales
  transaction_count: z.number().int().nonnegative(),

  funded_at: z.string().datetime().optional(),
  transaction_id: z.string().uuid().optional(),
  created_at: z.string().datetime(),
});
export type MerchantSettlement = z.infer<typeof MerchantSettlement>;

/** Processing fee withheld per settled card transaction, in basis points. */
export const MERCHANT_DISCOUNT_RATE_BPS = 290; // 2.90%

/** Flat per-transaction fee withheld alongside the discount rate. */
export const MERCHANT_PER_TRANSACTION_FEE = 30; // F$0.30

// =============================================================================
// REQUESTS
// =============================================================================

export const RunJobRequest = z.object({
  job_name: ScheduledJobName,
  /** Business date to run for; defaults to the last day that has ended. */
  business_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Re-run even if the job already completed for this date. */
  force: z.boolean().default(false),
});
export type RunJobRequest = z.infer<typeof RunJobRequest>;

export const GenerateStatementRequest = z.object({
  account_id: AccountId,
  period_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  period_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type GenerateStatementRequest = z.infer<typeof GenerateStatementRequest>;
