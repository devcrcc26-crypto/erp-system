'use client';

/**
 * How one attendance day is shown: status badge, flags and clock times.
 * Shared by the HR review drawer (AttendanceDailyLogsDrawer) and the employee
 * profile's Attendance tab so both read the stored `dayStatus` the same way
 * and use the same words. Nothing here recalculates a status.
 */

import './attendance-day.css';

import { Tooltip } from 'antd';
import { LogIn, LogOut, Pencil, TimerOff } from 'lucide-react';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import type {
  AttendanceDailyLog,
  AttendanceDayFlag,
} from '@/lib/api/attendance.types';

export const DRAWER_PREFIX = 'pages.hr.attendance.dailyDrawer';

export type DayStatus = NonNullable<AttendanceDailyLog['dayStatus']>;
export type DayFlag = Exclude<AttendanceDayFlag, 'NONE'>;

/** Badge colour and label key (under `pages.hr.attendance.review.dayStatus`). */
export const STATUS_CONFIG: Record<DayStatus, { color: string; labelKey: string }> = {
  PRESENT: { color: 'success', labelKey: 'PRESENT' },
  ABSENT: { color: 'error', labelKey: 'ABSENT' },
  HALF_ABSENT: { color: 'warning', labelKey: 'HALF_ABSENT' },
  SUNDAY: { color: 'default', labelKey: 'DAY_OFF' },
  DAY_OFF: { color: 'default', labelKey: 'DAY_OFF' },
  WORKED_ON_DAY_OFF: { color: 'cyan', labelKey: 'WORKED_ON_DAY_OFF' },
  HOLIDAY: { color: 'processing', labelKey: 'HOLIDAY' },
  WORK_FROM_HOME: { color: 'cyan', labelKey: 'WORK_FROM_HOME' },
  ON_SITE: { color: 'geekblue', labelKey: 'ON_SITE' },
  LEAVE: { color: 'purple', labelKey: 'LEAVE' },
  UNPAID_LEAVE: { color: 'error', labelKey: 'UNPAID_LEAVE' },
  FIELD_MOVEMENT_PENDING: {
    color: 'orange',
    labelKey: 'FIELD_MOVEMENT_PENDING',
  },
  ENROLMENT_GRACE: { color: 'blue', labelKey: 'ENROLMENT_GRACE' },
  NOT_EMPLOYED: { color: 'default', labelKey: 'NOT_EMPLOYED' },
  INACTIVE: { color: 'orange', labelKey: 'INACTIVE' },
};

/** Days where nobody is expected at the clock, so missing punches are not flagged. */
const NO_PUNCH_EXPECTED = new Set<DayStatus>([
  'NOT_EMPLOYED',
  'INACTIVE',
  'SUNDAY',
  'DAY_OFF',
  'WORKED_ON_DAY_OFF',
  'HOLIDAY',
  'LEAVE',
  'UNPAID_LEAVE',
  'WORK_FROM_HOME',
  'ON_SITE',
  'ENROLMENT_GRACE',
]);

/** Statuses rendered muted: nobody is expected to work. */
export const MUTED_STATUSES = new Set<DayStatus>([
  'SUNDAY',
  'DAY_OFF',
  'HOLIDAY',
  'NOT_EMPLOYED',
  'INACTIVE',
]);

export const FLAG_CONFIG: Record<
  DayFlag,
  { labelKey: string; className: string; icon: React.ReactNode }
> = {
  MISSING_CLOCK_IN: {
    labelKey: `${DRAWER_PREFIX}.flagMissingClockIn`,
    className: 'bg-red-50 text-red-700 ring-red-200',
    icon: <LogIn size={12} strokeWidth={2.25} />,
  },
  MISSING_CLOCK_OUT: {
    labelKey: `${DRAWER_PREFIX}.flagMissingClockOut`,
    className: 'bg-amber-50 text-amber-800 ring-amber-200',
    icon: <LogOut size={12} strokeWidth={2.25} />,
  },
  EARLY_LEAVE: {
    labelKey: `${DRAWER_PREFIX}.flagEarlyLeave`,
    className: 'bg-orange-50 text-orange-800 ring-orange-200',
    icon: <TimerOff size={12} strokeWidth={2.25} />,
  },
  ON_LEAVE_BUT_SCANNED: {
    labelKey: `${DRAWER_PREFIX}.flagOnLeaveButScanned`,
    className: 'bg-violet-50 text-violet-800 ring-violet-200',
    icon: <LogIn size={12} strokeWidth={2.25} />,
  },
  SCAN_AFTER_SEPARATION: {
    labelKey: `${DRAWER_PREFIX}.flagScanAfterSeparation`,
    className: 'bg-slate-100 text-slate-700 ring-slate-300',
    icon: <LogIn size={12} strokeWidth={2.25} />,
  },
};

export const FLAG_KEYS = Object.keys(FLAG_CONFIG) as DayFlag[];

/** Daily-log fields the status and flag rules read. */
export type DayDisplaySource = Pick<
  AttendanceDailyLog,
  | 'dayStatus'
  | 'flag'
  | 'flagResolved'
  | 'isWeekend'
  | 'isHoliday'
  | 'clockInLocal'
  | 'clockOutLocal'
  | 'correctedClockInLocal'
  | 'correctedClockOutLocal'
  | 'isLastExportDay'
  | 'fieldMovementEntries'
>;

const ACTIVE_EXPLANATION_STATUSES = new Set([
  'SUBMITTED',
  'IN_REVIEW',
  'PENDING',
  'APPROVED',
]);

export function resolveDayStatus(log: Pick<AttendanceDailyLog, 'dayStatus'>): DayStatus {
  return log.dayStatus ?? 'PRESENT';
}

/** Weekend, holiday and day-off rows are shown muted. */
export function isMutedDay(
  log: Pick<AttendanceDailyLog, 'dayStatus' | 'isWeekend' | 'isHoliday'>,
): boolean {
  return (
    log.isHoliday || log.isWeekend || MUTED_STATUSES.has(resolveDayStatus(log))
  );
}

/** True when a non-draft field-movement explanation exists for the day. */
export function hasSubmittedDayExplanation(
  log: Pick<AttendanceDailyLog, 'fieldMovementEntries'>,
): boolean {
  const entries = log.fieldMovementEntries;
  if (!entries || entries.length === 0) {
    return false;
  }
  return entries.some((entry) => {
    const status = entry.status ?? entry.log?.status;
    return typeof status === 'string' && ACTIVE_EXPLANATION_STATUSES.has(status);
  });
}

export interface ResolveDayFlagsOptions {
  /**
   * True when review coverage (site / WFH / leave / field movement) covers
   * this day — even if dayStatus has not been recalculated yet.
   */
  coveredByAttendanceRecord?: boolean;
}

/**
 * Flags shown for a day: the stored review flag (which carries the resolved
 * state) plus any missing clock-in / clock-out on a day the employee was
 * expected at the clock, judged from the effective (corrected) times. The
 * stored flag holds one value, so a day missing both punches shows both here.
 *
 * Missing clock-in / out are never shown when the day is covered by site /
 * WFH / leave / FM, or when any explanation has been submitted for the day.
 */
export function resolveDayFlags(
  log: DayDisplaySource,
  options?: ResolveDayFlagsOptions,
): Array<{ flag: DayFlag; resolved: boolean }> {
  const stored = log.flag === 'NONE' ? null : log.flag;
  const status = resolveDayStatus(log);
  const coveredNoPunch =
    NO_PUNCH_EXPECTED.has(status) ||
    Boolean(options?.coveredByAttendanceRecord);
  const explanationSubmitted = hasSubmittedDayExplanation(log);
  const expected =
    !log.isWeekend &&
    !log.isHoliday &&
    !coveredNoPunch &&
    !explanationSubmitted;
  const clockIn = log.correctedClockInLocal ?? log.clockInLocal;
  const clockOut = log.correctedClockOutLocal ?? log.clockOutLocal;
  const flags: Array<{ flag: DayFlag; resolved: boolean }> = [];
  const push = (flag: DayFlag): void => {
    flags.push({ flag, resolved: stored === flag && log.flagResolved });
  };

  if (!coveredNoPunch && !explanationSubmitted) {
    if (stored === 'MISSING_CLOCK_IN' || (expected && !clockIn)) {
      push('MISSING_CLOCK_IN');
    }
    if (
      stored === 'MISSING_CLOCK_OUT' ||
      (expected && !clockOut && !log.isLastExportDay)
    ) {
      push('MISSING_CLOCK_OUT');
    }
  }
  if (stored === 'EARLY_LEAVE') {
    push('EARLY_LEAVE');
  }
  if (stored === 'ON_LEAVE_BUT_SCANNED') {
    push('ON_LEAVE_BUT_SCANNED');
  }
  if (stored === 'SCAN_AFTER_SEPARATION') {
    push('SCAN_AFTER_SEPARATION');
  }
  return flags;
}

/**
 * Effective clock time. A corrected time carries a small pencil marker whose
 * tooltip shows the original scan.
 */
export function ClockCell({
  original,
  corrected,
}: {
  original: string | null | undefined;
  corrected: string | null | undefined;
}): React.ReactNode {
  const { t } = useEpcTranslation();
  const value = corrected || original;
  if (!value) {
    return <span className="erp-att-dash">-</span>;
  }
  return (
    <span className="erp-att-clock">
      <span className={corrected ? 'erp-att-clock-value--corrected' : undefined}>
        {value}
      </span>
      {corrected ? (
        <Tooltip
          title={
            original
              ? t(`${DRAWER_PREFIX}.correctedFrom`, { time: original })
              : t(`${DRAWER_PREFIX}.correctedMarker`)
          }
        >
          <span
            tabIndex={0}
            role="img"
            aria-label={t(`${DRAWER_PREFIX}.correctedMarker`)}
            className="erp-att-corrected"
          >
            <Pencil size={10} strokeWidth={2.5} aria-hidden />
          </span>
        </Tooltip>
      ) : null}
    </span>
  );
}
