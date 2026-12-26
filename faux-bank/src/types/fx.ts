import { z } from 'zod';
import { Amount, CurrencyCode } from './core';

// =============================================================================
// FOREIGN EXCHANGE
//
// Cross-currency movement is priced from a mid-market rate plus a spread. A
// customer buying the quote currency pays the ask; selling it earns the bid.
// =============================================================================

/**
 * Exchange rates are stored as integers scaled by 10^8, which keeps eight
 * decimal places of precision without floating-point drift in storage.
 */
export const RATE_SCALE = 100_000_000;

/** Convert a scaled integer rate to a decimal multiplier. */
export function rateToDecimal(scaledRate: number): number {
  return scaledRate / RATE_SCALE;
}

/** Convert a decimal multiplier to the scaled integer representation. */
export function decimalToRate(decimal: number): number {
  return Math.round(decimal * RATE_SCALE);
}

export const RateSource = z.enum(['SIMULATED', 'MANUAL', 'REFERENCE']);
export type RateSource = z.infer<typeof RateSource>;

/**
 * A currency pair quotation. `rate` expresses how many units of the quote
 * currency one unit of the base currency buys.
 */
export const ExchangeRate = z.object({
  base_currency: CurrencyCode,
  quote_currency: CurrencyCode,
  /** Mid-market rate, scaled by RATE_SCALE. */
  mid_rate: z.number().int().positive(),
  /** Rate at which the bank buys the base currency. */
  bid_rate: z.number().int().positive(),
  /** Rate at which the bank sells the base currency. */
  ask_rate: z.number().int().positive(),
  /** Half-spread applied either side of mid, in basis points. */
  spread_bps: z.number().int().nonnegative(),
  source: RateSource.default('SIMULATED'),
  as_of: z.string().datetime(),
});
export type ExchangeRate = z.infer<typeof ExchangeRate>;

export const FxQuoteStatus = z.enum(['ACTIVE', 'EXECUTED', 'EXPIRED', 'CANCELED']);
export type FxQuoteStatus = z.infer<typeof FxQuoteStatus>;

/** How long a quote is held before it must be re-priced. */
export const FX_QUOTE_TTL_SECONDS = 90;

/**
 * A firm price held for a short window. Executing the quote converts at the
 * locked rate regardless of subsequent market movement.
 */
export const FxQuote = z.object({
  id: z.string(),
  status: FxQuoteStatus,
  sell_currency: CurrencyCode,
  buy_currency: CurrencyCode,
  sell_amount: z.number().int().positive(),
  buy_amount: z.number().int().positive(),
  /** Locked rate, scaled by RATE_SCALE. */
  rate: z.number().int().positive(),
  mid_rate: z.number().int().positive(),
  /** Revenue the bank earns from the spread, in the sell currency. */
  spread_cost: z.number().int().nonnegative(),
  created_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  executed_at: z.string().datetime().optional(),
});
export type FxQuote = z.infer<typeof FxQuote>;

/** Result of executing a cross-currency conversion. */
export const FxConversion = z.object({
  quote_id: z.string(),
  sell_transaction_id: z.string().uuid(),
  buy_transaction_id: z.string().uuid(),
  sold: Amount,
  bought: Amount,
  rate: z.number().int().positive(),
  rate_display: z.string(),
  executed_at: z.string().datetime(),
});
export type FxConversion = z.infer<typeof FxConversion>;

// =============================================================================
// REQUESTS
// =============================================================================

export const GetFxQuoteRequest = z
  .object({
    sell_currency: CurrencyCode,
    buy_currency: CurrencyCode,
    /** Provide exactly one side; the other is derived from the rate. */
    sell_amount: z.number().int().positive().optional(),
    buy_amount: z.number().int().positive().optional(),
  })
  .refine((d) => !!d.sell_amount !== !!d.buy_amount, {
    message: 'Provide exactly one of sell_amount or buy_amount',
  })
  .refine((d) => d.sell_currency !== d.buy_currency, {
    message: 'sell_currency and buy_currency must differ',
  });
export type GetFxQuoteRequest = z.infer<typeof GetFxQuoteRequest>;

export const ExecuteFxConversionRequest = z.object({
  quote_id: z.string(),
  /** Account debited in the sell currency. */
  from_account_id: z.string(),
  /** Account credited in the buy currency. */
  to_account_id: z.string(),
  reference: z.string().max(64).optional(),
});
export type ExecuteFxConversionRequest = z.infer<typeof ExecuteFxConversionRequest>;

export const SetExchangeRateRequest = z.object({
  base_currency: CurrencyCode,
  quote_currency: CurrencyCode,
  /** Mid-market rate as a decimal, e.g. 0.92 for FXUSD to FXEUR. */
  mid_rate: z.number().positive(),
  spread_bps: z.number().int().min(0).max(1000).default(50),
});
export type SetExchangeRateRequest = z.infer<typeof SetExchangeRateRequest>;
