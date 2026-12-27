import { CurrencyCode } from '../types';

/**
 * General Ledger Accounts
 *
 * Double-entry requires a counterparty for every posting. These operating
 * accounts hold the bank's own side of customer activity: fees earned,
 * interest paid, funds in flight to other institutions, and currency
 * positions.
 *
 * The identifiers carry computed check digits and are seeded by migration.
 */
export const SYSTEM_ACCOUNTS = {
  /** Central liquidity pool funding deposits and disbursements. */
  LIQUIDITY: 'CH-COMM-SEEDBANK-AA',
  /** Fee income earned by the bank. */
  FEE_INCOME: 'CH-COMM-FEEINCOM-RC',
  /** Interest expense paid out on deposit balances. */
  INTEREST_EXPENSE: 'CH-COMM-INTEREST-CO',
  /** Counterparty for money entering or leaving the bank. */
  EXTERNAL: 'CH-COMM-EXTERNAL-KS',

  /** Funds in flight between origination and ACH settlement. */
  ACH_SETTLEMENT: 'OP-COMM-ACHSETTL-ZG',

  /** Receives loan proceeds not paid into a customer account. */
  LOAN_PRINCIPAL: 'OP-COMM-LOANPRIN-KS',
  /** Interest income earned on loans. */
  LOAN_INTEREST_INCOME: 'OP-COMM-LOANINTR-CO',
  /** Pooled escrow held for borrowers. */
  ESCROW_POOL: 'OP-COMM-ESCROWPL-WY',
  /** Absorbs principal written off as uncollectible. */
  CHARGE_OFF: 'OP-COMM-CHARGEOF-GQ',
} as const;

/**
 * Currency position accounts. A cross-currency conversion sells one currency
 * into the bank's position and buys the other out of it, so each ledger leg
 * stays within a single currency.
 */
export const FX_POSITION_ACCOUNTS: Record<CurrencyCode, string> = {
  FXUSD: 'OP-COMM-FXPOSUSD-NA',
  FXEUR: 'OP-COMM-FXPOSEUR-LM',
  FXGBP: 'OP-COMM-FXPOSGBP-YM',
};

/** Every system-owned account, for excluding them from customer reporting. */
export const ALL_SYSTEM_ACCOUNT_IDS: readonly string[] = [
  ...Object.values(SYSTEM_ACCOUNTS),
  ...Object.values(FX_POSITION_ACCOUNTS),
];

export function isSystemAccount(accountId: string): boolean {
  return ALL_SYSTEM_ACCOUNT_IDS.includes(accountId);
}
