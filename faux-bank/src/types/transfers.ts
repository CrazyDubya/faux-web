import { z } from 'zod';
import { AccountId, Amount, BusinessDateString, IdempotencyKey } from './core';

// =============================================================================
// EXTERNAL TRANSFERS: ACH AND WIRE
//
// ACH follows the NACHA operating rules — standard entry class codes, batched
// settlement on a business-day calendar, and returns carrying R-codes.
// Wires follow Fedwire conventions — same-day settlement, IMAD/OMAD message
// references, and finality once settled.
// =============================================================================

/**
 * NACHA Standard Entry Class codes. The code determines the authorization the
 * originator must hold and the window in which the receiver may return it.
 */
export const AchSecCode = z.enum([
  'PPD', // Prearranged Payment and Deposit — consumer, written authorization
  'CCD', // Corporate Credit or Debit — business to business
  'WEB', // Internet-initiated consumer entry
  'TEL', // Telephone-initiated consumer entry
  'CTX', // Corporate Trade Exchange — carries remittance addenda
  'IAT', // International ACH Transaction
]);
export type AchSecCode = z.infer<typeof AchSecCode>;

/** CREDIT pushes funds to the counterparty; DEBIT pulls funds from them. */
export const AchDirection = z.enum(['CREDIT', 'DEBIT']);
export type AchDirection = z.infer<typeof AchDirection>;

/**
 * Same-day entries settle within the current banking day but are capped per
 * transaction; standard entries settle on the next banking day.
 */
export const AchSettlementSpeed = z.enum(['STANDARD', 'SAME_DAY']);
export type AchSettlementSpeed = z.infer<typeof AchSettlementSpeed>;

/** NACHA per-transaction ceiling for Same Day ACH. */
export const SAME_DAY_ACH_LIMIT = 100_000_000; // F$1,000,000.00

export const AchTransferStatus = z.enum([
  'PENDING', // Accepted by the bank, not yet in a batch
  'SUBMITTED', // Included in a batch sent to the operator
  'SETTLED', // Funds settled on the effective date
  'RETURNED', // Returned by the receiving institution
  'CANCELED', // Canceled before submission
  'FAILED', // Rejected before reaching the network
]);
export type AchTransferStatus = z.infer<typeof AchTransferStatus>;

/**
 * ACH return reason codes.
 *
 * Administrative returns (insufficient funds, closed account) must be sent by
 * the receiving institution within two banking days. Unauthorized-entry
 * returns on consumer accounts carry a 60-calendar-day window.
 */
export const AchReturnCode = z.enum([
  'R01', // Insufficient funds
  'R02', // Account closed
  'R03', // No account / unable to locate account
  'R04', // Invalid account number structure
  'R05', // Unauthorized debit to consumer account using corporate SEC code
  'R06', // Returned per originating institution's request
  'R07', // Authorization revoked by customer
  'R08', // Payment stopped
  'R09', // Uncollected funds
  'R10', // Customer advises originator not known or not authorized
  'R11', // Customer advises entry not in accordance with authorization terms
  'R12', // Branch sold to another institution
  'R13', // Invalid ACH routing number
  'R14', // Representative payee deceased or unable to continue
  'R15', // Beneficiary or account holder deceased
  'R16', // Account frozen / funds unavailable
  'R20', // Non-transaction account
  'R23', // Credit entry refused by receiver
  'R24', // Duplicate entry
  'R29', // Corporate customer advises not authorized
]);
export type AchReturnCode = z.infer<typeof AchReturnCode>;

export interface AchReturnCodeInfo {
  description: string;
  /** Banking days (administrative) or calendar days (unauthorized) to return. */
  return_window_days: number;
  /** Unauthorized returns carry the extended consumer window. */
  unauthorized: boolean;
}

export const ACH_RETURN_CODES: Record<AchReturnCode, AchReturnCodeInfo> = {
  R01: { description: 'Insufficient funds', return_window_days: 2, unauthorized: false },
  R02: { description: 'Account closed', return_window_days: 2, unauthorized: false },
  R03: { description: 'No account or unable to locate account', return_window_days: 2, unauthorized: false },
  R04: { description: 'Invalid account number structure', return_window_days: 2, unauthorized: false },
  R05: { description: 'Unauthorized debit to consumer account using corporate SEC code', return_window_days: 60, unauthorized: true },
  R06: { description: "Returned per originating institution's request", return_window_days: 2, unauthorized: false },
  R07: { description: 'Authorization revoked by customer', return_window_days: 60, unauthorized: true },
  R08: { description: 'Payment stopped', return_window_days: 2, unauthorized: false },
  R09: { description: 'Uncollected funds', return_window_days: 2, unauthorized: false },
  R10: { description: 'Customer advises originator is not known or entry not authorized', return_window_days: 60, unauthorized: true },
  R11: { description: 'Customer advises entry not in accordance with authorization terms', return_window_days: 60, unauthorized: true },
  R12: { description: 'Branch sold to another financial institution', return_window_days: 2, unauthorized: false },
  R13: { description: 'Invalid ACH routing number', return_window_days: 2, unauthorized: false },
  R14: { description: 'Representative payee deceased or unable to continue', return_window_days: 2, unauthorized: false },
  R15: { description: 'Beneficiary or account holder deceased', return_window_days: 2, unauthorized: false },
  R16: { description: 'Account frozen or funds unavailable', return_window_days: 2, unauthorized: false },
  R20: { description: 'Non-transaction account', return_window_days: 2, unauthorized: false },
  R23: { description: 'Credit entry refused by receiver', return_window_days: 2, unauthorized: false },
  R24: { description: 'Duplicate entry', return_window_days: 2, unauthorized: false },
  R29: { description: 'Corporate customer advises not authorized', return_window_days: 2, unauthorized: false },
};

export const CounterpartyAccountType = z.enum(['CHECKING', 'SAVINGS', 'GENERAL_LEDGER', 'LOAN']);
export type CounterpartyAccountType = z.infer<typeof CounterpartyAccountType>;

/**
 * The external party on the far side of a transfer. Account numbers are stored
 * masked; only the last four digits are retained.
 */
export const Counterparty = z.object({
  name: z.string().min(1).max(128),
  routing_number: z.string().regex(/^\d{9}$/, 'Routing number must be 9 digits'),
  account_last4: z.string().length(4),
  account_type: CounterpartyAccountType.default('CHECKING'),
  institution_name: z.string().max(128).optional(),
});
export type Counterparty = z.infer<typeof Counterparty>;

export const AchTransfer = z.object({
  id: z.string(),
  account_id: AccountId,
  direction: AchDirection,
  sec_code: AchSecCode,
  settlement_speed: AchSettlementSpeed,
  status: AchTransferStatus,

  amount: Amount,
  counterparty: Counterparty,

  /** 15-digit NACHA trace number assigned on submission. */
  trace_number: z.string().optional(),
  batch_id: z.string().optional(),

  /** Business date the entry is scheduled to settle. */
  effective_date: z.string(),
  settled_at: z.string().datetime().optional(),

  return_code: AchReturnCode.optional(),
  return_reason: z.string().optional(),
  returned_at: z.string().datetime().optional(),
  /** Last date the receiving institution may return this entry. */
  return_deadline: z.string().optional(),

  company_entry_description: z.string().max(10).optional(),
  addenda: z.string().max(80).optional(),

  transaction_id: z.string().uuid().optional(),
  return_transaction_id: z.string().uuid().optional(),

  agent_id: z.string().optional(),
  idempotency_key: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type AchTransfer = z.infer<typeof AchTransfer>;

export const AchBatchStatus = z.enum(['OPEN', 'SUBMITTED', 'SETTLED']);
export type AchBatchStatus = z.infer<typeof AchBatchStatus>;

export const AchBatch = z.object({
  id: z.string(),
  status: AchBatchStatus,
  settlement_speed: AchSettlementSpeed,
  effective_date: z.string(),
  entry_count: z.number().int().nonnegative(),
  total_credits: z.number().int().nonnegative(),
  total_debits: z.number().int().nonnegative(),
  submitted_at: z.string().datetime().optional(),
  settled_at: z.string().datetime().optional(),
  created_at: z.string().datetime(),
});
export type AchBatch = z.infer<typeof AchBatch>;

// =============================================================================
// WIRES
// =============================================================================

export const WireType = z.enum(['DOMESTIC', 'INTERNATIONAL']);
export type WireType = z.infer<typeof WireType>;

export const WireStatus = z.enum([
  'PENDING', // Accepted, awaiting compliance screening
  'SCREENING', // Under sanctions review
  'SUBMITTED', // Released to the wire network
  'SETTLED', // Final and irrevocable
  'REJECTED', // Refused before settlement
  'RETURNED', // Returned by the beneficiary bank
  'RECALLED', // Recalled at the originator's request after settlement
]);
export type WireStatus = z.infer<typeof WireStatus>;

/**
 * Wire beneficiary details. International wires additionally carry the
 * beneficiary bank's SWIFT/BIC and an optional intermediary institution.
 */
export const WireBeneficiary = z.object({
  name: z.string().min(1).max(128),
  address: z.string().max(256).optional(),
  account_number_last4: z.string().length(4),
  bank_name: z.string().max(128),
  /** Fedwire ABA routing number for domestic wires. */
  routing_number: z.string().regex(/^\d{9}$/).optional(),
  /** SWIFT/BIC for international wires: 8 or 11 alphanumerics. */
  swift_bic: z.string().regex(/^[A-Z0-9]{8}([A-Z0-9]{3})?$/).optional(),
  iban: z.string().max(34).optional(),
  country: z.string().length(2).default('US'),
  intermediary_bank: z.string().max(128).optional(),
  intermediary_swift: z.string().max(11).optional(),
});
export type WireBeneficiary = z.infer<typeof WireBeneficiary>;

export const WireTransfer = z.object({
  id: z.string(),
  account_id: AccountId,
  wire_type: WireType,
  status: WireStatus,

  amount: Amount,
  /** Fee charged to the originator, debited separately from the principal. */
  fee: Amount,
  beneficiary: WireBeneficiary,

  /** Input Message Accountability Data — assigned when the wire is sent. */
  imad: z.string().optional(),
  /** Output Message Accountability Data — assigned by the network on receipt. */
  omad: z.string().optional(),

  purpose: z.string().max(256).optional(),
  reference: z.string().max(64).optional(),
  originator_to_beneficiary_info: z.string().max(140).optional(),

  /** Sanctions screening outcome; a wire cannot be released until this clears. */
  screening_id: z.string().optional(),
  screening_cleared: z.boolean().default(false),

  rejection_reason: z.string().max(256).optional(),
  value_date: z.string(),
  settled_at: z.string().datetime().optional(),

  transaction_id: z.string().uuid().optional(),
  fee_transaction_id: z.string().uuid().optional(),

  agent_id: z.string().optional(),
  idempotency_key: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type WireTransfer = z.infer<typeof WireTransfer>;

// =============================================================================
// REQUESTS
// =============================================================================

export const CreateAchTransferRequest = z.object({
  account_id: AccountId,
  direction: AchDirection,
  sec_code: AchSecCode.default('PPD'),
  settlement_speed: AchSettlementSpeed.default('STANDARD'),
  amount: Amount,
  counterparty: Counterparty,
  /** Requested settlement date; rolled forward to the next banking day. */
  effective_date: BusinessDateString.optional(),
  company_entry_description: z.string().max(10).optional(),
  addenda: z.string().max(80).optional(),
  idempotency_key: IdempotencyKey.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CreateAchTransferRequest = z.infer<typeof CreateAchTransferRequest>;

export const ReturnAchTransferRequest = z.object({
  return_code: AchReturnCode,
  reason: z.string().max(256).optional(),
});
export type ReturnAchTransferRequest = z.infer<typeof ReturnAchTransferRequest>;

export const CreateWireTransferRequest = z.object({
  account_id: AccountId,
  wire_type: WireType.default('DOMESTIC'),
  amount: Amount,
  beneficiary: WireBeneficiary,
  purpose: z.string().max(256).optional(),
  reference: z.string().max(64).optional(),
  originator_to_beneficiary_info: z.string().max(140).optional(),
  idempotency_key: IdempotencyKey.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CreateWireTransferRequest = z.infer<typeof CreateWireTransferRequest>;

export const RejectWireRequest = z.object({
  reason: z.string().min(1).max(256),
});
export type RejectWireRequest = z.infer<typeof RejectWireRequest>;

export const RecallWireRequest = z.object({
  reason: z.string().min(1).max(256),
});
export type RecallWireRequest = z.infer<typeof RecallWireRequest>;
