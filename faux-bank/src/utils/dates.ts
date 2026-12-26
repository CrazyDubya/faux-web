/**
 * Business Date Utilities
 *
 * Banking operations run on a business-day calendar, not a wall clock.
 * Settlement dates, loan due dates, dispute deadlines and batch cutoffs all
 * skip weekends and Federal Reserve holidays.
 *
 * Dates are handled as `YYYY-MM-DD` strings in UTC to keep the calendar
 * deterministic regardless of where the worker executes.
 */

/** A calendar date in `YYYY-MM-DD` form. */
export type BusinessDate = string;

/**
 * Federal Reserve Bank holiday schedule.
 *
 * The Fed observes a different rule from the general federal-employee
 * schedule: a holiday falling on a Saturday is NOT observed on the preceding
 * Friday (banks stay open), while a holiday falling on a Sunday IS observed
 * on the following Monday.
 */
const FIXED_DATE_HOLIDAYS: Array<{ month: number; day: number; name: string }> = [
  { month: 1, day: 1, name: "New Year's Day" },
  { month: 6, day: 19, name: 'Juneteenth National Independence Day' },
  { month: 7, day: 4, name: 'Independence Day' },
  { month: 11, day: 11, name: 'Veterans Day' },
  { month: 12, day: 25, name: 'Christmas Day' },
];

const FLOATING_HOLIDAYS: Array<{
  month: number;
  weekday: number;
  occurrence: number; // 1-4 for nth, -1 for last
  name: string;
}> = [
  { month: 1, weekday: 1, occurrence: 3, name: 'Birthday of Martin Luther King, Jr.' },
  { month: 2, weekday: 1, occurrence: 3, name: "Washington's Birthday" },
  { month: 5, weekday: 1, occurrence: -1, name: 'Memorial Day' },
  { month: 9, weekday: 1, occurrence: 1, name: 'Labor Day' },
  { month: 10, weekday: 1, occurrence: 2, name: 'Columbus Day' },
  { month: 11, weekday: 4, occurrence: 4, name: 'Thanksgiving Day' },
];

/** Build a UTC Date from a `YYYY-MM-DD` string. */
export function parseDate(date: BusinessDate): Date {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

/** Format a Date as `YYYY-MM-DD` in UTC. */
export function formatDate(date: Date): BusinessDate {
  return date.toISOString().slice(0, 10);
}

/** Extract the business date from an ISO timestamp. */
export function toBusinessDate(isoTimestamp: string): BusinessDate {
  return isoTimestamp.slice(0, 10);
}

/** Add (or subtract, with a negative count) calendar days. */
export function addDays(date: BusinessDate, days: number): BusinessDate {
  const d = parseDate(date);
  d.setUTCDate(d.getUTCDate() + days);
  return formatDate(d);
}

/**
 * Add calendar months, clamping to the last valid day of the target month.
 * Jan 31 + 1 month yields Feb 28 (or Feb 29 in a leap year), matching how
 * loan payment due dates roll forward.
 */
export function addMonths(date: BusinessDate, months: number): BusinessDate {
  const d = parseDate(date);
  const targetDay = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDayOfMonth = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)
  ).getUTCDate();
  d.setUTCDate(Math.min(targetDay, lastDayOfMonth));
  return formatDate(d);
}

/** Whole days between two dates (`to - from`). */
export function daysBetween(from: BusinessDate, to: BusinessDate): number {
  const ms = parseDate(to).getTime() - parseDate(from).getTime();
  return Math.round(ms / 86_400_000);
}

/** Resolve the nth (or last, with -1) weekday of a month to a date. */
function nthWeekdayOfMonth(
  year: number,
  month: number,
  weekday: number,
  occurrence: number
): BusinessDate {
  if (occurrence === -1) {
    const lastDay = new Date(Date.UTC(year, month, 0));
    const offset = (lastDay.getUTCDay() - weekday + 7) % 7;
    lastDay.setUTCDate(lastDay.getUTCDate() - offset);
    return formatDate(lastDay);
  }

  const firstDay = new Date(Date.UTC(year, month - 1, 1));
  const offset = (weekday - firstDay.getUTCDay() + 7) % 7;
  firstDay.setUTCDate(1 + offset + (occurrence - 1) * 7);
  return formatDate(firstDay);
}

/**
 * All Federal Reserve holidays observed in a given year, keyed by the date
 * banks are actually closed.
 */
export function getHolidays(year: number): Map<BusinessDate, string> {
  const holidays = new Map<BusinessDate, string>();

  for (const { month, day, name } of FIXED_DATE_HOLIDAYS) {
    const actual = new Date(Date.UTC(year, month - 1, day));
    const weekday = actual.getUTCDay();

    if (weekday === 0) {
      // Sunday holidays are observed the following Monday.
      holidays.set(addDays(formatDate(actual), 1), `${name} (observed)`);
    } else if (weekday === 6) {
      // Saturday holidays are not observed by the Federal Reserve.
      continue;
    } else {
      holidays.set(formatDate(actual), name);
    }
  }

  for (const { month, weekday, occurrence, name } of FLOATING_HOLIDAYS) {
    holidays.set(nthWeekdayOfMonth(year, month, weekday, occurrence), name);
  }

  return holidays;
}

/** True when the date falls on a Saturday or Sunday. */
export function isWeekend(date: BusinessDate): boolean {
  const day = parseDate(date).getUTCDay();
  return day === 0 || day === 6;
}

/** True when the date is a Federal Reserve holiday. */
export function isHoliday(date: BusinessDate): boolean {
  const year = parseDate(date).getUTCFullYear();
  return getHolidays(year).has(date);
}

/** True when banks are open: a weekday that is not a Fed holiday. */
export function isBusinessDay(date: BusinessDate): boolean {
  return !isWeekend(date) && !isHoliday(date);
}

/** The next business day strictly after the given date. */
export function nextBusinessDay(date: BusinessDate): BusinessDate {
  let candidate = addDays(date, 1);
  while (!isBusinessDay(candidate)) {
    candidate = addDays(candidate, 1);
  }
  return candidate;
}

/** The most recent business day strictly before the given date. */
export function previousBusinessDay(date: BusinessDate): BusinessDate {
  let candidate = addDays(date, -1);
  while (!isBusinessDay(candidate)) {
    candidate = addDays(candidate, -1);
  }
  return candidate;
}

/**
 * Advance by a number of business days. `addBusinessDays(d, 0)` rolls forward
 * to the next business day when `d` itself is a weekend or holiday.
 */
export function addBusinessDays(date: BusinessDate, count: number): BusinessDate {
  let result = date;

  if (count === 0) {
    while (!isBusinessDay(result)) {
      result = addDays(result, 1);
    }
    return result;
  }

  const step = count > 0 ? 1 : -1;
  let remaining = Math.abs(count);
  while (remaining > 0) {
    result = addDays(result, step);
    if (isBusinessDay(result)) {
      remaining--;
    }
  }
  return result;
}

/** Count business days in `[from, to)`. */
export function businessDaysBetween(from: BusinessDate, to: BusinessDate): number {
  if (from === to) return 0;

  const forward = from < to;
  const [start, end] = forward ? [from, to] : [to, from];

  let count = 0;
  let cursor = start;
  while (cursor < end) {
    if (isBusinessDay(cursor)) count++;
    cursor = addDays(cursor, 1);
  }

  return forward ? count : -count;
}

/** The last calendar day of the month containing `date`. */
export function endOfMonth(date: BusinessDate): BusinessDate {
  const d = parseDate(date);
  return formatDate(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
}

/** The first calendar day of the month containing `date`. */
export function startOfMonth(date: BusinessDate): BusinessDate {
  return `${date.slice(0, 7)}-01`;
}

/** True when `date` is the last calendar day of its month. */
export function isEndOfMonth(date: BusinessDate): boolean {
  return date === endOfMonth(date);
}

/** Days in the year containing `date` — 366 in a leap year. */
export function daysInYear(date: BusinessDate): number {
  const year = parseDate(date).getUTCFullYear();
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return isLeap ? 366 : 365;
}
