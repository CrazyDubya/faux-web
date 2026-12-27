/**
 * ID Generation Utilities for FauxBank
 *
 * Various ID formats used throughout the system.
 */

/**
 * Generate a UUID v4
 */
export function generateUUID(): string {
  return crypto.randomUUID();
}

/**
 * SECURITY: Generate cryptographically secure random bytes
 */
function secureRandomInt(max: number): number {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return bytes[0] % max;
}

/**
 * Generate an alpha-only ID with a prefix
 * Format: PREFIX-XXXX-XXXX-XXXX (where X is A-Z)
 * SECURITY FIX: Uses crypto.getRandomValues instead of Math.random
 */
export function generateAlphaId(prefix: string): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let result = prefix + '-';

  for (let i = 0; i < 12; i++) {
    if (i > 0 && i % 4 === 0) {
      result += '-';
    }
    result += letters[secureRandomInt(26)];
  }

  return result;
}

/**
 * Generate a session ID
 * Format: SES-XXXX-XXXX-XXXX
 */
export function generateSessionId(): string {
  return generateAlphaId('SES');
}

/**
 * Generate a customer ID
 * Format: CUST-XXXX-XXXX-XXXX
 */
export function generateCustomerId(): string {
  return generateAlphaId('CUST');
}

/**
 * Generate a dispute ID
 * Format: DSP-XXXX-XXXX-XXXX
 */
export function generateDisputeId(): string {
  return generateAlphaId('DSP');
}

/**
 * Generate a KYC verification ID
 * Format: KYC-XXXX-XXXX-XXXX
 */
export function generateKycId(): string {
  return generateAlphaId('KYC');
}

/**
 * Generate an authorization ID
 * Format: AUTH-XXXX-XXXX-XXXX
 */
export function generateAuthorizationId(): string {
  return generateAlphaId('AUTH');
}

/**
 * Generate a wire transfer ID
 * Format: WIRE-XXXX-XXXX-XXXX
 */
export function generateWireId(): string {
  return generateAlphaId('WIRE');
}

/**
 * Generate a chargeback ID
 * Format: CHB-XXXX-XXXX-XXXX
 */
export function generateChargebackId(): string {
  return generateAlphaId('CHB');
}

/**
 * Generate an audit log ID
 * Format: LOG-XXXX-XXXX-XXXX
 */
export function generateLogId(): string {
  return generateAlphaId('LOG');
}

/**
 * Generate a failure injection ID
 * Format: FAIL-XXXX-XXXX-XXXX
 */
export function generateFailureId(): string {
  return generateAlphaId('FAIL');
}

/**
 * Generate an agent token
 * Returns a secure random token for API authentication
 */
export function generateAgentToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * SECURITY: Fixed salt for token hashing (in production, use per-token salt stored with hash)
 * This provides baseline rainbow table protection
 */
const TOKEN_SALT = 'FauxBank-v1-TokenSalt-2024';

/**
 * Generate a random salt for token hashing
 */
export function generateTokenSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Hash an agent token for storage
 * SECURITY FIX: Uses salted hash to prevent rainbow table attacks
 * Format: salt$hash (salt is 32 hex chars, hash is 64 hex chars)
 */
export async function hashToken(token: string, salt?: string): Promise<string> {
  const actualSalt = salt || TOKEN_SALT;
  const encoder = new TextEncoder();
  // Combine salt + token for hashing
  const data = encoder.encode(actualSalt + token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

  // If using random salt, include it in output
  if (salt) {
    return `${salt}$${hash}`;
  }
  return hash;
}

/**
 * Verify a token against a stored hash
 * Supports both legacy (unsalted) and new (salted) format
 */
export async function verifyToken(token: string, storedHash: string): Promise<boolean> {
  if (storedHash.includes('$')) {
    // New format: salt$hash
    const [salt, _] = storedHash.split('$');
    const computed = await hashToken(token, salt);
    return computed === storedHash;
  } else {
    // Legacy format: just hash (with fixed salt)
    const computed = await hashToken(token);
    return computed === storedHash;
  }
}

/**
 * Generate a card token (for simulated cards)
 * Format: CARD-XXXX-XXXX-XXXX-XXXX
 * SECURITY FIX: Uses crypto.getRandomValues instead of Math.random
 */
export function generateCardToken(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let result = 'CARD-';

  for (let i = 0; i < 16; i++) {
    if (i > 0 && i % 4 === 0) {
      result += '-';
    }
    result += chars[secureRandomInt(chars.length)];
  }

  return result;
}

/**
 * Generate a card record ID
 * Format: CRD-XXXX-XXXX-XXXX
 */
export function generateCardId(): string {
  return generateAlphaId('CRD');
}

/**
 * FauxBank card issuer identification numbers.
 *
 * Real card networks use leading digits 3 (Amex/Diners), 4 (Visa),
 * 5 (Mastercard) and 6 (Discover). FauxBank issues on a 9 prefix, which no
 * live network assigns, so a simulated PAN can never collide with a real one.
 */
export const FAUX_CARD_BINS = {
  FAUXVISA: '900001',
  FAUXMASTER: '900002',
} as const;

/**
 * Compute the Luhn check digit for a partial card number.
 */
export function luhnCheckDigit(partialPan: string): number {
  let sum = 0;
  // The check digit will occupy the rightmost position, so doubling starts
  // with the digit immediately to its left.
  let double = true;

  for (let i = partialPan.length - 1; i >= 0; i--) {
    let digit = partialPan.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }

  return (10 - (sum % 10)) % 10;
}

/**
 * Validate a card number against its Luhn check digit.
 */
export function isValidLuhn(pan: string): boolean {
  if (!/^\d+$/.test(pan) || pan.length < 2) return false;
  const body = pan.slice(0, -1);
  const check = pan.charCodeAt(pan.length - 1) - 48;
  return luhnCheckDigit(body) === check;
}

/**
 * Generate a 16-digit simulated PAN with a valid Luhn check digit.
 */
export function generatePan(bin: string = FAUX_CARD_BINS.FAUXVISA): string {
  let body = bin;
  while (body.length < 15) {
    body += secureRandomInt(10).toString();
  }
  return body + luhnCheckDigit(body).toString();
}

/**
 * Generate a card verification value (CVV).
 */
export function generateCvv(): string {
  return secureRandomInt(1000).toString().padStart(3, '0');
}

/**
 * Generate an ACH transfer ID
 * Format: ACH-XXXX-XXXX-XXXX
 */
export function generateAchTransferId(): string {
  return generateAlphaId('ACH');
}

/**
 * Generate an ACH batch ID
 * Format: BAT-XXXX-XXXX-XXXX
 */
export function generateAchBatchId(): string {
  return generateAlphaId('BAT');
}

/**
 * Generate a 15-digit ACH trace number.
 *
 * NACHA trace numbers are the 8-digit routing prefix of the originating
 * institution followed by a 7-digit sequence unique within the batch.
 */
export function generateTraceNumber(routingPrefix: string = '09000001'): string {
  let sequence = '';
  for (let i = 0; i < 7; i++) {
    sequence += secureRandomInt(10).toString();
  }
  return routingPrefix + sequence;
}

/**
 * Generate a Fedwire-style IMAD (Input Message Accountability Data).
 *
 * Format: YYYYMMDD + 8-character source identifier + 6-digit sequence.
 */
export function generateImad(date: Date = new Date()): string {
  const datePart = date.toISOString().slice(0, 10).replace(/-/g, '');
  let sequence = '';
  for (let i = 0; i < 6; i++) {
    sequence += secureRandomInt(10).toString();
  }
  return `${datePart}FAUXBANK${sequence}`;
}

/**
 * Generate a Fedwire-style OMAD (Output Message Accountability Data).
 */
export function generateOmad(date: Date = new Date()): string {
  const datePart = date.toISOString().slice(0, 10).replace(/-/g, '');
  let sequence = '';
  for (let i = 0; i < 6; i++) {
    sequence += secureRandomInt(10).toString();
  }
  return `${datePart}FAUXFEDW${sequence}`;
}

/**
 * Generate a loan ID
 * Format: LON-XXXX-XXXX-XXXX
 */
export function generateLoanId(): string {
  return generateAlphaId('LON');
}

/**
 * Generate a Currency Transaction Report ID
 * Format: CTR-XXXX-XXXX-XXXX
 */
export function generateCtrId(): string {
  return generateAlphaId('CTR');
}

/**
 * Generate a Suspicious Activity Report ID
 * Format: SAR-XXXX-XXXX-XXXX
 */
export function generateSarId(): string {
  return generateAlphaId('SAR');
}

/**
 * Generate a sanctions screening record ID
 * Format: SCR-XXXX-XXXX-XXXX
 */
export function generateScreeningId(): string {
  return generateAlphaId('SCR');
}

/**
 * Generate a statement ID
 * Format: STM-XXXX-XXXX-XXXX
 */
export function generateStatementId(): string {
  return generateAlphaId('STM');
}

/**
 * Generate an FX quote ID
 * Format: FXQ-XXXX-XXXX-XXXX
 */
export function generateFxQuoteId(): string {
  return generateAlphaId('FXQ');
}

/**
 * Generate a settlement batch ID
 * Format: STL-XXXX-XXXX-XXXX
 */
export function generateSettlementBatchId(): string {
  return generateAlphaId('STL');
}

/**
 * Generate a scheduled job run ID
 * Format: JOB-XXXX-XXXX-XXXX
 */
export function generateJobRunId(): string {
  return generateAlphaId('JOB');
}

/**
 * Generate a beneficial owner record ID
 * Format: BEN-XXXX-XXXX-XXXX
 */
export function generateBeneficialOwnerId(): string {
  return generateAlphaId('BEN');
}
