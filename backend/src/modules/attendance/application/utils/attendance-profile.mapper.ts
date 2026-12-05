/**
 * Employee-profile view of stored attendance.
 *
 * The profile shows the resolved day status the review drawer shows, but never
 * payroll figures: payroll pays on a 30-day basis (days off and public holidays
 * are paid), so any attendance-day total (days attended, present days, paid
 * days, payable hours) or deduction would contradict the payslip. Everything
 * here is an explicit whitelist so a new column on the daily log or record can
 * not leak into the profile by accident.
 */

import { dateKey } from '../../../hr-shared/application/utils/day-coverage.util';
import type { AttendanceDailyLogCoverageNote } from './attendance-daily-log-coverage-note.util';
import type { FlagResolution } from './flag-resolution.util';

/** Statuses that count towards "Absent days" and their weight. */
const ABSENT_WEIGHT: Readonly<Record<string, number>> = {
  ABSENT: 1,
  HALF_ABSENT: 0.5,
};

const LEAVE_STATUSES: ReadonlySet<string> = new Set(['LEAVE', 'UNPAID_LEAVE']);

/** One day on the employee profile. No deduction or payable figures. */
export interface ProfileAttendanceDay {
  id: string;
  /** YYYY-MM-DD */
  date: string;
  dayStatus: string;
  isWeekend: boolean;
  isHoliday: boolean;
  holidayName: string | null;
  isHalfDay: boolean;
  clockInLocal: string | null;
  clockOutLocal: string | null;
  correctedClockInLocal: string | null;
  correctedClockOutLocal: string | null;
  recordedHours: number | null;
  isLate: boolean;
  lateMinutes: number;
  flag: string;
  flagResolved: boolean;
  isLastExportDay: boolean;
  siteAssignmentName: string | null;
  /** Leave type of the approved leave covering the day, e.g. ANNUAL. */
  leaveType: string | null;
  coverageState: string | null;
  coverageNote?: AttendanceDailyLogCoverageNote;
  /** Per-flag explanation notes (display only; from the daily-log loader). */
  flagResolutions?: FlagResolution[];
}

/** Day-by-day breakdown of one month on the profile. */
export interface ProfileAttendanceMonthDays {
  month: number;
  year: number;
  /** False until HR has imported and processed the month into daily logs. */
  processed: boolean;
  days: ProfileAttendanceDay[];
}

/** One row of the profile's monthly breakdown table. */
export interface ProfileAttendanceMonth {
  month: number;
  year: number;
  processed: boolean;
  leaveDays: number;
  /** ABSENT counts 1, HALF_ABSENT counts 0.5. */
  absentDays: number;
  lateDays: number;
  /** Flagged days still waiting for an explanation (drives the notice). */
  unresolvedFlagDays: number;
}

export interface ProfileAttendanceYear {
  employeeId: string;
  year: number;
  months: ProfileAttendanceMonth[];
}

/** Daily-log fields the month counts are taken from. */
export interface ProfileCountSource {
  dayStatus: string;
  isLate: boolean;
  isWeekend: boolean;
  isHoliday: boolean;
}

/** Daily-log fields a profile day is built from (as stored / loaded). */
export interface ProfileDaySource extends ProfileCountSource {
  id: string;
  date: Date;
  holidayName: string | null;
  isHalfDay: boolean;
  clockInLocal: string | null;
  clockOutLocal: string | null;
  correctedClockInLocal: string | null;
  correctedClockOutLocal: string | null;
  recordedHours: unknown;
  lateMinutes: number;
  flag: string;
  flagResolved: boolean;
  isLastExportDay: boolean;
  siteAssignmentName: string | null;
  coverageState: string | null;
  coverageNote?: AttendanceDailyLogCoverageNote;
  flagResolutions?: FlagResolution[];
}

/** Review coverage entry fields used to find the leave type of a day. */
export interface ProfileCoverageSource {
  dailyLogId: string;
  type: string;
  details: { leaveType?: string | null };
}

function toNumberOrNull(value: unknown): number | null {
  if (value == null) {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Leave, absent and late counts for one month, from the stored day statuses.
 * Late days follow the record's rule: late on a working day (not a day off
 * or holiday).
 */
export function countProfileMonth(
  logs: ReadonlyArray<ProfileCountSource>,
): Pick<ProfileAttendanceMonth, 'leaveDays' | 'absentDays' | 'lateDays'> {
  let leaveDays = 0;
  let absentDays = 0;
  let lateDays = 0;
  for (const log of logs) {
    if (LEAVE_STATUSES.has(log.dayStatus)) {
      leaveDays += 1;
    }
    absentDays += ABSENT_WEIGHT[log.dayStatus] ?? 0;
    if (log.isLate && !log.isWeekend && !log.isHoliday) {
      lateDays += 1;
    }
  }
  return { leaveDays, absentDays, lateDays };
}

/** Builds one profile day from a stored daily log and its review coverage. */
export function toProfileAttendanceDay(
  log: ProfileDaySource,
  coverage: ReadonlyArray<ProfileCoverageSource>,
): ProfileAttendanceDay {
  const leave = coverage.find(
    (item) => item.dailyLogId === log.id && item.type === 'LEAVE',
  );
  const day: ProfileAttendanceDay = {
    id: log.id,
    date: dateKey(log.date),
    dayStatus: log.dayStatus,
    isWeekend: log.isWeekend,
    isHoliday: log.isHoliday,
    holidayName: log.holidayName,
    isHalfDay: log.isHalfDay,
    clockInLocal: log.clockInLocal,
    clockOutLocal: log.clockOutLocal,
    correctedClockInLocal: log.correctedClockInLocal,
    correctedClockOutLocal: log.correctedClockOutLocal,
    recordedHours: toNumberOrNull(log.recordedHours),
    isLate: log.isLate,
    lateMinutes: log.lateMinutes,
    flag: log.flag,
    flagResolved: log.flagResolved,
    isLastExportDay: log.isLastExportDay,
    siteAssignmentName: log.siteAssignmentName,
    leaveType: leave?.details.leaveType ?? null,
    coverageState: log.coverageState,
  };
  if (log.coverageNote) {
    day.coverageNote = {
      requestNumber: log.coverageNote.requestNumber,
      approverRole: log.coverageNote.approverRole,
    };
  }
  if (log.flagResolutions && log.flagResolutions.length > 0) {
    day.flagResolutions = log.flagResolutions.map((item) => ({ ...item }));
  }
  return day;
}

/** Month of profile days; an empty log list means "not processed yet". */
export function toProfileAttendanceMonthDays(
  month: number,
  year: number,
  logs: ReadonlyArray<ProfileDaySource>,
  coverage: ReadonlyArray<ProfileCoverageSource>,
): ProfileAttendanceMonthDays {
  return {
    month,
    year,
    processed: logs.length > 0,
    days: logs.map((log) => toProfileAttendanceDay(log, coverage)),
  };
}

/** Month rows for the profile table from stored records and their daily logs. */
export function toProfileAttendanceMonths(
  records: ReadonlyArray<{
    month: number;
    year: number;
    flaggedDays: number;
    resolvedDays: number;
    dailyLogs: ReadonlyArray<ProfileCountSource>;
  }>,
): ProfileAttendanceMonth[] {
  return records
    .map((record) => ({
      month: record.month,
      year: record.year,
      processed: record.dailyLogs.length > 0,
      ...countProfileMonth(record.dailyLogs),
      unresolvedFlagDays: Math.max(0, record.flaggedDays - record.resolvedDays),
    }))
    .sort((a, b) => a.month - b.month);
}
