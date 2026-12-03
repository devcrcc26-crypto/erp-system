/** IANA timezone of the company calendar (Addis Ababa, UTC+3). */
export const ADDIS_TIME_ZONE = 'Africa/Addis_Ababa';

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/;
const MS_PER_DAY = 86_400_000;

const addisDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: ADDIS_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar date (`YYYY-MM-DD`) of an instant in the Addis Ababa timezone. */
export function toAddisYyyyMmDd(date: Date): string {
  return addisDateFormatter.format(date);
}

/**
 * Parses `YYYY-MM-DD` (or an ISO string starting with it) into a UTC-midnight Date.
 * Throws on malformed input.
 */
export function parseAddisYyyyMmDd(value: string): Date {
  const match = DATE_ONLY_PATTERN.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid date: ${value}`);
  }
  const [, y, m, d] = match;
  const parsed = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (
    parsed.getUTCFullYear() !== Number(y) ||
    parsed.getUTCMonth() !== Number(m) - 1 ||
    parsed.getUTCDate() !== Number(d)
  ) {
    throw new Error(`Invalid date: ${value}`);
  }
  return parsed;
}

/** Today's calendar date (`YYYY-MM-DD`) in the Addis Ababa timezone. */
export function addisTodayYyyyMmDd(): string {
  return toAddisYyyyMmDd(new Date());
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
