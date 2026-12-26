/**
 * Money Math Utilities
 *
 * Every monetary value in FauxBank is an integer count of the smallest
 * currency unit (cents). These helpers keep interest, amortization and
 * payment allocation exact — no floating-point cents ever reach the ledger.
 */

/**
 * Interest accrues in sub-cent units so that a daily accrual on a small
 * balance is not silently rounded away to zero. One cent = 10,000 micros.
 */
export const MICROS_PER_CENT = 10_000;

/** Basis points per whole unit: 10,000 bps = 100%. */
export const BPS_PER_UNIT = 10_000;

/** Round to the nearest integer, with halves going away from zero. */
export function roundHalfUp(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

/** Convert whole cents to micro-units. */
export function centsToMicros(cents: number): number {
  return cents * MICROS_PER_CENT;
}

/** Truncate micro-units down to whole cents, discarding the remainder. */
export function microsToCents(micros: number): number {
  return Math.trunc(micros / MICROS_PER_CENT);
}

/** The sub-cent remainder left after `microsToCents`. */
export function microsRemainder(micros: number): number {
  return micros - microsToCents(micros) * MICROS_PER_CENT;
}

/**
 * Daily interest accrual in micro-units, using an Actual/365 (or /366 in a
 * leap year) day-count convention.
 *
 * Operations are ordered to divide before multiplying by the micro scale so
 * that large balances never overflow double precision.
 */
export function dailyAccrualMicros(
  balanceCents: number,
  annualRateBps: number,
  daysInYear: number = 365
): number {
  if (balanceCents <= 0 || annualRateBps <= 0) return 0;
  const dailyRate = annualRateBps / BPS_PER_UNIT / daysInYear;
  return roundHalfUp(balanceCents * dailyRate * MICROS_PER_CENT);
}

/**
 * Interest for one monthly period, in whole cents.
 * Uses a 30/360 convention: each month is exactly 1/12 of the annual rate,
 * which is what fixed-rate amortization schedules assume.
 */
export function monthlyInterestCents(balanceCents: number, annualRateBps: number): number {
  if (balanceCents <= 0 || annualRateBps <= 0) return 0;
  return roundHalfUp((balanceCents * annualRateBps) / BPS_PER_UNIT / 12);
}

/**
 * Level monthly payment for a fully-amortizing loan.
 *
 *   M = P · i / (1 − (1 + i)^−n)
 *
 * where `i` is the periodic rate and `n` the number of payments. A zero-rate
 * loan amortizes linearly.
 */
export function calculateMonthlyPayment(
  principalCents: number,
  annualRateBps: number,
  termMonths: number
): number {
  if (termMonths <= 0) {
    throw new Error('Loan term must be at least one month');
  }
  if (principalCents <= 0) return 0;

  if (annualRateBps === 0) {
    return Math.ceil(principalCents / termMonths);
  }

  const periodicRate = annualRateBps / BPS_PER_UNIT / 12;
  const payment =
    (principalCents * periodicRate) / (1 - Math.pow(1 + periodicRate, -termMonths));

  return roundHalfUp(payment);
}

/** One row of a loan amortization schedule. */
export interface AmortizationEntry {
  period: number;
  payment: number;
  principal: number;
  interest: number;
  balance: number;
}

/**
 * Build a complete amortization schedule.
 *
 * Rounding drift accumulated across periods is absorbed by the final payment,
 * so the schedule always retires the principal exactly.
 */
export function generateAmortizationSchedule(
  principalCents: number,
  annualRateBps: number,
  termMonths: number,
  paymentCents?: number
): AmortizationEntry[] {
  const payment = paymentCents ?? calculateMonthlyPayment(principalCents, annualRateBps, termMonths);
  const schedule: AmortizationEntry[] = [];

  let balance = principalCents;

  for (let period = 1; period <= termMonths; period++) {
    const interest = monthlyInterestCents(balance, annualRateBps);
    const isFinalPeriod = period === termMonths;

    let principal: number;
    let periodPayment: number;

    if (isFinalPeriod) {
      // The last payment clears whatever principal remains, plus its interest.
      principal = balance;
      periodPayment = balance + interest;
    } else {
      principal = payment - interest;

      if (principal <= 0) {
        // Payment does not cover interest: the loan negatively amortizes.
        principal = 0;
        periodPayment = payment;
      } else if (principal > balance) {
        principal = balance;
        periodPayment = balance + interest;
      } else {
        periodPayment = payment;
      }
    }

    balance -= principal;

    schedule.push({
      period,
      payment: periodPayment,
      principal,
      interest,
      balance,
    });

    if (balance === 0 && !isFinalPeriod) break;
  }

  return schedule;
}

/** A single bucket in a payment waterfall, applied in array order. */
export interface WaterfallBucket {
  name: string;
  due: number;
}

/** How much of a payment landed in each bucket. */
export interface WaterfallAllocation {
  name: string;
  applied: number;
  remaining_due: number;
}

/**
 * Apply a payment across buckets in priority order.
 *
 * Loan servicing applies funds to fees first, then accrued interest, then
 * principal, then escrow. Anything left over after every bucket is satisfied
 * is returned as `overpayment`.
 */
export function allocatePayment(
  paymentCents: number,
  buckets: WaterfallBucket[]
): { allocations: WaterfallAllocation[]; overpayment: number } {
  let remaining = paymentCents;
  const allocations: WaterfallAllocation[] = [];

  for (const bucket of buckets) {
    const applied = Math.min(remaining, Math.max(0, bucket.due));
    remaining -= applied;
    allocations.push({
      name: bucket.name,
      applied,
      remaining_due: Math.max(0, bucket.due) - applied,
    });
  }

  return { allocations, overpayment: remaining };
}

/**
 * Split an amount into `parts` shares that sum exactly to the original.
 * The indivisible remainder is spread one cent at a time across the leading
 * shares, so no value is created or destroyed.
 */
export function splitEvenly(amountCents: number, parts: number): number[] {
  if (parts <= 0) throw new Error('Cannot split into fewer than one part');

  const base = Math.trunc(amountCents / parts);
  const remainder = amountCents - base * parts;

  return Array.from({ length: parts }, (_, i) => base + (i < remainder ? 1 : 0));
}

/**
 * Apply a rate in basis points to an amount, rounding to the nearest cent.
 * Used for fee tiers, interchange and FX spreads.
 */
export function applyBps(amountCents: number, bps: number): number {
  return roundHalfUp((amountCents * bps) / BPS_PER_UNIT);
}

/**
 * Annual percentage yield from a nominal rate compounded monthly.
 *
 *   APY = (1 + r/12)^12 − 1
 *
 * Returned in basis points, matching how deposit rates are quoted.
 */
export function nominalToApyBps(nominalRateBps: number): number {
  const nominal = nominalRateBps / BPS_PER_UNIT;
  const apy = Math.pow(1 + nominal / 12, 12) - 1;
  return roundHalfUp(apy * BPS_PER_UNIT);
}
