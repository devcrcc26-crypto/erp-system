import type { Prisma, PrismaClient } from '@prisma/client';
import {
  holidayAppliesToNationality,
  holidayFallsOnDate,
} from '../../../work-schedule/application/services/work-schedule.dates';
import {
  resolveDayKindForDate,
  type DayKind,
  type ScheduleDayFlags,
} from '../../../work-schedule/application/utils/get-day-kind.util';
import { dateToYyyyMmDd } from '../services/attendance-leave.util';
import { siteNameForDate as resolveSiteNameForDate } from '../../../site-assignment/application/utils/site-assignment.util';
import {
  type CoverageMeta,
  type CoverageSource,
  type DayDeductionContext,
  type DayDeductionDayInput,
  type FieldMovementCoverage,
  type LeaveDayPortion,
} from './day-deduction.util';
import {
  DateCoverageLedger,
  OPEN_COVERAGE_REQUEST_STATUSES,
  OPEN_COVERAGE_SOURCE_STATUSES,
  clampedDateKeys,
  isFirstTierCoverageActive,
} from './first-tier-coverage.util';
import { workFromHomeFormDates } from '../../../work-schedule/application/services/work-from-home-range.util';
import {
  fieldMovementCoverageFromEntryStatus,
  mergeFieldMovementCoverage,
} from './field-movement-entry-status.util';
import type { ScanOnlyRule } from './scan-only.util';
import type { PolicyValues } from '../../../../shared/policy/policy-definitions';

type Db = PrismaClient | Prisma.TransactionClient;

export interface EmployeeDeductionProfile {
  id: string;
  departmentId: string | null;
  nationality: string | null;
  attendanceMode?: string | null;
}

export interface LoadedDeductionData {
  holidays: Array<{
    name: string;
    date: Date;
    isRecurring: boolean;
    appliesToNationality: string;
  }>;
  wfhDays: Array<{
    /** Applied WorkFromHomeDay row id (coverage provenance). */
    id?: string;
    date: Date;
    scope: string;
    departmentIds: string[];
    employeeIds: string[];
  }>;
  /** Approved paid leave per calendar day (excludes UNPAID). */
  approvedLeavePortions: Map<string, LeaveDayPortion>;
  /** Approved UNPAID leave per calendar day. */
  unpaidLeavePortions: Map<string, LeaveDayPortion>;
  fieldMovementByDate: Map<string, FieldMovementCoverage>;
  /** FIELD_VISIT / EARLY_LEAVE only - used for early-departure waiver. */
  earlyDepartureWaiverByDate: Map<string, FieldMovementCoverage>;
  siteAssignments: Array<{
    startDate: Date;
    endDate: Date;
    siteName: string;
    /** Set for loader-built rows; absent rows are treated as fully approved. */
    coverage?: CoverageMeta;
  }>;
  /**
   * Open WFH approval requests whose first tier approved: date (YYYY-MM-DD)
   * → approval request id. Fully applied days stay in {@link wfhDays}.
   */
  firstTierWfhDates?: ReadonlyMap<string, string>;
  /**
   * Coverage provenance per source and date (leave, unpaid leave and field
   * movement). WFH and site provenance is derived from the rows above.
   */
  coverageMeta?: Partial<
    Record<'LEAVE' | 'UNPAID_LEAVE' | 'FIELD_MOVEMENT', ReadonlyMap<string, CoverageMeta>>
  >;
}

type CoverageLeaveRow = {
  id: string;
  approvalRequestId: string | null;
  leaveType: string;
  periods: Array<{
    startDate: Date;
    endDate: Date;
    dayPortion: string | null;
  }>;
};

/**
 * Merges leave periods into portion maps and records coverage provenance.
 * `fullOnly` tracks portions provided by fully approved leave so a merged
 * half-day pair that needs an open request is reported as FIRST_TIER_APPROVED.
 */
function accumulateLeaveCoverage(
  rows: ReadonlyArray<CoverageLeaveRow>,
  firstTier: boolean,
  monthStart: Date,
  monthEnd: Date,
  state: {
    paid: Map<string, LeaveDayPortion>;
    unpaid: Map<string, LeaveDayPortion>;
    paidFullOnly: Map<string, LeaveDayPortion>;
    unpaidFullOnly: Map<string, LeaveDayPortion>;
    paidLedger: DateCoverageLedger;
    unpaidLedger: DateCoverageLedger;
  },
): void {
  for (const leave of rows) {
    const unpaid = leave.leaveType === 'UNPAID';
    const target = unpaid ? state.unpaid : state.paid;
    const fullOnly = unpaid ? state.unpaidFullOnly : state.paidFullOnly;
    const ledger = unpaid ? state.unpaidLedger : state.paidLedger;
    const requestId = leave.approvalRequestId ?? leave.id;
    for (const period of leave.periods) {
      const portion = (period.dayPortion ?? 'FULL') as LeaveDayPortion;
      for (const key of clampedDateKeys(
        period.startDate,
        period.endDate,
        monthStart,
        monthEnd,
        dateToYyyyMmDd,
      )) {
        mergeLeavePortionOnDate(target, key, portion);
        if (firstTier) {
          ledger.markFirstTier(key, requestId);
        } else {
          mergeLeavePortionOnDate(fullOnly, key, portion);
          ledger.markFullyApproved(key, requestId);
        }
      }
    }
  }
}

function leaveMetaMap(
  merged: ReadonlyMap<string, LeaveDayPortion>,
  fullOnly: ReadonlyMap<string, LeaveDayPortion>,
  ledger: DateCoverageLedger,
): Map<string, CoverageMeta> {
  const result = new Map<string, CoverageMeta>();
  for (const [key, portion] of merged.entries()) {
    // Fully approved wins only when it alone yields the merged portion.
    const meta = ledger.get(key, fullOnly.get(key) === portion);
    if (meta) {
      result.set(key, meta);
    }
  }
  return result;
}

/**
 * Loads holidays, WFH, leave, and field movement coverage for a payroll month.
 */
export async function loadDeductionDataForMonth(
  db: Db,
  companyId: string,
  employee: EmployeeDeductionProfile,
  month: number,
  year: number,
  dailyLogIdsByDate: Map<string, string>,
): Promise<LoadedDeductionData> {
  const monthStart = new Date(Date.UTC(year, month - 1, 1));
  const monthEnd = new Date(Date.UTC(year, month, 0));

  const holidays = await db.publicHoliday.findMany({
    where: {
      companyId,
      isActive: true,
      deletedAt: null,
    },
    select: {
      name: true,
      date: true,
      isRecurring: true,
      appliesToNationality: true,
    },
  });

  const wfhDays = await db.workFromHomeDay.findMany({
    where: {
      companyId,
      deletedAt: null,
      date: { gte: monthStart, lte: monthEnd },
    },
    select: {
      id: true,
      date: true,
      scope: true,
      departmentIds: true,
      employeeIds: true,
    },
  });

  const tierSelect = {
    select: { tierOrder: true, decision: true, conditions: true },
  } as const;
  const requestCoverageSelect = {
    select: { status: true, tiers: tierSelect },
  } as const;
  const leavePeriodSelect = {
    select: { startDate: true, endDate: true, dayPortion: true },
  } as const;
  const leavePeriodsOverlap = {
    some: {
      startDate: { lte: monthEnd },
      endDate: { gte: monthStart },
    },
  } as const;

  const leaveRows = await db.leaveRequest.findMany({
    where: {
      companyId,
      employeeId: employee.id,
      status: 'APPROVED',
      deletedAt: null,
      periods: leavePeriodsOverlap,
    },
    select: {
      id: true,
      approvalRequestId: true,
      leaveType: true,
      periods: leavePeriodSelect,
    },
  });

  // Open leave with an approved first tier covers the days like approved leave.
  const openLeaveRows = await db.leaveRequest.findMany({
    where: {
      companyId,
      employeeId: employee.id,
      status: { in: [...OPEN_COVERAGE_SOURCE_STATUSES] },
      approvalRequestId: { not: null },
      deletedAt: null,
      periods: leavePeriodsOverlap,
    },
    select: {
      id: true,
      approvalRequestId: true,
      leaveType: true,
      periods: leavePeriodSelect,
      approvalRequest: requestCoverageSelect,
    },
  });
  const firstTierLeaveRows = openLeaveRows.filter((row) =>
    isFirstTierCoverageActive(row.approvalRequest),
  );

  const approvedLeavePortions = new Map<string, LeaveDayPortion>();
  const unpaidLeavePortions = new Map<string, LeaveDayPortion>();
  const leaveState = {
    paid: approvedLeavePortions,
    unpaid: unpaidLeavePortions,
    paidFullOnly: new Map<string, LeaveDayPortion>(),
    unpaidFullOnly: new Map<string, LeaveDayPortion>(),
    paidLedger: new DateCoverageLedger(),
    unpaidLedger: new DateCoverageLedger(),
  };
  accumulateLeaveCoverage(leaveRows, false, monthStart, monthEnd, leaveState);
  accumulateLeaveCoverage(
    firstTierLeaveRows,
    true,
    monthStart,
    monthEnd,
    leaveState,
  );

  const dailyLogIds = [...dailyLogIdsByDate.values()];
  const fieldMovementByDate = new Map<string, FieldMovementCoverage>();
  const earlyDepartureWaiverByDate = new Map<string, FieldMovementCoverage>();
  const fieldMovementLedger = new DateCoverageLedger();
  if (dailyLogIds.length > 0) {
    const entries = await db.fieldMovementEntry.findMany({
      where: { dailyLogId: { in: dailyLogIds } },
      select: {
        dailyLogId: true,
        reason: true,
        status: true,
        log: {
          select: {
            id: true,
            status: true,
            approvalRequestId: true,
            approvalRequest: requestCoverageSelect,
          },
        },
      },
    });
    for (const [dateKey, logId] of dailyLogIdsByDate.entries()) {
      const related = entries.filter((e) => e.dailyLogId === logId);
      let coverage: FieldMovementCoverage = 'NONE';
      let waiver: FieldMovementCoverage = 'NONE';
      for (const entry of related) {
        const entryStatus = entry.status ?? entry.log.status;
        let next = fieldMovementCoverageFromEntryStatus(entryStatus);
        const requestId = entry.log.approvalRequestId ?? entry.log.id;
        if (next === 'APPROVED') {
          fieldMovementLedger.markFullyApproved(dateKey, requestId);
        } else if (
          next === 'PENDING' &&
          (entryStatus === 'SUBMITTED' || entryStatus === 'IN_REVIEW') &&
          isFirstTierCoverageActive(entry.log.approvalRequest)
        ) {
          // First tier approved while the request stays open: treat like
          // approved for deduction; only the coverage state differs.
          next = 'APPROVED';
          fieldMovementLedger.markFirstTier(dateKey, requestId);
        }
        coverage = mergeFieldMovementCoverage(coverage, next);
        const isEarlyWaiver =
          entry.reason === 'FIELD_VISIT' || entry.reason === 'EARLY_LEAVE';
        if (isEarlyWaiver) {
          waiver = mergeFieldMovementCoverage(waiver, next);
        }
      }
      fieldMovementByDate.set(dateKey, coverage);
      earlyDepartureWaiverByDate.set(dateKey, waiver);
    }
  }

  const siteSelect = {
    id: true,
    approvalRequestId: true,
    startDate: true,
    endDate: true,
    siteName: true,
  } as const;
  const siteRows = await db.siteAssignment.findMany({
    where: {
      companyId,
      employeeId: employee.id,
      status: 'APPROVED',
      deletedAt: null,
      startDate: { lte: monthEnd },
      endDate: { gte: monthStart },
    },
    select: siteSelect,
  });
  const openSiteRows = await db.siteAssignment.findMany({
    where: {
      companyId,
      employeeId: employee.id,
      status: { in: [...OPEN_COVERAGE_SOURCE_STATUSES] },
      approvalRequestId: { not: null },
      deletedAt: null,
      startDate: { lte: monthEnd },
      endDate: { gte: monthStart },
    },
    select: { ...siteSelect, approvalRequest: requestCoverageSelect },
  });
  const firstTierSiteRows = openSiteRows.filter((row) =>
    isFirstTierCoverageActive(row.approvalRequest),
  );

  // Open WFH requests (formData.employeeId) with an approved first tier.
  const openWfhRequests = await db.approvalRequest.findMany({
    where: {
      companyId,
      deletedAt: null,
      status: { in: [...OPEN_COVERAGE_REQUEST_STATUSES] },
      category: { code: 'WORK_FROM_HOME' },
      formData: { path: ['employeeId'], equals: employee.id },
    },
    select: { id: true, status: true, formData: true, tiers: tierSelect },
  });
  const firstTierWfhDates = new Map<string, string>();
  const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
  for (const request of openWfhRequests) {
    if (!isFirstTierCoverageActive(request)) {
      continue;
    }
    for (const key of workFromHomeFormDates(request.formData)) {
      if (key.startsWith(monthPrefix) && !firstTierWfhDates.has(key)) {
        firstTierWfhDates.set(key, request.id);
      }
    }
  }

  return {
    holidays,
    wfhDays,
    approvedLeavePortions,
    unpaidLeavePortions,
    fieldMovementByDate,
    earlyDepartureWaiverByDate,
    // Fully approved rows first so they win overlapping first-tier rows.
    siteAssignments: [
      ...siteRows.map((row) => ({
        startDate: row.startDate,
        endDate: row.endDate,
        siteName: row.siteName,
        coverage: {
          state: 'FULLY_APPROVED' as const,
          requestId: row.approvalRequestId ?? row.id,
        },
      })),
      ...firstTierSiteRows.map((row) => ({
        startDate: row.startDate,
        endDate: row.endDate,
        siteName: row.siteName,
        coverage: {
          state: 'FIRST_TIER_APPROVED' as const,
          requestId: row.approvalRequestId ?? row.id,
        },
      })),
    ],
    firstTierWfhDates,
    coverageMeta: {
      LEAVE: leaveMetaMap(
        approvedLeavePortions,
        leaveState.paidFullOnly,
        leaveState.paidLedger,
      ),
      UNPAID_LEAVE: leaveMetaMap(
        unpaidLeavePortions,
        leaveState.unpaidFullOnly,
        leaveState.unpaidLedger,
      ),
      FIELD_MOVEMENT: ledgerToMap(fieldMovementLedger),
    },
  };
}

function ledgerToMap(ledger: DateCoverageLedger): Map<string, CoverageMeta> {
  const result = new Map<string, CoverageMeta>();
  for (const key of ledger.keys()) {
    const meta = ledger.get(key);
    if (meta) {
      result.set(key, meta);
    }
  }
  return result;
}

function mergeLeavePortionOnDate(
  map: Map<string, LeaveDayPortion>,
  dateKey: string,
  next: LeaveDayPortion,
): void {
  const existing = map.get(dateKey);
  if (existing === undefined) {
    map.set(dateKey, next);
    return;
  }
  if (existing === 'FULL' || next === 'FULL') {
    map.set(dateKey, 'FULL');
    return;
  }
  if (existing !== next) {
    map.set(dateKey, 'FULL');
    return;
  }
  map.set(dateKey, existing);
}

function wfhAppliesToEmployee(
  row: LoadedDeductionData['wfhDays'][number],
  employee: EmployeeDeductionProfile,
  dateKey: string,
): boolean {
  if (dateToYyyyMmDd(row.date) !== dateKey) {
    return false;
  }
  if (row.employeeIds.includes(employee.id)) {
    return true;
  }
  if (row.scope === 'ALL') {
    return true;
  }
  if (row.scope === 'EMPLOYEES') {
    return false;
  }
  if (row.scope === 'DEPARTMENTS') {
    return (
      employee.departmentId != null &&
      row.departmentIds.includes(employee.departmentId)
    );
  }
  return false;
}

/**
 * Holiday that applies to this employee on the given calendar day, if any.
 */
export function matchedPublicHolidayForEmployee(
  employee: EmployeeDeductionProfile,
  data: LoadedDeductionData,
  date: Date,
): { name: string; date: Date; isRecurring: boolean; appliesToNationality: string } | null {
  return (
    data.holidays.find(
      (holiday) =>
        holidayFallsOnDate(holiday.date, holiday.isRecurring, date) &&
        holidayAppliesToNationality(
          holiday.appliesToNationality as 'ALL' | 'ETHIOPIAN' | 'CHINESE',
          employee.nationality as 'ETHIOPIAN' | 'CHINESE' | null,
        ),
    ) ?? null
  );
}

const FULLY_APPROVED_WITHOUT_REQUEST: CoverageMeta = {
  state: 'FULLY_APPROVED',
  requestId: null,
};

/**
 * Coverage provenance for a date. Fully applied rows (WFH days, approved
 * leave / site / field movement) are FULLY_APPROVED; open requests whose
 * first tier approved are FIRST_TIER_APPROVED. Without `source`, the first
 * source that covers the date wins, strongest state first.
 */
function coverageMetaFor(
  employee: EmployeeDeductionProfile,
  data: LoadedDeductionData,
  date: Date,
  source?: CoverageSource,
): CoverageMeta | null {
  if (source === undefined) {
    const sources: CoverageSource[] = [
      'UNPAID_LEAVE',
      'LEAVE',
      'WORK_FROM_HOME',
      'SITE_ASSIGNMENT',
      'FIELD_MOVEMENT',
    ];
    let firstTier: CoverageMeta | null = null;
    for (const candidate of sources) {
      const meta = coverageMetaFor(employee, data, date, candidate);
      if (meta?.state === 'FULLY_APPROVED') {
        return meta;
      }
      firstTier = firstTier ?? meta;
    }
    return firstTier;
  }

  const key = dateToYyyyMmDd(date);
  switch (source) {
    case 'LEAVE':
      return (
        data.coverageMeta?.LEAVE?.get(key) ??
        (data.approvedLeavePortions.has(key)
          ? FULLY_APPROVED_WITHOUT_REQUEST
          : null)
      );
    case 'UNPAID_LEAVE':
      return (
        data.coverageMeta?.UNPAID_LEAVE?.get(key) ??
        (data.unpaidLeavePortions.has(key)
          ? FULLY_APPROVED_WITHOUT_REQUEST
          : null)
      );
    case 'WORK_FROM_HOME': {
      const row = data.wfhDays.find((candidate) =>
        wfhAppliesToEmployee(candidate, employee, key),
      );
      if (row) {
        return { state: 'FULLY_APPROVED', requestId: row.id ?? null };
      }
      const requestId = data.firstTierWfhDates?.get(key);
      return requestId === undefined
        ? null
        : { state: 'FIRST_TIER_APPROVED', requestId };
    }
    case 'SITE_ASSIGNMENT': {
      const time = date.getTime();
      const row = data.siteAssignments.find(
        (candidate) =>
          time >= candidate.startDate.getTime() &&
          time <= candidate.endDate.getTime(),
      );
      return row ? (row.coverage ?? FULLY_APPROVED_WITHOUT_REQUEST) : null;
    }
    case 'FIELD_MOVEMENT':
      return (
        data.coverageMeta?.FIELD_MOVEMENT?.get(key) ??
        (data.fieldMovementByDate.get(key) === 'APPROVED'
          ? FULLY_APPROVED_WITHOUT_REQUEST
          : null)
      );
    default:
      return null;
  }
}

/**
 * Builds dayDeduction context from preloaded month data.
 */
export function buildDayDeductionContext(
  employee: EmployeeDeductionProfile,
  data: LoadedDeductionData,
  options?: {
    enrolmentGraceKeys?: ReadonlySet<string>;
    /** Dates (YYYY-MM-DD) whose work schedule is SCAN_ONLY. */
    scanOnlyRuleByDate?: ReadonlyMap<string, ScanOnlyRule>;
    /**
     * Schedule flags per date (from the assignment effective that day).
     * When missing a date, falls back to Mon–Sat / Sunday off.
     */
    scheduleFlagsByDate?: ReadonlyMap<string, ScheduleDayFlags>;
    /** Inactive spans for the employee (with paid flag resolved from policy). */
    inactiveForDate?: (date: Date) => { paid: boolean } | null;
    /** Policies in force for the attendance month (omitted = policy defaults). */
    policy?: Pick<
      PolicyValues,
      | 'earlyDepartureMode'
      | 'earlyDepartureGraceMinutes'
      | 'earlyDepartureDeductMinutes'
      | 'unpaidLeaveCountsRestDays'
      | 'missingPunchCountsAsHalfAbsent'
    >;
    /**
     * missingPunchCountsAsHalfAbsent resolved per calendar day (day-level effective
     * dates). Takes precedence over `policy.missingPunchCountsAsHalfAbsent`, which
     * is month-bound and must not be used for this key.
     */
    missingPunchCountsAsHalfAbsentForDate?: (date: Date) => boolean;
  },
): DayDeductionContext {
  const graceKeys = options?.enrolmentGraceKeys;
  const scanOnlyByDate = options?.scanOnlyRuleByDate;
  const scheduleByDate = options?.scheduleFlagsByDate;
  const isPublicHoliday = (date: Date): boolean =>
    matchedPublicHolidayForEmployee(employee, data, date) != null;
  const dayKind = (date: Date): DayKind =>
    resolveDayKindForDate(
      date,
      isPublicHoliday(date),
      scheduleByDate?.get(dateToYyyyMmDd(date)),
    );
  return {
    dayKind,
    isSunday: (date) => dayKind(date) === 'DAY_OFF',
    isPublicHoliday,
    isWorkFromHome: (date) => {
      const key = dateToYyyyMmDd(date);
      return (
        data.wfhDays.some((row) => wfhAppliesToEmployee(row, employee, key)) ||
        (data.firstTierWfhDates?.has(key) ?? false)
      );
    },
    coverageMetaForDate: (date, source) =>
      coverageMetaFor(employee, data, date, source),
    siteNameForDate: (date) =>
      resolveSiteNameForDate(date, data.siteAssignments),
    approvedLeavePortion: (date) =>
      data.approvedLeavePortions.get(dateToYyyyMmDd(date)) ?? null,
    unpaidLeavePortion: (date) =>
      data.unpaidLeavePortions.get(dateToYyyyMmDd(date)) ?? null,
    isOnApprovedLeave: (date) =>
      data.approvedLeavePortions.has(dateToYyyyMmDd(date)),
    isOnUnpaidLeave: (date) =>
      data.unpaidLeavePortions.has(dateToYyyyMmDd(date)),
    fieldMovementCoverage: (date) =>
      data.fieldMovementByDate.get(dateToYyyyMmDd(date)) ?? 'NONE',
    earlyDepartureWaiver: (date) =>
      data.earlyDepartureWaiverByDate.get(dateToYyyyMmDd(date)) ?? 'NONE',
    isAttendanceExempt: () => employee.attendanceMode === 'EXEMPT',
    isEnrolmentGrace: graceKeys
      ? (date) => graceKeys.has(dateToYyyyMmDd(date))
      : undefined,
    scanOnlyRule:
      scanOnlyByDate && scanOnlyByDate.size > 0
        ? (date) => scanOnlyByDate.get(dateToYyyyMmDd(date)) ?? null
        : undefined,
    earlyDepartureMode: options?.policy?.earlyDepartureMode,
    earlyDepartureGraceMinutes: options?.policy?.earlyDepartureGraceMinutes,
    earlyDepartureDeductMinutes: options?.policy?.earlyDepartureDeductMinutes,
    unpaidLeaveCountsRestDays: options?.policy?.unpaidLeaveCountsRestDays,
    missingPunchCountsAsHalfAbsent: options?.policy?.missingPunchCountsAsHalfAbsent,
    missingPunchCountsAsHalfAbsentForDate: options?.missingPunchCountsAsHalfAbsentForDate,
    inactiveForDate: options?.inactiveForDate,
  };
}

export function dailyLogToDeductionInput(log: {
  date: Date;
  clockInLocal: string | null;
  clockOutLocal: string | null;
  correctedClockInLocal: string | null;
  correctedClockOutLocal: string | null;
  isLastExportDay: boolean;
  scheduledEnd?: string | null;
}): DayDeductionDayInput {
  return {
    date: log.date,
    clockIn: log.correctedClockInLocal ?? log.clockInLocal,
    clockOut: log.correctedClockOutLocal ?? log.clockOutLocal,
    isLastExportDay: log.isLastExportDay,
    scheduledEnd: log.scheduledEnd ?? '17:30',
  };
}
