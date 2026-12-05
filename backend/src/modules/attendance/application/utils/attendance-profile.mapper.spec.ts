import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceService } from '../services/attendance.service';
import {
  countProfileMonth,
  toProfileAttendanceDay,
  toProfileAttendanceMonths,
  type ProfileCountSource,
  type ProfileDaySource,
} from './attendance-profile.mapper';

const EMPLOYEE = '6a1f0d4e-2b51-4c64-9a0e-0d1f6b6b1a01';
const COMPANY = 'company-profile';

/** Any key that would carry an attendance-day total or a pay figure. */
const FORBIDDEN_KEY =
  /present|attended|paid|payable|deduct|scheduledDays|attendanceRate/i;

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((item) => collectKeys(item, keys));
  } else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [key, inner] of Object.entries(value)) {
      keys.push(key);
      collectKeys(inner, keys);
    }
  }
  return keys;
}

/** A stored daily log as Prisma returns it, payroll columns included. */
function storedLog(
  overrides: Partial<ProfileDaySource> & Record<string, unknown> = {},
): ProfileDaySource & Record<string, unknown> {
  return {
    id: 'log-1',
    attendanceRecordId: 'record-1',
    date: new Date('2026-11-03T00:00:00.000Z'),
    dayStatus: 'PRESENT',
    isWeekend: false,
    isHoliday: false,
    holidayName: null,
    isHalfDay: false,
    wasPresent: true,
    clockInMachine: '08:01',
    clockOutMachine: '17:31',
    clockInLocal: '08:01',
    clockOutLocal: '17:31',
    correctedClockInLocal: null,
    correctedClockOutLocal: null,
    scheduledHours: '8.0',
    recordedHours: '8.50',
    isLate: false,
    lateMinutes: 0,
    flag: 'NONE',
    flagResolved: false,
    isLastExportDay: false,
    siteAssignmentName: null,
    coverageState: null,
    dayDeduction: '0.50',
    earlyDepartureWouldDeduct: '0.25',
    corrections: [],
    fieldMovementEntries: [],
    ...overrides,
  };
}

function count(dayStatus: string, extra: Partial<ProfileCountSource> = {}): ProfileCountSource {
  return { dayStatus, isLate: false, isWeekend: false, isHoliday: false, ...extra };
}

describe('attendance profile mapper', () => {
  it('counts ABSENT as 1 and HALF_ABSENT as 0.5 in absent days', () => {
    const result = countProfileMonth([
      count('ABSENT'),
      count('HALF_ABSENT'),
      count('PRESENT'),
      count('DAY_OFF'),
    ]);
    expect(result.absentDays).toBe(1.5);
  });

  it('counts leave and unpaid leave as leave days, late only on working days', () => {
    const result = countProfileMonth([
      count('LEAVE'),
      count('UNPAID_LEAVE'),
      count('PRESENT', { isLate: true }),
      count('WORKED_ON_DAY_OFF', { isLate: true, isWeekend: true }),
      count('HOLIDAY', { isLate: true, isHoliday: true }),
    ]);
    expect(result).toEqual({ leaveDays: 2, absentDays: 0, lateDays: 1 });
  });

  it('keeps ON_SITE for a site assignment day with no scans', () => {
    const day = toProfileAttendanceDay(
      storedLog({
        dayStatus: 'ON_SITE',
        clockInLocal: null,
        clockOutLocal: null,
        recordedHours: null,
        siteAssignmentName: 'Bole Tower',
      }),
      [],
    );
    expect(day.dayStatus).toBe('ON_SITE');
    expect(day.siteAssignmentName).toBe('Bole Tower');
    expect(day.clockInLocal).toBeNull();
    expect(day.recordedHours).toBeNull();
  });

  it('carries the leave type of the approved leave covering the day', () => {
    const day = toProfileAttendanceDay(storedLog({ dayStatus: 'LEAVE' }), [
      { dailyLogId: 'other-log', type: 'LEAVE', details: { leaveType: 'SICK' } },
      { dailyLogId: 'log-1', type: 'SITE_ASSIGNMENT', details: {} },
      { dailyLogId: 'log-1', type: 'LEAVE', details: { leaveType: 'ANNUAL' } },
    ]);
    expect(day.dayStatus).toBe('LEAVE');
    expect(day.leaveType).toBe('ANNUAL');
  });

  it('keeps the original and the corrected clock-out', () => {
    const day = toProfileAttendanceDay(
      storedLog({ clockOutLocal: '16:10', correctedClockOutLocal: '17:30' }),
      [],
    );
    expect(day.clockOutLocal).toBe('16:10');
    expect(day.correctedClockOutLocal).toBe('17:30');
  });

  it('drops payroll fields from a stored daily log', () => {
    const day = toProfileAttendanceDay(storedLog(), []);
    expect(collectKeys(day).filter((key) => FORBIDDEN_KEY.test(key))).toEqual([]);
    expect(day.recordedHours).toBe(8.5);
    expect(day.date).toBe('2026-11-03');
  });

  it('builds month rows without the stored record totals', () => {
    const months = toProfileAttendanceMonths([
      {
        month: 11,
        year: 2026,
        flaggedDays: 3,
        resolvedDays: 1,
        dailyLogs: [count('ABSENT'), count('HALF_ABSENT')],
      },
      { month: 10, year: 2026, flaggedDays: 0, resolvedDays: 0, dailyLogs: [] },
    ]);
    expect(months).toEqual([
      {
        month: 10,
        year: 2026,
        processed: false,
        leaveDays: 0,
        absentDays: 0,
        lateDays: 0,
        unresolvedFlagDays: 0,
      },
      {
        month: 11,
        year: 2026,
        processed: true,
        leaveDays: 0,
        absentDays: 1.5,
        lateDays: 0,
        unresolvedFlagDays: 2,
      },
    ]);
  });
});

describe('AttendanceService profile responses', () => {
  /** The stored record as Prisma returns it, payroll totals included. */
  const storedRecord = {
    id: 'record-1',
    companyId: COMPANY,
    employeeId: EMPLOYEE,
    month: 11,
    year: 2026,
    scheduledDays: '22.0',
    presentDays: '19.5',
    absentDays: '2.00',
    paidDays: '28.00',
    payableHours: '160.00',
    earlyDepartureDeductedDays: '0.50',
    lateDays: 1,
    flaggedDays: 1,
    resolvedDays: 0,
    employee: { id: EMPLOYEE, firstName: 'Abebe', lastName: 'Kebede' },
    dailyLogs: [
      storedLog({ id: 'log-absent', dayStatus: 'ABSENT', clockInLocal: null, clockOutLocal: null }),
      storedLog({ id: 'log-half', dayStatus: 'HALF_ABSENT', clockOutLocal: null }),
      storedLog({ id: 'log-leave', dayStatus: 'LEAVE' }),
    ],
  };

  function buildService(record: unknown): AttendanceService {
    const prisma = {
      attendanceRecord: {
        findUnique: jest.fn(async () => record),
        findMany: jest.fn(async () => (record ? [record] : [])),
      },
      approvalRequest: { findMany: jest.fn(async () => []) },
      policySetting: { findMany: jest.fn(async () => []) },
    };
    const service = new AttendanceService(
      prisma as never,
      {} as never,
      {} as never,
      { hasPermission: jest.fn(async () => false) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { register: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    Object.assign(service, {
      loadReviewCoverage: jest.fn(async () => [
        {
          dailyLogId: 'log-leave',
          type: 'LEAVE',
          details: { leaveType: 'ANNUAL' },
        },
      ]),
    });
    return service;
  }

  it('month response has resolved statuses and no payroll fields', async () => {
    const result = await buildService(storedRecord).getProfileAttendanceMonth(
      EMPLOYEE,
      11,
      2026,
      COMPANY,
    );
    expect(result.processed).toBe(true);
    expect(result.days.map((day) => day.dayStatus)).toEqual([
      'ABSENT',
      'HALF_ABSENT',
      'LEAVE',
    ]);
    expect(result.days[2]?.leaveType).toBe('ANNUAL');
    expect(collectKeys(result).filter((key) => FORBIDDEN_KEY.test(key))).toEqual([]);
  });

  it('month response is "not processed" when the month has no record', async () => {
    const result = await buildService(null).getProfileAttendanceMonth(
      EMPLOYEE,
      12,
      2026,
      COMPANY,
    );
    expect(result).toEqual({ month: 12, year: 2026, processed: false, days: [] });
  });

  it('year response has month counts and no payroll fields', async () => {
    const result = await buildService(storedRecord).getProfileAttendanceYear(
      EMPLOYEE,
      COMPANY,
      2026,
    );
    expect(result.months).toHaveLength(1);
    expect(result.months[0]).toMatchObject({ absentDays: 1.5, leaveDays: 1 });
    expect(collectKeys(result).filter((key) => FORBIDDEN_KEY.test(key))).toEqual([]);
  });
});
