import { z } from 'zod';
import { AccountId, Amount } from './core';

// =============================================================================
// REGULATORY REPORTING
//
// Bank Secrecy Act obligations: currency transaction reports, suspicious
// activity reports, and sanctions screening against the blocked-persons list.
// =============================================================================

/** Aggregate cash activity above this in one business day requires a CTR. */
export const CTR_THRESHOLD = 1_000_000; // F$10,000.00

/** Days after the reportable transaction by which a CTR must be filed. */
export const CTR_FILING_DEADLINE_DAYS = 15;

/** SAR threshold when a suspect can be identified. */
export const SAR_THRESHOLD_WITH_SUSPECT = 500_000; // F$5,000.00

/** SAR threshold when no suspect is identified. */
export const SAR_THRESHOLD_NO_SUSPECT = 2_500_000; // F$25,000.00

/** Days after detection by which a SAR must be filed. */
export const SAR_FILING_DEADLINE_DAYS = 30;

/**
 * Deposits repeatedly landing just under the CTR threshold suggest an attempt
 * to evade reporting. This band defines "just under".
 */
export const STRUCTURING_BAND_FLOOR = 900_000; // F$9,000.00

export const ReportStatus = z.enum(['DRAFT', 'PENDING_REVIEW', 'FILED', 'EXEMPT', 'DISMISSED']);
export type ReportStatus = z.infer<typeof ReportStatus>;

/**
 * A Currency Transaction Report covering one customer's aggregate reportable
 * activity on a single business day.
 */
export const CurrencyTransactionReport = z.object({
  id: z.string(),
  customer_id: z.string(),
  business_date: z.string(),
  status: ReportStatus,

  total_amount: Amount,
  /** Cash received by the bank from the customer. */
  cash_in: Amount,
  /** Cash disbursed by the bank to the customer. */
  cash_out: Amount,
  transaction_count: z.number().int().nonnegative(),
  transaction_ids: z.array(z.string()),
  account_ids: z.array(z.string()),

  filing_deadline: z.string(),
  filed_at: z.string().datetime().optional(),
  filed_by: z.string().optional(),
  review_notes: z.string().max(2000).optional(),

  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type CurrencyTransactionReport = z.infer<typeof CurrencyTransactionReport>;

/** The suspicious pattern that prompted a SAR. */
export const SuspiciousActivityType = z.enum([
  'STRUCTURING',
  'UNUSUAL_VELOCITY',
  'RAPID_MOVEMENT_OF_FUNDS',
  'UNAUTHORIZED_ACCESS',
  'IDENTITY_THEFT',
  'SANCTIONS_EVASION',
  'MONEY_LAUNDERING',
  'TERRORIST_FINANCING',
  'ELDER_FINANCIAL_EXPLOITATION',
  'OTHER',
]);
export type SuspiciousActivityType = z.infer<typeof SuspiciousActivityType>;

export const SuspiciousActivityReport = z.object({
  id: z.string(),
  customer_id: z.string().optional(),
  status: ReportStatus,
  activity_type: SuspiciousActivityType,

  /** True when the bank can identify the party behind the activity. */
  suspect_identified: z.boolean().default(false),
  total_amount: Amount,
  transaction_ids: z.array(z.string()),
  account_ids: z.array(z.string()),

  activity_start_date: z.string(),
  activity_end_date: z.string(),
  detected_at: z.string().datetime(),
  filing_deadline: z.string(),
  filed_at: z.string().datetime().optional(),
  filed_by: z.string().optional(),

  narrative: z.string().max(4000),
  /** Confidence of the detection rule that raised this, 0 to 1. */
  detection_score: z.number().min(0).max(1).default(0),
  review_notes: z.string().max(2000).optional(),

  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type SuspiciousActivityReport = z.infer<typeof SuspiciousActivityReport>;

// =============================================================================
// SANCTIONS SCREENING
// =============================================================================

export const SanctionsListType = z.enum(['SDN', 'CONSOLIDATED', 'PEP', 'INTERNAL']);
export type SanctionsListType = z.infer<typeof SanctionsListType>;

/**
 * An entry on the simulated blocked-persons list. Real screening runs against
 * the OFAC Specially Designated Nationals list; FauxBank ships a fictional
 * list with the same shape.
 */
export const SanctionsListEntry = z.object({
  id: z.string(),
  list_type: SanctionsListType,
  name: z.string(),
  /** Alternate spellings and aliases, also matched. */
  aliases: z.array(z.string()).default([]),
  entity_type: z.enum(['INDIVIDUAL', 'ENTITY', 'VESSEL', 'AIRCRAFT']),
  country: z.string().length(2).optional(),
  program: z.string().max(64).optional(),
  date_of_birth: z.string().optional(),
  added_at: z.string().datetime(),
});
export type SanctionsListEntry = z.infer<typeof SanctionsListEntry>;

export const ScreeningStatus = z.enum([
  'CLEAR', // No match; the transaction may proceed
  'POTENTIAL_MATCH', // Requires human adjudication
  'CONFIRMED_MATCH', // Funds must be blocked and reported
  'FALSE_POSITIVE', // Reviewed and cleared
]);
export type ScreeningStatus = z.infer<typeof ScreeningStatus>;

/** Score at or above which a name pair is escalated for review. */
export const SCREENING_MATCH_THRESHOLD = 0.85;

/** Days within which a blocked or rejected transaction must be reported. */
export const OFAC_REPORTING_DEADLINE_DAYS = 10;

export const ScreeningMatch = z.object({
  list_entry_id: z.string(),
  matched_name: z.string(),
  /** Similarity of the screened name to the list entry, 0 to 1. */
  score: z.number().min(0).max(1),
  list_type: SanctionsListType,
  program: z.string().optional(),
});
export type ScreeningMatch = z.infer<typeof ScreeningMatch>;

export const SanctionsScreening = z.object({
  id: z.string(),
  status: ScreeningStatus,
  /** The name that was screened. */
  subject_name: z.string(),
  subject_country: z.string().length(2).optional(),

  /** What prompted the screening. */
  context: z.enum(['CUSTOMER_ONBOARDING', 'WIRE_TRANSFER', 'ACH_TRANSFER', 'PERIODIC_REVIEW']),
  customer_id: z.string().optional(),
  reference_id: z.string().optional(),

  matches: z.array(ScreeningMatch).default([]),
  highest_score: z.number().min(0).max(1).default(0),

  /** Set when a confirmed match causes funds to be blocked. */
  blocked_amount: z.number().int().nonnegative().optional(),
  reporting_deadline: z.string().optional(),

  reviewed_by: z.string().optional(),
  review_notes: z.string().max(2000).optional(),
  reviewed_at: z.string().datetime().optional(),

  created_at: z.string().datetime(),
});
export type SanctionsScreening = z.infer<typeof SanctionsScreening>;

// =============================================================================
// REQUESTS
// =============================================================================

export const ScreenNameRequest = z.object({
  name: z.string().min(1).max(256),
  country: z.string().length(2).optional(),
  context: z
    .enum(['CUSTOMER_ONBOARDING', 'WIRE_TRANSFER', 'ACH_TRANSFER', 'PERIODIC_REVIEW'])
    .default('PERIODIC_REVIEW'),
  customer_id: z.string().max(64).optional(),
  reference_id: z.string().max(64).optional(),
});
export type ScreenNameRequest = z.infer<typeof ScreenNameRequest>;

export const ReviewScreeningRequest = z.object({
  decision: z.enum(['FALSE_POSITIVE', 'CONFIRMED_MATCH']),
  notes: z.string().max(2000),
});
export type ReviewScreeningRequest = z.infer<typeof ReviewScreeningRequest>;

export const FileReportRequest = z.object({
  notes: z.string().max(2000).optional(),
});
export type FileReportRequest = z.infer<typeof FileReportRequest>;

export const CreateSarRequest = z.object({
  customer_id: z.string().max(64).optional(),
  activity_type: SuspiciousActivityType,
  suspect_identified: z.boolean().default(false),
  amount: Amount,
  transaction_ids: z.array(z.string()).max(200).default([]),
  account_ids: z.array(AccountId).max(50).default([]),
  activity_start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  activity_end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  narrative: z.string().min(1).max(4000),
});
export type CreateSarRequest = z.infer<typeof CreateSarRequest>;
