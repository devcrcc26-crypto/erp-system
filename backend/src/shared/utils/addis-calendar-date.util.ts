import {
  COMPANY_TIMEZONE,
  getTodayInTimezone,
  parseLocalDateOnly,
  toDateOnlyInTimezone,
} from './date-validation.util';

/** IANA timezone of the company calendar (Addis Ababa, UTC+3). */
export const ADDIS_TIME_ZONE: string = COMPANY_TIMEZONE;

const MS_PER_DAY = 86_400_000;

/** Calendar date (`YYYY-MM-DD`) of an instant in the Addis Ababa timezone. */
export function toAddisYyyyMmDd(date: Date): string {
  return toDateOnlyInTimezone(date, ADDIS_TIME_ZONE);
}

/**
 * Parses `YYYY-MM-DD` (or an ISO string starting with it) into a UTC-midnight Date.
 * Throws on malformed input.
 */
export function parseAddisYyyyMmDd(value: string): Date {
  return parseLocalDateOnly(value);
}

/** Today's calendar date (`YYYY-MM-DD`) in the Addis Ababa timezone. */
export function addisTodayYyyyMmDd(): string {
  return getTodayInTimezone(ADDIS_TIME_ZONE);
}

function toUtcMidnight(value: Date | string): Date {
  return typeof value === 'string'
    ? parseAddisYyyyMmDd(value)
    : parseAddisYyyyMmDd(toAddisYyyyMmDd(value));
}

/**
 * Every calendar day from `from` to `to` inclusive as UTC-midnight Dates.
 * Strings are read as `YYYY-MM-DD`; Date instants are mapped to their Addis calendar day.
 * Returns an empty array when `to` is before `from`.
 */
export function eachAddisDateInclusive(
  from: Date | string,
  to: Date | string,
): Date[] {
  const start = toUtcMidnight(from);
  const end = toUtcMidnight(to);
  const days: Date[] = [];
  for (let t = start.getTime(); t <= end.getTime(); t += MS_PER_DAY) {
    days.push(new Date(t));
  }
  return days;
}
