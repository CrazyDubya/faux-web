import { z } from 'zod';
import { AccountId, Amount } from './core';

// =============================================================================
// LOAN SERVICING
//
// Origination, amortization, payment application, escrow administration and
// delinquency tracking for installment credit.
// =============================================================================

export const LoanProduct = z.enum([
  'PERSONAL',
  'AUTO',
  'MORTGAGE',
  'HELOC',
  'STUDENT',
  'BUSINESS',
]);
export type LoanProduct = z.infer<typeof LoanProduct>;

export const LoanStatus = z.enum([
  'PENDING', // Originated, not yet disbursed
  'ACTIVE', // Disbursed and current
  'DELINQUENT', // One or more payments past due
  'DEFAULT', // Seriously delinquent, acceleration eligible
  'PAID_OFF', // Principal retired
  'CHARGED_OFF', // Written off as uncollectible
]);
export type LoanStatus = z.infer<typeof LoanStatus>;

export const InterestType = z.enum(['FIXED', 'VARIABLE']);
export type InterestType = z.infer<typeof InterestType>;

/**
 * Delinquency buckets used for regulatory reporting and collections routing.
 * A loan is charged off once it reaches 180 days past due for most consumer
 * products.
 */
export const DelinquencyBucket = z.enum([
  'CURRENT',
  'DPD_1_29',
  'DPD_30_59',
  'DPD_60_89',
  'DPD_90_119',
  'DPD_120_PLUS',
]);
export type DelinquencyBucket = z.infer<typeof DelinquencyBucket>;

/** Days past due at which a consumer loan is charged off. */
export const CHARGE_OFF_DAYS_PAST_DUE = 180;

/** Grace period before a late fee is assessed. */
export const LATE_FEE_GRACE_DAYS = 15;

export function delinquencyBucketFor(daysPastDue: number): DelinquencyBucket {
  if (daysPastDue <= 0) return 'CURRENT';
  if (daysPastDue < 30) return 'DPD_1_29';
  if (daysPastDue < 60) return 'DPD_30_59';
  if (daysPastDue < 90) return 'DPD_60_89';
  if (daysPastDue < 120) return 'DPD_90_119';
  return 'DPD_120_PLUS';
}

/**
 * Escrow account for a mortgage, holding funds for property taxes and
 * insurance. RESPA permits a cushion of up to two months of disbursements.
 */
export const EscrowDetails = z.object({
  enabled: z.boolean().default(false),
  balance: z.number().int().default(0),
  /** Portion of each monthly payment directed to escrow. */
  monthly_amount: z.number().int().nonnegative().default(0),
  annual_tax: z.number().int().nonnegative().default(0),
  annual_insurance: z.number().int().nonnegative().default(0),
  /** Required minimum balance; capped at two months of disbursements. */
  cushion: z.number().int().nonnegative().default(0),
  last_analysis_date: z.string().optional(),
});
export type EscrowDetails = z.infer<typeof EscrowDetails>;

export const Loan = z.object({
  id: z.string(),
  account_id: AccountId,
  customer_id: z.string(),
  product: LoanProduct,
  status: LoanStatus,

  original_principal: z.number().int().positive(),
  current_principal: z.number().int().nonnegative(),
  interest_rate_bps: z.number().int().nonnegative(),
  interest_type: InterestType.default('FIXED'),
  term_months: z.number().int().positive(),

  /** Scheduled principal-and-interest payment, excluding escrow. */
  payment_amount: z.number().int().nonnegative(),
  /** Day of month the payment is due, 1-28. */
  payment_day: z.number().int().min(1).max(28),

  /** Interest accrued since the last payment, in sub-cent micro-units. */
  accrued_interest_micros: z.number().int().default(0),
  fees_due: z.number().int().nonnegative().default(0),
  /** Partial payments accumulated toward the earliest unpaid installment. */
  installment_credit: z.number().int().nonnegative().default(0),

  escrow: EscrowDetails,

  origination_date: z.string(),
  first_payment_date: z.string(),
  maturity_date: z.string(),
  next_due_date: z.string().optional(),
  last_payment_date: z.string().optional(),
  last_accrual_date: z.string().optional(),

  days_past_due: z.number().int().nonnegative().default(0),
  delinquency_bucket: DelinquencyBucket.default('CURRENT'),
  payments_made: z.number().int().nonnegative().default(0),

  metadata: z.record(z.string(), z.unknown()).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  closed_at: z.string().datetime().optional(),
});
export type Loan = z.infer<typeof Loan>;

/** One scheduled installment. */
export const LoanScheduleEntry = z.object({
  loan_id: z.string(),
  period: z.number().int().positive(),
  due_date: z.string(),
  payment: z.number().int().nonnegative(),
  principal: z.number().int().nonnegative(),
  interest: z.number().int().nonnegative(),
  escrow: z.number().int().nonnegative().default(0),
  balance_after: z.number().int().nonnegative(),
  paid: z.boolean().default(false),
  paid_at: z.string().datetime().optional(),
});
export type LoanScheduleEntry = z.infer<typeof LoanScheduleEntry>;

/**
 * How a payment was split across the servicing waterfall.
 *
 * Regulation Z requires consumer mortgage payments to be applied to principal,
 * interest and escrow before any fees.
 */
export const PaymentApplication = z.object({
  loan_id: z.string(),
  payment_id: z.string(),
  transaction_ids: z.array(z.string().uuid()),
  amount: Amount,
  applied_to_interest: z.number().int().nonnegative(),
  applied_to_principal: z.number().int().nonnegative(),
  applied_to_escrow: z.number().int().nonnegative(),
  applied_to_fees: z.number().int().nonnegative(),
  principal_after: z.number().int().nonnegative(),
  applied_at: z.string().datetime(),
});
export type PaymentApplication = z.infer<typeof PaymentApplication>;

/** A binding quote of the amount required to retire the loan. */
export const PayoffQuote = z.object({
  loan_id: z.string(),
  quote_date: z.string(),
  /** Date through which interest is computed; the quote is void after it. */
  good_through_date: z.string(),
  principal: Amount,
  accrued_interest: Amount,
  fees: Amount,
  escrow_balance: Amount,
  /** Principal + interest + fees. Escrow is refunded separately at payoff. */
  total_payoff: Amount,
  per_diem_interest: Amount,
});
export type PayoffQuote = z.infer<typeof PayoffQuote>;

/**
 * Annual escrow analysis result under RESPA. A shortage is spread over the
 * following twelve months; a surplus above F$50 is refunded.
 */
export const EscrowAnalysis = z.object({
  loan_id: z.string(),
  analysis_date: z.string(),
  current_balance: Amount,
  required_balance: Amount,
  projected_disbursements: Amount,
  shortage: Amount,
  surplus: Amount,
  new_monthly_amount: Amount,
  /** Surplus at or above this threshold must be refunded to the borrower. */
  refund_due: Amount,
});
export type EscrowAnalysis = z.infer<typeof EscrowAnalysis>;

/** RESPA surplus refund threshold. */
export const ESCROW_SURPLUS_REFUND_THRESHOLD = 5000; // F$50.00

// =============================================================================
// REQUESTS
// =============================================================================

export const OriginateLoanRequest = z.object({
  customer_id: z.string().min(1).max(64),
  product: LoanProduct,
  principal: Amount,
  interest_rate_bps: z.number().int().min(0).max(50000),
  interest_type: InterestType.default('FIXED'),
  term_months: z.number().int().min(1).max(480),
  payment_day: z.number().int().min(1).max(28).default(1),
  /** Account the loan proceeds are disbursed into. */
  disbursement_account_id: AccountId.optional(),
  first_payment_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  escrow: z
    .object({
      annual_tax: z.number().int().nonnegative().default(0),
      annual_insurance: z.number().int().nonnegative().default(0),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type OriginateLoanRequest = z.infer<typeof OriginateLoanRequest>;

export const LoanPaymentRequest = z.object({
  amount: Amount,
  /** Account funding the payment. */
  from_account_id: AccountId,
  /** Apply the entire payment to principal, bypassing the waterfall. */
  principal_only: z.boolean().default(false),
  reference: z.string().max(64).optional(),
  idempotency_key: z.string().max(128).optional(),
});
export type LoanPaymentRequest = z.infer<typeof LoanPaymentRequest>;

export const PayoffQuoteRequest = z.object({
  /** Date the payoff funds will be received; defaults to ten days out. */
  payoff_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type PayoffQuoteRequest = z.infer<typeof PayoffQuoteRequest>;

export const DisburseEscrowRequest = z.object({
  purpose: z.enum(['PROPERTY_TAX', 'INSURANCE']),
  amount: z.number().int().positive(),
  payee: z.string().min(1).max(128),
});
export type DisburseEscrowRequest = z.infer<typeof DisburseEscrowRequest>;

export const UpdateEscrowRequest = z.object({
  annual_tax: z.number().int().nonnegative().optional(),
  annual_insurance: z.number().int().nonnegative().optional(),
});
export type UpdateEscrowRequest = z.infer<typeof UpdateEscrowRequest>;
