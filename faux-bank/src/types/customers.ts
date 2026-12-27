import { z } from 'zod';

// =============================================================================
// CUSTOMER IDENTITY
//
// Models the Customer Identification Program (CIP) and Customer Due Diligence
// (CDD) records a bank must keep: verified identity for individuals, and for
// legal entities the beneficial owners behind them.
// =============================================================================

export const CustomerType = z.enum(['INDIVIDUAL', 'BUSINESS', 'AGENT', 'SYSTEM']);
export type CustomerType = z.infer<typeof CustomerType>;

export const CustomerStatus = z.enum(['ACTIVE', 'SUSPENDED', 'CLOSED']);
export type CustomerStatus = z.infer<typeof CustomerStatus>;

/**
 * Status of the Customer Identification Program check. A customer cannot
 * transact until CIP reaches VERIFIED.
 */
export const CipStatus = z.enum(['NOT_STARTED', 'PENDING', 'VERIFIED', 'FAILED', 'EXEMPT']);
export type CipStatus = z.infer<typeof CipStatus>;

/**
 * AML risk rating driving enhanced due diligence and review cadence.
 * PROHIBITED customers are blocked from opening accounts entirely.
 */
export const RiskRating = z.enum(['LOW', 'MEDIUM', 'HIGH', 'PROHIBITED']);
export type RiskRating = z.infer<typeof RiskRating>;

export const AddressType = z.enum(['MAILING', 'PHYSICAL', 'BUSINESS', 'PREVIOUS']);
export type AddressType = z.infer<typeof AddressType>;

export const Address = z.object({
  type: AddressType.default('PHYSICAL'),
  line1: z.string().min(1).max(128),
  line2: z.string().max(128).optional(),
  city: z.string().min(1).max(64),
  region: z.string().min(1).max(64), // State / province
  postal_code: z.string().min(1).max(16),
  country: z.string().length(2).default('US'), // ISO 3166-1 alpha-2
});
export type Address = z.infer<typeof Address>;

export const PhoneType = z.enum(['MOBILE', 'HOME', 'WORK']);
export type PhoneType = z.infer<typeof PhoneType>;

export const PhoneNumber = z.object({
  type: PhoneType.default('MOBILE'),
  number: z.string().min(7).max(20),
  country_code: z.string().max(4).default('1'),
  verified: z.boolean().default(false),
});
export type PhoneNumber = z.infer<typeof PhoneNumber>;

/** Government identification presented to satisfy CIP. */
export const IdentificationType = z.enum([
  'DRIVERS_LICENSE',
  'PASSPORT',
  'STATE_ID',
  'MILITARY_ID',
  'RESIDENT_ALIEN_CARD',
]);
export type IdentificationType = z.infer<typeof IdentificationType>;

export const Identification = z.object({
  type: IdentificationType,
  issuing_region: z.string().max(64),
  issuing_country: z.string().length(2).default('US'),
  last4: z.string().length(4),
  expires_on: z.string().optional(),
});
export type Identification = z.infer<typeof Identification>;

export const EntityType = z.enum([
  'LLC',
  'C_CORP',
  'S_CORP',
  'PARTNERSHIP',
  'SOLE_PROPRIETORSHIP',
  'TRUST',
  'NONPROFIT',
  'GOVERNMENT',
]);
export type EntityType = z.infer<typeof EntityType>;

/**
 * Beneficial owner under the FinCEN CDD Rule.
 *
 * A legal entity customer must disclose every individual holding 25% or more
 * of its equity, plus a single control person (an executive with significant
 * management responsibility) regardless of ownership stake.
 */
export const BeneficialOwnerKind = z.enum(['OWNERSHIP', 'CONTROL']);
export type BeneficialOwnerKind = z.infer<typeof BeneficialOwnerKind>;

/** Minimum equity stake that triggers beneficial ownership disclosure. */
export const BENEFICIAL_OWNERSHIP_THRESHOLD_BPS = 2500; // 25%

export const BeneficialOwner = z.object({
  id: z.string(),
  customer_id: z.string(),
  kind: BeneficialOwnerKind,
  legal_first_name: z.string().min(1).max(64),
  legal_last_name: z.string().min(1).max(64),
  date_of_birth: z.string(),
  ownership_bps: z.number().int().min(0).max(10000).default(0),
  title: z.string().max(64).optional(),
  tax_id_last4: z.string().length(4).optional(),
  address: Address.optional(),
  verified: z.boolean().default(false),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type BeneficialOwner = z.infer<typeof BeneficialOwner>;

/**
 * A customer profile.
 *
 * Tax identifiers are never stored or returned in full: only the last four
 * digits are retained for display, alongside a salted hash used for matching.
 */
export const CustomerProfile = z.object({
  id: z.string(),
  type: CustomerType,
  status: CustomerStatus,
  name: z.string(),

  // Individual identity
  legal_first_name: z.string().max(64).optional(),
  legal_middle_name: z.string().max(64).optional(),
  legal_last_name: z.string().max(64).optional(),
  date_of_birth: z.string().optional(),
  citizenship: z.string().length(2).optional(),
  occupation: z.string().max(128).optional(),

  // Legal entity identity
  entity_type: EntityType.optional(),
  formation_date: z.string().optional(),
  formation_region: z.string().max(64).optional(),
  industry_code: z.string().max(8).optional(), // NAICS

  // Contact
  email: z.string().email().optional(),
  phones: z.array(PhoneNumber).default([]),
  addresses: z.array(Address).default([]),

  // Identity verification
  tax_id_last4: z.string().length(4).optional(),
  identification: Identification.optional(),
  cip_status: CipStatus.default('NOT_STARTED'),
  cip_verified_at: z.string().datetime().optional(),
  kyc_status: z.enum(['PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED']).default('PENDING'),
  kyc_verified_at: z.string().datetime().optional(),

  // Risk
  risk_rating: RiskRating.default('MEDIUM'),
  risk_reviewed_at: z.string().datetime().optional(),
  /** Politically exposed person — triggers enhanced due diligence. */
  pep_status: z.boolean().default(false),
  sanctions_screened_at: z.string().datetime().optional(),

  metadata: z.record(z.string(), z.unknown()).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type CustomerProfile = z.infer<typeof CustomerProfile>;

// =============================================================================
// REQUESTS
// =============================================================================

export const CreateCustomerRequest = z
  .object({
    type: CustomerType,
    name: z.string().min(1).max(128),

    legal_first_name: z.string().min(1).max(64).optional(),
    legal_middle_name: z.string().max(64).optional(),
    legal_last_name: z.string().min(1).max(64).optional(),
    date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').optional(),
    citizenship: z.string().length(2).optional(),
    occupation: z.string().max(128).optional(),

    entity_type: EntityType.optional(),
    formation_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    formation_region: z.string().max(64).optional(),
    industry_code: z.string().max(8).optional(),

    email: z.string().email().max(254).optional(),
    phones: z.array(PhoneNumber).max(5).optional(),
    addresses: z.array(Address).max(5).optional(),

    /** Full tax identifier; only the last four digits are retained. */
    tax_id: z.string().min(9).max(32).optional(),
    identification: Identification.optional(),
  })
  .refine(
    (data) => data.type !== 'INDIVIDUAL' || (!!data.legal_first_name && !!data.legal_last_name),
    { message: 'Individual customers require legal_first_name and legal_last_name' }
  )
  .refine((data) => data.type !== 'BUSINESS' || !!data.entity_type, {
    message: 'Business customers require entity_type',
  });
export type CreateCustomerRequest = z.infer<typeof CreateCustomerRequest>;

export const UpdateCustomerRequest = z.object({
  name: z.string().min(1).max(128).optional(),
  email: z.string().email().max(254).optional(),
  occupation: z.string().max(128).optional(),
  phones: z.array(PhoneNumber).max(5).optional(),
  addresses: z.array(Address).max(5).optional(),
  status: CustomerStatus.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateCustomerRequest = z.infer<typeof UpdateCustomerRequest>;

export const AddBeneficialOwnerRequest = z.object({
  kind: BeneficialOwnerKind,
  legal_first_name: z.string().min(1).max(64),
  legal_last_name: z.string().min(1).max(64),
  date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD'),
  ownership_bps: z.number().int().min(0).max(10000).default(0),
  title: z.string().max(64).optional(),
  tax_id: z.string().min(4).max(32).optional(),
  address: Address.optional(),
});
export type AddBeneficialOwnerRequest = z.infer<typeof AddBeneficialOwnerRequest>;

export const SetRiskRatingRequest = z.object({
  risk_rating: RiskRating,
  reason: z.string().max(512),
  pep_status: z.boolean().optional(),
});
export type SetRiskRatingRequest = z.infer<typeof SetRiskRatingRequest>;

export const CompleteCipRequest = z.object({
  identification: Identification,
  verified: z.boolean(),
  notes: z.string().max(512).optional(),
});
export type CompleteCipRequest = z.infer<typeof CompleteCipRequest>;
