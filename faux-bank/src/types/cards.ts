import { z } from 'zod';
import { AccountId, Amount } from './core';

// =============================================================================
// CARD ISSUANCE
//
// Full card lifecycle from request through activation, spend controls,
// replacement and closure. Primary account numbers are returned exactly once,
// at issuance; only the BIN and last four digits are ever persisted.
// =============================================================================

export const CardNetwork = z.enum(['FAUXVISA', 'FAUXMASTER']);
export type CardNetwork = z.infer<typeof CardNetwork>;

export const CardProduct = z.enum(['DEBIT', 'CREDIT', 'PREPAID']);
export type CardProduct = z.infer<typeof CardProduct>;

/** Virtual cards are usable immediately; physical cards ship and must be activated. */
export const CardFormFactor = z.enum(['PHYSICAL', 'VIRTUAL']);
export type CardFormFactor = z.infer<typeof CardFormFactor>;

export const CardStatus = z.enum([
  'REQUESTED', // Ordered, not yet produced
  'ISSUED', // Produced and shipped, awaiting activation
  'ACTIVE', // Activated and usable
  'SUSPENDED', // Temporarily blocked by the cardholder or the bank
  'EXPIRED', // Past its expiration date
  'CLOSED', // Permanently closed
]);
export type CardStatus = z.infer<typeof CardStatus>;

/** Why a card was suspended or closed — drives whether a replacement is free. */
export const CardBlockReason = z.enum([
  'CARDHOLDER_REQUEST',
  'LOST',
  'STOLEN',
  'FRAUD_SUSPECTED',
  'DAMAGED',
  'COMPROMISED',
  'ACCOUNT_CLOSED',
  'EXPIRED',
]);
export type CardBlockReason = z.infer<typeof CardBlockReason>;

/**
 * Per-card spend controls, evaluated at authorization time in addition to the
 * account's own limits. A card can be more restrictive than its account but
 * never more permissive.
 *
 * Fields carry no defaults: a partial update would apply them, resetting every
 * control it did not mention. New cards start from the card service's defaults.
 */
export const CardControls = z.object({
  /** Maximum value of any single authorization. */
  single_transaction_limit: z.number().int().nonnegative(),
  /** Rolling limit across a calendar day. */
  daily_limit: z.number().int().nonnegative(),
  /** Rolling limit across a calendar month. */
  monthly_limit: z.number().int().nonnegative(),
  /** Merchant category codes the card may be used at; empty means all. */
  allowed_merchant_categories: z.array(z.string().max(8)).max(50),
  /** Merchant category codes explicitly refused. */
  blocked_merchant_categories: z.array(z.string().max(8)).max(50),
  international_allowed: z.boolean(),
  atm_allowed: z.boolean(),
  online_allowed: z.boolean(),
  contactless_allowed: z.boolean(),
});
export type CardControls = z.infer<typeof CardControls>;

export const Card = z.object({
  id: z.string(),
  account_id: AccountId,
  customer_id: z.string(),

  network: CardNetwork,
  product: CardProduct,
  form_factor: CardFormFactor,
  status: CardStatus,
  block_reason: CardBlockReason.optional(),

  /** Token presented to the authorization API in place of the PAN. */
  token: z.string(),
  /** Issuer identification number — the leading digits of the PAN. */
  bin: z.string().length(6),
  last4: z.string().length(4),
  /** Expiration month, 1-12. */
  expiry_month: z.number().int().min(1).max(12),
  expiry_year: z.number().int().min(2000).max(2100),

  cardholder_name: z.string().max(64),
  pin_set: z.boolean().default(false),

  controls: CardControls,

  /** Set when this card replaces an earlier one. */
  replaces_card_id: z.string().optional(),

  metadata: z.record(z.string(), z.unknown()).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  issued_at: z.string().datetime().optional(),
  activated_at: z.string().datetime().optional(),
  closed_at: z.string().datetime().optional(),
});
export type Card = z.infer<typeof Card>;

/**
 * The one-time issuance payload. The full PAN and CVV appear here and are
 * never retrievable again.
 */
export const IssuedCardSecrets = z.object({
  pan: z.string(),
  cvv: z.string(),
  expiry: z.string(), // MM/YY
});
export type IssuedCardSecrets = z.infer<typeof IssuedCardSecrets>;

/** Running spend totals used to enforce the card's rolling limits. */
export const CardSpendSnapshot = z.object({
  card_id: z.string(),
  daily_spent: Amount,
  monthly_spent: Amount,
  daily_limit: Amount,
  monthly_limit: Amount,
  as_of: z.string().datetime(),
});
export type CardSpendSnapshot = z.infer<typeof CardSpendSnapshot>;

// =============================================================================
// REQUESTS
// =============================================================================

export const IssueCardRequest = z.object({
  account_id: AccountId,
  product: CardProduct,
  form_factor: CardFormFactor.default('VIRTUAL'),
  network: CardNetwork.default('FAUXVISA'),
  cardholder_name: z.string().min(1).max(64),
  controls: CardControls.partial().optional(),
  /** Credit line in cents; required for CREDIT cards, invalid otherwise. */
  credit_limit: z.number().int().positive().max(100_000_000).optional(),
  /** Card validity in months; defaults to a typical three-year term. */
  validity_months: z.number().int().min(1).max(120).default(36),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type IssueCardRequest = z.infer<typeof IssueCardRequest>;

export const ActivateCardRequest = z.object({
  /** Last four digits, confirmed by the cardholder on activation. */
  last4: z.string().length(4),
});
export type ActivateCardRequest = z.infer<typeof ActivateCardRequest>;

export const SetCardPinRequest = z.object({
  pin: z.string().regex(/^\d{4}$/, 'PIN must be exactly 4 digits'),
});
export type SetCardPinRequest = z.infer<typeof SetCardPinRequest>;

export const BlockCardRequest = z.object({
  reason: CardBlockReason,
  /** Permanently close instead of temporarily suspending. */
  permanent: z.boolean().default(false),
});
export type BlockCardRequest = z.infer<typeof BlockCardRequest>;

/**
 * Replace a card. The original is closed and a new number is always issued —
 * the primary account number is never stored, so it cannot be carried forward
 * even for a damaged-card reissue.
 */
export const ReplaceCardRequest = z.object({
  reason: CardBlockReason,
  form_factor: CardFormFactor.optional(),
});
export type ReplaceCardRequest = z.infer<typeof ReplaceCardRequest>;

export const UpdateCardControlsRequest = CardControls.partial();
export type UpdateCardControlsRequest = z.infer<typeof UpdateCardControlsRequest>;
