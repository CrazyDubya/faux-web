import { describe, expect, it } from 'vitest';
import { addBusinessDays, addMonths, getHolidays, isBusinessDay, nextBusinessDay } from '../../utils/dates';
import { allocatePayment, calculateMonthlyPayment, dailyAccrualMicros, generateAmortizationSchedule } from '../../utils/money';
import { generatePan, isValidLuhn } from '../../utils/ids';
import { compareNames } from '../../utils/name-match';
import { isValidAccountId } from '../../utils/account-id';
import { ALL_SYSTEM_ACCOUNT_IDS } from '../../services/system-accounts';
import { isValidRoutingNumber } from '../../services/transfers';

describe('banking calendar', () => {
  it('follows the Federal Reserve rules for weekend holidays', () => {
    expect(isBusinessDay('2026-07-03')).toBe(true); // July 4 is a Saturday: banks open Friday
    expect(isBusinessDay('2027-07-05')).toBe(false); // July 4 is a Sunday: observed Monday
    expect(getHolidays(2026).get('2026-11-26')).toBe('Thanksgiving Day');
    expect(getHolidays(2026).get('2026-05-25')).toBe('Memorial Day');
  });

  it('steps over weekends and holidays', () => {
    expect(nextBusinessDay('2026-12-24')).toBe('2026-12-28');
    expect(addBusinessDays('2026-06-18', 1)).toBe('2026-06-22'); // Juneteenth, then a weekend
  });

  it('clamps month ends', () => {
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
  });
});

describe('money math', () => {
  it('matches a known mortgage payment and retires principal exactly', () => {
    expect(calculateMonthlyPayment(20_000_000, 600, 360)).toBe(119_910);
    const schedule = generateAmortizationSchedule(20_000_000, 600, 360);
    expect(schedule.reduce((sum, e) => sum + e.principal, 0)).toBe(20_000_000);
    expect(generateAmortizationSchedule(1000, 0, 3).map((e) => e.payment)).toEqual([334, 334, 332]);
  });

  it('keeps sub-cent accruals', () => {
    expect(dailyAccrualMicros(100, 450)).toBe(123);
  });

  it('allocates in order and reports the excess', () => {
    const { allocations, overpayment } = allocatePayment(150, [{ name: 'a', due: 100 }, { name: 'b', due: 20 }]);
    expect(allocations.map((a) => a.applied)).toEqual([100, 20]);
    expect(overpayment).toBe(30);
  });
});

describe('identifiers', () => {
  it('generates Luhn-valid card numbers', () => {
    expect(isValidLuhn('4111111111111111')).toBe(true);
    expect(isValidLuhn('4111111111111112')).toBe(false);
    expect(isValidLuhn(generatePan())).toBe(true);
  });

  it('checks routing numbers', () => {
    expect(isValidRoutingNumber('021000021')).toBe(true);
    expect(isValidRoutingNumber('021000022')).toBe(false);
  });

  it('gives every system account a valid check code', () => {
    expect(ALL_SYSTEM_ACCOUNT_IDS.filter((id) => !isValidAccountId(id))).toEqual([]);
  });
});

describe('sanctions name matching', () => {
  it('sees through order, accents and punctuation, not coincidence', () => {
    expect(compareNames('Kelvane, Vantor', 'Vantor Kelvane')).toBe(1);
    expect(compareNames('Vántor Kelvane', 'Vantor Kelvane')).toBe(1);
    expect(compareNames('Vantor Kelvan', 'Vantor Kelvane')).toBeGreaterThan(0.95);
    expect(compareNames('Maria Gonzalez', 'Vantor Kelvane')).toBeLessThan(0.7);
  });
});
