import { describe, expect, it } from '@jest/globals';
import {
  resolvePolicyValues,
  type PolicyVersionRow,
} from '../../../../shared/policy/policy-reader.util';
import { POLICY_DEFAULTS } from '../../../../shared/policy/policy-definitions';
import { dateToYyyyMmDd } from '../services/attendance-leave.util';
import { missingPunchSkipsChecks } from './attendance-recalc-policy.util';
import {
  dayDeduction,
  summarizeMonthAbsence,
  type DayDeductionContext,
  type DayDeductionDayInput,
} from './day-deduction.util';

const KEY = 'missingPunchCountsAsHalfAbsent';

function d(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day));
}

function version(value: boolean, effectiveFrom: Date, createdAtMs: number): PolicyVersionRow {
  return { key: KEY, value, effectiveFrom, createdAt: new Date(createdAtMs) };
}

function baseContext(overrides: Partial<DayDeductionContext> = {}): DayDeductionContext {
  return {
    isSunday: (date) => date.getUTCDay() === 0,
    isPublicHoliday: () => false,
    isWorkFromHome: () => false,
    siteNameForDate: () => null,
    isOnApprovedLeave: () => false,
    isOnUnpaidLeave: () => false,
    fieldMovementCoverage: () => 'NONE',
    earlyDepartureWaiver: () => 'NONE',
    isAttendanceExempt: () => false,
    ...overrides,
  };
}

/** Context that reads the policy the way recalculateAttendanceRecord does: per day. */
function contextFor(rows: readonly PolicyVersionRow[], overrides: Partial<DayDeductionContext> = {}): DayDeductionContext {
  return baseContext({
    missingPunchCountsAsHalfAbsentForDate: (date) =>
      resolvePolicyValues(rows, date).missingPunchCountsAsHalfAbsent,
    ...overrides,
  });
}

function input(date: Date, partial: Partial<DayDeductionDayInput> = {}): DayDeductionDayInput {
  return { date, clockIn: '08:00', clockOut: '17:30', isLastExportDay: false, scheduledEnd: '17:30', ...partial };
}

const clockInOnly = (date: Date): DayDeductionDayInput => input(date, { clockOut: null });
const clockOutOnly = (date: Date): DayDeductionDayInput => input(date, { clockIn: null });
const noPunches = (date: Date): DayDeductionDayInput => input(date, { clockIn: null, clockOut: null });

describe('missingPunchCountsAsHalfAbsent (day-level policy)', () => {
  const wed = d(2026, 10, 14);

  it('on → HALF_ABSENT 0.5; off → PRESENT 0 (either missing punch)', () => {
    const on = [version(true, d(2026, 1, 1), 1)];
    const off = [version(false, d(2026, 1, 1), 1)];
    for (const day of [clockInOnly(wed), clockOutOnly(wed)]) {
      expect(dayDeduction(wed, day, contextFor(on))).toMatchObject({ deduction: 0.5, status: 'HALF_ABSENT' });
      expect(dayDeduction(wed, day, contextFor(off))).toMatchObject({ deduction: 0, status: 'PRESENT' });
    }
  });

  it('no punches → ABSENT 1 whether the policy is on or off', () => {
    for (const value of [true, false]) {
      const rows = [version(value, d(2026, 1, 1), 1)];
      expect(dayDeduction(wed, noPunches(wed), contextFor(rows))).toMatchObject({ deduction: 1, status: 'ABSENT' });
    }
  });

  it('mid-month: true until the 14th, false from the 15th', () => {
    const rows = [version(true, d(2026, 10, 1), 1), version(false, d(2026, 10, 15), 2)];
    expect(resolvePolicyValues(rows, d(2026, 10, 14)).missingPunchCountsAsHalfAbsent).toBe(true);
    expect(resolvePolicyValues(rows, d(2026, 10, 15)).missingPunchCountsAsHalfAbsent).toBe(false);
    expect(resolvePolicyValues(rows, d(2026, 10, 31)).missingPunchCountsAsHalfAbsent).toBe(false);

    const context = contextFor(rows);
    const day14 = d(2026, 10, 14);
    const day15 = d(2026, 10, 15);
    expect(dayDeduction(day14, clockInOnly(day14), context)).toMatchObject({ deduction: 0.5, status: 'HALF_ABSENT' });
    expect(dayDeduction(day15, clockInOnly(day15), context)).toMatchObject({ deduction: 0, status: 'PRESENT' });

    const day16 = d(2026, 10, 16);
    const summary = summarizeMonthAbsence({
      month: 10,
      year: 2026,
      contracts: [{ startDate: d(2020, 1, 1), endDate: null }],
      dailyLogsByDate: new Map([
        [dateToYyyyMmDd(day14), clockInOnly(day14)],
        [dateToYyyyMmDd(day15), clockInOnly(day15)],
        [dateToYyyyMmDd(day16), clockOutOnly(day16)],
      ]),
      context,
    });
    expect(summary.byDate.get(dateToYyyyMmDd(day14))).toMatchObject({ deduction: 0.5, status: 'HALF_ABSENT' });
    expect(summary.byDate.get(dateToYyyyMmDd(day15))).toMatchObject({ deduction: 0, status: 'PRESENT' });
    expect(summary.byDate.get(dateToYyyyMmDd(day16))).toMatchObject({ deduction: 0, status: 'PRESENT' });
  });

  it('two versions in one month: each day uses the value in force that day', () => {
    // Default (true) → off from the 5th → on again from the 12th.
    const rows = [version(false, d(2026, 10, 5), 1), version(true, d(2026, 10, 12), 2)];
    const context = contextFor(rows);
    const expectations: Array<[Date, 'HALF_ABSENT' | 'PRESENT']> = [
      [d(2026, 10, 2), 'HALF_ABSENT'], // before the first version: default
      [d(2026, 10, 5), 'PRESENT'],
      [d(2026, 10, 9), 'PRESENT'],
      [d(2026, 10, 12), 'HALF_ABSENT'],
      [d(2026, 10, 30), 'HALF_ABSENT'],
    ];
    for (const [date, status] of expectations) {
      expect(dayDeduction(date, clockOutOnly(date), context).status).toBe(status);
    }
  });

  it('two versions on the same day: the latest saved wins', () => {
    const rows = [version(true, d(2026, 10, 5), 1), version(false, d(2026, 10, 5), 2)];
    expect(resolvePolicyValues(rows, d(2026, 10, 5)).missingPunchCountsAsHalfAbsent).toBe(false);
  });

  it('the per-day resolver wins over the month-level value; without it the month value, then the default', () => {
    const date = d(2026, 10, 14);
    const perDayOn = baseContext({
      missingPunchCountsAsHalfAbsent: false,
      missingPunchCountsAsHalfAbsentForDate: () => true,
    });
    expect(dayDeduction(date, clockInOnly(date), perDayOn).status).toBe('HALF_ABSENT');
    const monthOnly = baseContext({ missingPunchCountsAsHalfAbsent: false });
    expect(dayDeduction(date, clockInOnly(date), monthOnly).status).toBe('PRESENT');
    expect(POLICY_DEFAULTS.missingPunchCountsAsHalfAbsent).toBe(true);
    expect(dayDeduction(date, clockInOnly(date), baseContext()).status).toBe('HALF_ABSENT');
  });

  it('missing clock-in + off → not late; missing clock-out + off → no early departure', () => {
    const off = [version(false, d(2026, 1, 1), 1)];
    const context = contextFor(off, { earlyDepartureMode: 'ENFORCED' });

    // dayDeduction never reports an early-departure band without a clock-out.
    const noOut = clockInOnly(wed);
    expect(dayDeduction(wed, { ...noOut, scheduledEnd: '17:30' }, context)).toMatchObject({
      deduction: 0,
      status: 'PRESENT',
      earlyDepartureBand: 'NONE',
    });

    // The recalculation must skip late / early evaluation on those days.
    expect(
      missingPunchSkipsChecks({ countsAsHalfAbsent: false, clockIn: null, clockOut: '17:30', scanOnly: false }),
    ).toEqual({ skipLate: true, skipEarly: false });
    expect(
      missingPunchSkipsChecks({ countsAsHalfAbsent: false, clockIn: '08:00', clockOut: null, scanOnly: false }),
    ).toEqual({ skipLate: false, skipEarly: true });
    expect(
      missingPunchSkipsChecks({ countsAsHalfAbsent: false, clockIn: '08:00', clockOut: '17:30', scanOnly: false }),
    ).toEqual({ skipLate: false, skipEarly: false });
  });

  it('never skips late / early checks when the policy is on or the day is SCAN_ONLY', () => {
    expect(
      missingPunchSkipsChecks({ countsAsHalfAbsent: true, clockIn: null, clockOut: '17:30', scanOnly: false }),
    ).toEqual({ skipLate: false, skipEarly: false });
    expect(
      missingPunchSkipsChecks({ countsAsHalfAbsent: false, clockIn: null, clockOut: null, scanOnly: true }),
    ).toEqual({ skipLate: false, skipEarly: false });
  });
});
