'use client';

import { Skeleton, Tag } from 'antd';
import { AlertTriangle, CalendarClock } from 'lucide-react';
import FirstTierCoverageBadge from '@/components/modules/hr/attendance/FirstTierCoverageBadge';
import {
  ClockCell,
  FLAG_CONFIG,
  STATUS_CONFIG,
  isMutedDay,
  resolveDayFlags,
  resolveDayStatus,
} from '@/components/modules/hr/attendance/attendance-day-display';
import {
  ProfileEmptyState,
  ProfileNotice,
} from '@/components/modules/profile/profile-display';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import type { ProfileAttendanceDay } from '@/lib/api/attendance.types';
import { useProfileAttendanceMonth } from '@/lib/query/attendance';
import { formatLeaveType } from '@/lib/utils/leave-display';

const P = 'pages.hr.attendance.profile';
const DAILY = 'pages.hr.attendance.daily';
const DAY_STATUS = 'pages.hr.attendance.review.dayStatus';

const PROFILE_LEAVE_TYPES = new Set([
  'ANNUAL',
  'SICK',
  'UNPAID',
  'MATERNITY',
  'PATERNITY',
  'EMERGENCY',
  'COMPASSIONATE',
  'STUDY',
  'EXAM',
]);

type TFn = (key: string, vars?: Record<string, string | number>) => string;

function intlLocale(locale: string): string {
  return locale === 'zh' ? 'zh-CN' : 'en-GB';
}

/** `YYYY-MM-DD` is a calendar date: format it in UTC so it never shifts. */
function formatDay(
  date: string,
  locale: string,
  options: Intl.DateTimeFormatOptions,
): string {
  const parsed = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    return date;
  }
  return new Intl.DateTimeFormat(intlLocale(locale), {
    ...options,
    timeZone: 'UTC',
  }).format(parsed);
}

function formatHours(value: number | null): string {
  if (value == null || !Number.isFinite(value)) {
    return '-';
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function leaveTypeLabel(leaveType: string, t: TFn): string {
  return PROFILE_LEAVE_TYPES.has(leaveType)
    ? t(`${P}.leaveTypes.${leaveType}`)
    : formatLeaveType(leaveType, t);
}

/** Grey detail under the badge: holiday name, leave type or site. */
function dayDetail(day: ProfileAttendanceDay, t: TFn): string | null {
  const status = resolveDayStatus(day);
  if ((status === 'HOLIDAY' || day.isHoliday) && day.holidayName) {
    return day.holidayName;
  }
  if ((status === 'LEAVE' || status === 'HALF_ABSENT') && day.leaveType) {
    return leaveTypeLabel(day.leaveType, t);
  }
  if (status === 'ON_SITE' && day.siteAssignmentName) {
    return day.siteAssignmentName;
  }
  return null;
}

/** "Working day" / "Half day" under the date; nothing on days off. */
function scheduleLabel(day: ProfileAttendanceDay, t: TFn): string | null {
  if (isMutedDay(day)) {
    return null;
  }
  return day.isHalfDay ? t(`${P}.halfDay`) : t(`${P}.workingDay`);
}

function DayRow({ day }: { day: ProfileAttendanceDay }): React.ReactNode {
  const { t, locale } = useEpcTranslation();
  const status = resolveDayStatus(day);
  const config = STATUS_CONFIG[status];
  const muted = isMutedDay(day);
  const detail = dayDetail(day, t);
  const schedule = scheduleLabel(day, t);
  // Resolved flags were explained and accepted: no issue left to show.
  const issues = resolveDayFlags(day).filter((item) => !item.resolved);

  return (
    <li
      className={`erp-profile-att-day${muted ? ' erp-profile-att-day--muted' : ''}`}
      data-status={status}
    >
      <div className="erp-profile-att-cell erp-profile-att-date">
        <span className="erp-profile-att-daynum">
          {formatDay(day.date, locale, { day: 'numeric', month: 'short' })}
        </span>
        {schedule ? (
          <span className="erp-profile-att-schedule">{schedule}</span>
        ) : null}
      </div>

      <div className="erp-profile-att-cell erp-profile-att-weekday">
        {formatDay(day.date, locale, { weekday: 'short' })}
      </div>

      <div className="erp-profile-att-cell erp-profile-att-status">
        <Tag
          color={config.color}
          className="erp-profile-att-badge !m-0 !rounded-full !px-2"
        >
          {t(`${DAY_STATUS}.${config.labelKey}`)}
        </Tag>
        {detail ? <span className="erp-profile-att-note">{detail}</span> : null}
        <FirstTierCoverageBadge log={day} />
        {issues.map(({ flag }) => (
          <span key={flag} className="erp-profile-att-issue">
            <AlertTriangle size={12} strokeWidth={2.25} aria-hidden />
            {t(FLAG_CONFIG[flag].labelKey)}
          </span>
        ))}
      </div>

      <div className="erp-profile-att-cell erp-profile-att-in">
        <span className="erp-profile-att-mlabel">{t(`${DAILY}.clockIn`)}</span>
        <ClockCell
          original={day.clockInLocal}
          corrected={day.correctedClockInLocal}
        />
      </div>

      <div className="erp-profile-att-cell erp-profile-att-out">
        <span className="erp-profile-att-mlabel">{t(`${DAILY}.clockOut`)}</span>
        <ClockCell
          original={day.clockOutLocal}
          corrected={day.correctedClockOutLocal}
        />
      </div>

      <div className="erp-profile-att-cell erp-profile-att-hours">
        <span className="erp-profile-att-mlabel">{t(`${DAILY}.hours`)}</span>
        <span className="erp-profile-att-num">{formatHours(day.recordedHours)}</span>
      </div>

      <div className="erp-profile-att-cell erp-profile-att-late">
        <span className="erp-profile-att-mlabel">{t(`${DAILY}.late`)}</span>
        <span className="erp-profile-att-num">
          {day.isLate && day.lateMinutes > 0
            ? t(`${P}.lateMinutes`, { minutes: day.lateMinutes })
            : '-'}
        </span>
      </div>
    </li>
  );
}

/**
 * Day rows for one month: the stored, resolved status of each day, read the
 * same way as the HR review drawer. No deductions or payable figures.
 */
export function ProfileAttendanceDayList({
  days,
}: {
  days: ProfileAttendanceDay[];
}): React.ReactNode {
  const { t } = useEpcTranslation();
  return (
    <div className="erp-profile-att-days">
      <div className="erp-profile-att-day erp-profile-att-day--head" aria-hidden>
        <div className="erp-profile-att-cell erp-profile-att-date">
          {t(`${DAILY}.date`)}
        </div>
        <div className="erp-profile-att-cell erp-profile-att-weekday">
          {t(`${DAILY}.day`)}
        </div>
        <div className="erp-profile-att-cell erp-profile-att-status">
          {t(`${DAILY}.status`)}
        </div>
        <div className="erp-profile-att-cell erp-profile-att-in">
          {t(`${DAILY}.clockIn`)}
        </div>
        <div className="erp-profile-att-cell erp-profile-att-out">
          {t(`${DAILY}.clockOut`)}
        </div>
        <div className="erp-profile-att-cell erp-profile-att-hours">
          {t(`${DAILY}.hours`)}
        </div>
        <div className="erp-profile-att-cell erp-profile-att-late">
          {t(`${DAILY}.late`)}
        </div>
      </div>
      <ul className="erp-profile-att-list">
        {days.map((day) => (
          <DayRow key={day.id} day={day} />
        ))}
      </ul>
    </div>
  );
}

/** Loads and shows the day rows of one month (rendered when a month is expanded). */
export default function ProfileAttendanceMonthDays({
  employeeId,
  month,
  year,
}: {
  employeeId: string;
  month: number;
  year: number;
}): React.ReactNode {
  const { t } = useEpcTranslation();
  const query = useProfileAttendanceMonth(employeeId, month, year);

  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-2 p-4" aria-busy>
        <Skeleton.Input active block style={{ height: 32 }} />
        <Skeleton.Input active block style={{ height: 32 }} />
        <Skeleton.Input active block style={{ height: 32 }} />
      </div>
    );
  }

  if (query.isError) {
    return (
      <div className="p-4">
        <ProfileNotice tone="error" title={t(`${P}.monthLoadError`)} />
      </div>
    );
  }

  const data = query.data;
  if (!data || !data.processed) {
    return (
      <div className="p-4">
        <ProfileEmptyState
          icon={<CalendarClock size={22} strokeWidth={1.6} />}
          message={t(`${P}.notProcessed`)}
          description={t(`${P}.notProcessedHint`)}
        />
      </div>
    );
  }

  return <ProfileAttendanceDayList days={data.days} />;
}
