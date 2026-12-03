import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AttendanceMonthStatus,
  FieldMovementReason,
  Gender,
  LeaveType,
  Nationality,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import {
  eachAddisDateInclusive,
  parseAddisYyyyMmDd,
} from '../../../../shared/utils/addis-calendar-date.util';
import { AuditService } from '../../../audit/application/services/audit.service';
import { HrOnBehalfModuleCode } from '../../../hr-shared/application/services/hr-approval-chain.service';
import { DayCoverageService } from '../../../hr-shared/application/services/day-coverage.service';
import {
  type CoverCheckDay,
  type CoverModule,
  type DayCover,
  dayCoverMessage,
} from '../../../hr-shared/application/utils/day-coverage.util';
import { LeaveService } from '../../../leave/application/services/leave.service';
import { NotificationService } from '../../../notifications/application/services/notification.service';
import { OnBehalfService } from '../../../on-behalf/on-behalf.service';
import { SiteAssignmentService } from '../../../site-assignment/application/services/site-assignment.service';
import { WorkFromHomeDayService } from '../../../work-schedule/application/services/work-from-home-day.service';
import { WorkScheduleService } from '../../../work-schedule/application/services/work-schedule.service';
import { isDutyDayKind } from '../../../work-schedule/application/utils/get-day-kind.util';
import {
  ATTENDANCE_REVIEW_MAX_DATES,
  type AttendanceReviewBalancePreview,
  type AttendanceReviewCreatedRecord,
  type AttendanceReviewFailure,
  type AttendanceReviewPreviewResult,
  type AttendanceReviewRecordResult,
  type AttendanceReviewRecordType,
  type AttendanceReviewRemoveResult,
  type AttendanceReviewUpdateResult,
  type CreateAttendanceReviewRecordsDto,
  type PreviewAttendanceReviewRecordsDto,
  type RemoveAttendanceReviewRecordDto,
  type UpdateAttendanceReviewRecordDto,
} from '../dtos/attendance-review-recording.dto';
import {
  formatValidationMessage,
  validateStorageEntry,
} from '../utils/field-movement-field-rules';
import {
  isPayrollMonthLocked,
  markPayrollAttendanceSnapshotStale,
} from '../utils/attendance-recalc-policy.util';
import { AttendanceService } from './attendance.service';

interface EmployeeRow {
  id: string;
  employeeId: string | null;
  gender: Gender | null;
  nationality: Nationality | null;
}

interface ResolvedDates {
  dates: Date[];
  mode: 'LIST' | 'RANGE';
  month: number;
  year: number;
}

/** What will be recorded for one employee after validation. */
interface EmployeePlan {
  employee: EmployeeRow;
  number: string;
  dates: Date[];
  /** Non-duty days skipped in RANGE mode (used to bridge site assignment ranges). */
  skipped: Set<number>;
  /** FIELD_MOVEMENT: daily log id per date (epoch ms). */
  dailyLogIdByDate: Map<number, string>;
}

interface ValidationOutcome {
  failures: AttendanceReviewFailure[];
  plans: EmployeePlan[];
  balanceImpacts: AttendanceReviewBalancePreview[];
  warnings: string[];
}

interface FieldMovementFields {
  reason: FieldMovementReason;
  destination: string | null;
  departureTime: string | null;
  returnTime: string | null;
  notes: string;
}

type RestorePayload =
  | { type: 'LEAVE' }
  | {
      type: 'SITE_ASSIGNMENT';
      siteName: string;
      projectName: string | null;
      projectId: string | null;
      startDate: Date;
      endDate: Date;
      reason: string;
    }
  | { type: 'WORK_FROM_HOME'; date: Date; reason: string }
  | {
      type: 'FIELD_MOVEMENT';
      month: number;
      year: number;
      dailyLogIds: string[];
      reason: FieldMovementReason;
      destination: string | null;
      departureTime: string | null;
      returnTime: string | null;
      notes: string | null;
    };

/** Existing record loaded for edit / remove. */
interface RecordSnapshot {
  employeeId: string;
  reference: string | null;
  /** YYYY-MM-DD, sorted */
  dates: string[];
  restore: RestorePayload;
}

interface MonthKey {
  month: number;
  year: number;
}

const MS_PER_DAY = 86_400_000;
const EMPLOYEE_BATCH_SIZE = 10;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const SOURCE_LABEL = 'attendance_review';

const OPEN_MONTH_STATUSES: ReadonlySet<AttendanceMonthStatus> = new Set([
  AttendanceMonthStatus.PENDING_REVIEW,
  AttendanceMonthStatus.REVIEWED,
  AttendanceMonthStatus.UNLOCKED,
]);

const COVER_ALL: ReadonlyArray<CoverModule> = [
  'LEAVE',
  'SITE_ASSIGNMENT',
  'WORK_FROM_HOME',
  'FIELD_MOVEMENT',
];

/** Half-day leave may sit next to another half-day leave, never next to the rest. */
const COVER_HALF_DAY_LEAVE: ReadonlyArray<CoverModule> = [
  'SITE_ASSIGNMENT',
  'WORK_FROM_HOME',
  'FIELD_MOVEMENT',
];

const COVER_MODULE_OF_TYPE: Record<AttendanceReviewRecordType, CoverModule> = {
  LEAVE: 'LEAVE',
  FIELD_MOVEMENT: 'FIELD_MOVEMENT',
  WORK_FROM_HOME: 'WORK_FROM_HOME',
  SITE_ASSIGNMENT: 'SITE_ASSIGNMENT',
};

const TYPE_LABEL: Record<AttendanceReviewRecordType, string> = {
  LEAVE: 'leave',
  FIELD_MOVEMENT: 'a field movement',
  WORK_FROM_HOME: 'work from home',
  SITE_ASSIGNMENT: 'a site assignment',
};

const ON_BEHALF_MODULE: Record<AttendanceReviewRecordType, HrOnBehalfModuleCode> =
  {
    LEAVE: 'LEAVE_REQUEST',
    FIELD_MOVEMENT: 'FIELD_MOVEMENT_LOG',
    WORK_FROM_HOME: 'WORK_FROM_HOME',
    SITE_ASSIGNMENT: 'SITE_ASSIGNMENT',
  };

const AUDIT_TARGET: Record<
  AttendanceReviewRecordType,
  { module: string; recordType: string }
> = {
  LEAVE: { module: 'leave', recordType: 'LeaveRequest' },
  FIELD_MOVEMENT: { module: 'field-movement', recordType: 'FieldMovementLog' },
  WORK_FROM_HOME: { module: 'work-from-home', recordType: 'WorkFromHomeDay' },
  SITE_ASSIGNMENT: { module: 'site-assignment', recordType: 'SiteAssignment' },
};

const AUDIT_ACTION_CREATE = 'ATTENDANCE_REVIEW_RECORD_CREATE';
const AUDIT_ACTION_UPDATE = 'ATTENDANCE_REVIEW_RECORD_UPDATE';
const AUDIT_ACTION_REMOVE = 'ATTENDANCE_REVIEW_RECORD_REMOVE';

const EVENT_RECORDED = 'ATTENDANCE_REVIEW_RECORDED';
const EVENT_UPDATED = 'ATTENDANCE_REVIEW_UPDATED';
const EVENT_REMOVED = 'ATTENDANCE_REVIEW_REMOVED';

const ROLLBACK_REASON =
  'Rolled back: another record in the same attendance review batch failed';

/** YYYY-MM-DD of a UTC-midnight calendar date. */
function toKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sortedUnique(dates: Date[]): Date[] {
  return [...new Map(dates.map((date) => [date.getTime(), date])).values()].sort(
    (a, b) => a.getTime() - b.getTime(),
  );
}

/** Distinct month/year pairs touched by YYYY-MM-DD keys. */
function monthsOfKeys(keys: ReadonlyArray<string>): MonthKey[] {
  const seen = new Map<string, MonthKey>();
  for (const key of keys) {
    const year = Number(key.slice(0, 4));
    const month = Number(key.slice(5, 7));
    seen.set(`${year}-${month}`, { month, year });
  }
  return [...seen.values()];
}

/** "2026-08-03 to 2026-08-05, 2026-08-08" for notification text. */
function formatDateRanges(keys: ReadonlyArray<string>): string {
  const sorted = [...new Set(keys)].sort();
  const parts: string[] = [];
  let start: string | null = null;
  let previous: string | null = null;
  const flush = (): void => {
    if (start === null || previous === null) {
      return;
    }
    parts.push(start === previous ? start : `${start} to ${previous}`);
  };
  for (const key of sorted) {
    const isNext =
      previous !== null &&
      parseAddisYyyyMmDd(key).getTime() -
        parseAddisYyyyMmDd(previous).getTime() ===
        MS_PER_DAY;
    if (previous !== null && isNext) {
      previous = key;
      continue;
    }
    flush();
    start = key;
    previous = key;
  }
  flush();
  return parts.join(', ');
}

/**
 * Splits dates into ranges. Two dates join when every day between them was a
 * non-duty day skipped for this employee (so weekends do not split a range).
 */
function groupContiguous(
  dates: Date[],
  skipped: ReadonlySet<number>,
): Array<{ start: Date; end: Date; dates: Date[] }> {
  const ranges: Array<{ start: Date; end: Date; dates: Date[] }> = [];
  let current: { start: Date; end: Date; dates: Date[] } | null = null;
  for (const date of sortedUnique(dates)) {
    if (current && bridges(current.end, date, skipped)) {
      current.end = date;
      current.dates.push(date);
      continue;
    }
    current = { start: date, end: date, dates: [date] };
    ranges.push(current);
  }
  return ranges;
}

function bridges(
  previous: Date,
  next: Date,
  skipped: ReadonlySet<number>,
): boolean {
  for (
    let time = previous.getTime() + MS_PER_DAY;
    time < next.getTime();
    time += MS_PER_DAY
  ) {
    if (!skipped.has(time)) {
      return false;
    }
  }
  return true;
}

/**
 * Orchestrates HR recording of leave, field movement, work from home and site
 * assignment from the monthly attendance review: validates everything first
 * (all-or-nothing), writes through the domain services, recalculates
 * attendance, audits and notifies the employees.
 */
@Injectable()
export class AttendanceReviewRecordingService {
  private readonly logger = new Logger(AttendanceReviewRecordingService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => LeaveService))
    private readonly leaveService: LeaveService,
    @Inject(forwardRef(() => WorkFromHomeDayService))
    private readonly workFromHomeService: WorkFromHomeDayService,
    @Inject(forwardRef(() => SiteAssignmentService))
    private readonly siteAssignmentService: SiteAssignmentService,
    @Inject(forwardRef(() => AttendanceService))
    private readonly attendanceService: AttendanceService,
    @Inject(forwardRef(() => WorkScheduleService))
    private readonly workScheduleService: WorkScheduleService,
    private readonly dayCoverage: DayCoverageService,
    private readonly onBehalfService: OnBehalfService,
    private readonly auditService: AuditService,
    private readonly notificationService: NotificationService,
  ) {}

  // ────────────────────────────────────────────────────────────────────────
  // Public API
  // ────────────────────────────────────────────────────────────────────────

  /**
   * Validates a create request without writing anything. Returns every
   * employee/date failure plus the leave balance impact per employee.
   */
  async preview(
    month: number,
    year: number,
    dto: PreviewAttendanceReviewRecordsDto,
    companyId: string,
  ): Promise<AttendanceReviewPreviewResult> {
    await this.assertMonthOpen(companyId, month, year);
    const resolved = this.resolveDates(dto, month, year);
    this.assertTypeFields(dto);
    const outcome = await this.validate({
      dto,
      resolved,
      companyId,
      actorUserId: null,
      checkBalance: true,
    });
    return {
      success: outcome.failures.length === 0,
      failures: outcome.failures,
      balanceImpacts: outcome.balanceImpacts,
      warnings: outcome.warnings,
    };
  }

  /**
   * Records the requested items for every employee, or nothing at all when any
   * employee/date fails validation.
   */
  async record(
    month: number,
    year: number,
    dto: CreateAttendanceReviewRecordsDto,
    companyId: string,
    actorUserId: string,
    files?: Express.Multer.File[],
  ): Promise<AttendanceReviewRecordResult> {
    await this.assertMonthOpen(companyId, month, year);
    const resolved = this.resolveDates(dto, month, year);
    this.assertTypeFields(dto);

    const outcome = await this.validate({
      dto,
      resolved,
      companyId,
      actorUserId,
      checkBalance: true,
    });
    if (outcome.failures.length > 0) {
      return {
        success: false,
        failures: outcome.failures,
        created: [],
        payrollWarning: false,
        warnings: outcome.warnings,
      };
    }

    const warnings = [...outcome.warnings];
    const written = await this.writeRecords({
      dto,
      plans: outcome.plans,
      companyId,
      actorUserId,
      month,
      year,
      files,
    });
    warnings.push(...written.warnings);

    const months: MonthKey[] = [{ month, year }];
    const payrollWarning = await this.flagPayroll(companyId, months);
    const numberOf = new Map(
      outcome.plans.map((plan) => [plan.employee.id, plan.number]),
    );
    await this.recalculate(
      companyId,
      [...new Set(written.created.map((record) => record.employeeId))],
      months,
      numberOf,
      warnings,
    );

    for (const record of written.created) {
      await this.auditRecord(AUDIT_ACTION_CREATE, {
        companyId,
        actorUserId,
        record,
        reason: dto.reason.trim(),
        afterExtra: this.createdDetails(dto),
      });
      await this.recordOnBehalf(companyId, actorUserId, record);
    }

    await this.notifyPerEmployee({
      companyId,
      actorUserId,
      eventType: EVENT_RECORDED,
      records: written.created,
      reason: dto.reason.trim(),
      verb: 'recorded',
    });

    return {
      success: true,
      created: written.created,
      failures: [],
      payrollWarning,
      warnings,
    };
  }

  /**
   * Edits one record created from an attendance review. Leave is edited by the
   * leave domain; the other types are replaced (cancel + create) and the
   * original is restored when the replacement cannot be created.
   */
  async update(
    dto: UpdateAttendanceReviewRecordDto,
    companyId: string,
    actorUserId: string,
  ): Promise<AttendanceReviewUpdateResult> {
    const snapshot = await this.loadSnapshot(
      dto.type,
      dto.id,
      dto.employeeId ?? null,
      companyId,
    );
    const resolved = this.resolveDates(dto, null, null);
    const targetMonths = monthsOfKeys(resolved.dates.map(toKey));
    const oldMonths = monthsOfKeys(snapshot.dates);
    await this.assertMonthsOpen(companyId, [...oldMonths, ...targetMonths]);
    this.assertTypeFields(dto);

    const createShaped = this.toCreateShape(dto, snapshot.employeeId);
    const outcome = await this.validate({
      dto: createShaped,
      resolved,
      companyId,
      actorUserId,
      // The old leave still holds its balance until the domain replaces it.
      checkBalance: false,
      ignoreCover: (cover: DayCover): boolean =>
        this.isOwnCover(dto.type, cover, snapshot),
    });
    if (outcome.failures.length > 0) {
      throw new BadRequestException({
        message: outcome.failures[0]?.message ?? 'The record cannot be updated',
        details: outcome.failures,
      });
    }
    const plan = outcome.plans[0];
    if (!plan) {
      throw new BadRequestException('No valid dates to record');
    }

    const warnings = [...outcome.warnings];
    let record: AttendanceReviewCreatedRecord;

    if (dto.type === 'LEAVE') {
      const leaveType = this.requireLeaveType(createShaped);
      const result = await this.leaveService.updateApprovedFromAttendanceReview({
        leaveId: dto.id,
        companyId,
        actorUserId,
        leaveType,
        dates: plan.dates,
        dayPortion: dto.dayPortion ?? 'FULL',
        reason: dto.reason.trim(),
        warnOnlySickCertificate: true,
      });
      warnings.push(...result.warnings.map((w) => `${plan.number}: ${w}`));
      record = this.toCreatedRecord('LEAVE', plan, {
        recordId: result.leaveId,
        requestNumber: result.requestNumber,
        dates: plan.dates,
      });
    } else {
      await this.cancelRecord(dto.type, {
        recordId: dto.id,
        employeeId: snapshot.employeeId,
        companyId,
        actorUserId,
        reason: `Edited: ${dto.reason.trim()}`,
      });
      try {
        const written = await this.writeRecords({
          dto: createShaped,
          plans: [plan],
          companyId,
          actorUserId,
          month: resolved.month,
          year: resolved.year,
        });
        warnings.push(...written.warnings);
        const first = written.created[0];
        if (!first) {
          throw new BadRequestException('The record could not be recreated');
        }
        record = first;
      } catch (error: unknown) {
        await this.restoreRecord(snapshot, plan, companyId, actorUserId);
        throw error;
      }
    }

    const allMonths = this.uniqueMonths([...oldMonths, ...targetMonths]);
    const payrollWarning = await this.flagPayroll(companyId, allMonths);
    await this.recalculate(
      companyId,
      [snapshot.employeeId],
      allMonths,
      new Map([[snapshot.employeeId, plan.number]]),
      warnings,
    );
    await this.auditRecord(AUDIT_ACTION_UPDATE, {
      companyId,
      actorUserId,
      record,
      reason: dto.reason.trim(),
      before: { recordId: dto.id, dates: snapshot.dates },
      afterExtra: this.createdDetails(createShaped),
    });
    await this.notifyPerEmployee({
      companyId,
      actorUserId,
      eventType: EVENT_UPDATED,
      records: [record],
      reason: dto.reason.trim(),
      verb: 'updated',
    });

    return { type: dto.type, record, payrollWarning, warnings };
  }

  /** Cancels one record created from an attendance review. */
  async remove(
    dto: RemoveAttendanceReviewRecordDto,
    companyId: string,
    actorUserId: string,
  ): Promise<AttendanceReviewRemoveResult> {
    const snapshot = await this.loadSnapshot(
      dto.type,
      dto.id,
      dto.employeeId ?? null,
      companyId,
    );
    const months = monthsOfKeys(snapshot.dates);
    await this.assertMonthsOpen(companyId, months);

    const reason = dto.reason.trim();
    await this.cancelRecord(dto.type, {
      recordId: dto.id,
      employeeId: snapshot.employeeId,
      companyId,
      actorUserId,
      reason,
    });

    const warnings: string[] = [];
    const payrollWarning = await this.flagPayroll(companyId, months);
    const employee = await this.loadEmployees(companyId, [snapshot.employeeId]);
    const number = this.employeeNumber(
      employee.get(snapshot.employeeId),
      snapshot.employeeId,
    );
    await this.recalculate(
      companyId,
      [snapshot.employeeId],
      months,
      new Map([[snapshot.employeeId, number]]),
      warnings,
    );

    const record: AttendanceReviewCreatedRecord = {
      type: dto.type,
      recordId: dto.id,
      requestNumber: snapshot.reference,
      employeeId: snapshot.employeeId,
      employeeNumber: number,
      dates: snapshot.dates,
    };
    await this.auditRecord(AUDIT_ACTION_REMOVE, {
      companyId,
      actorUserId,
      record,
      reason,
      before: { recordId: dto.id, dates: snapshot.dates },
    });
    await this.notifyPerEmployee({
      companyId,
      actorUserId,
      eventType: EVENT_REMOVED,
      records: [record],
      reason,
      verb: 'removed',
    });

    return { type: dto.type, recordId: dto.id, payrollWarning, warnings };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Validation (no writes)
  // ────────────────────────────────────────────────────────────────────────

  /** Checks every employee x date and builds the plan that will be written. */
  private async validate(input: {
    dto: CreateAttendanceReviewRecordsDto;
    resolved: ResolvedDates;
    companyId: string;
    actorUserId: string | null;
    checkBalance: boolean;
    ignoreCover?: (cover: DayCover) => boolean;
  }): Promise<ValidationOutcome> {
    const { dto, resolved, companyId } = input;
    const failures: AttendanceReviewFailure[] = [];
    const warnings: string[] = [];
    const balanceImpacts: AttendanceReviewBalancePreview[] = [];
    const plans: EmployeePlan[] = [];
    const firstKey = toKey(resolved.dates[0] ?? new Date(0));

    const employees = await this.loadEmployees(companyId, dto.employeeIds);
    for (const employeeId of dto.employeeIds) {
      if (!employees.has(employeeId)) {
        failures.push({
          employeeNumber: employeeId,
          date: firstKey,
          message: 'Employee not found or not active in this company',
        });
      }
    }
    const found = dto.employeeIds
      .map((id) => employees.get(id))
      .filter((row): row is EmployeeRow => row !== undefined);

    const fmLogs =
      dto.type === 'FIELD_MOVEMENT'
        ? await this.loadFieldMovementLogs(
            companyId,
            found.map((row) => row.id),
            resolved,
          )
        : null;

    for (let index = 0; index < found.length; index += EMPLOYEE_BATCH_SIZE) {
      const batch = found.slice(index, index + EMPLOYEE_BATCH_SIZE);
      const results = await Promise.all(
        batch.map((employee) =>
          this.validateEmployee({
            ...input,
            employee,
            fmLogs,
          }),
        ),
      );
      for (const result of results) {
        failures.push(...result.failures);
        warnings.push(...result.warnings);
        if (result.impact) {
          balanceImpacts.push(result.impact);
        }
        if (result.plan) {
          plans.push(result.plan);
        }
      }
    }

    failures.sort(
      (a, b) =>
        a.employeeNumber.localeCompare(b.employeeNumber) ||
        a.date.localeCompare(b.date),
    );
    return { failures, plans, balanceImpacts, warnings };
  }

  private async validateEmployee(input: {
    dto: CreateAttendanceReviewRecordsDto;
    resolved: ResolvedDates;
    companyId: string;
    actorUserId: string | null;
    checkBalance: boolean;
    ignoreCover?: (cover: DayCover) => boolean;
    employee: EmployeeRow;
    fmLogs: Map<string, FieldMovementDayLog> | null;
  }): Promise<{
    failures: AttendanceReviewFailure[];
    warnings: string[];
    plan: EmployeePlan | null;
    impact: AttendanceReviewBalancePreview | null;
  }> {
    const { dto, resolved, companyId, employee } = input;
    const number = this.employeeNumber(employee, employee.id);
    const failures: AttendanceReviewFailure[] = [];
    const warnings: string[] = [];
    const fail = (date: string, message: string): void => {
      failures.push({ employeeNumber: number, date, message });
    };
    const plan: EmployeePlan = {
      employee,
      number,
      dates: [],
      skipped: new Set<number>(),
      dailyLogIdByDate: new Map<number, string>(),
    };
    const isRange = resolved.mode === 'RANGE';

    if (dto.type === 'SITE_ASSIGNMENT' && employee.id === input.actorUserId) {
      fail(
        toKey(resolved.dates[0] ?? new Date(0)),
        'You cannot record a site assignment for yourself',
      );
      return { failures, warnings, plan: null, impact: null };
    }

    // 1. Day eligibility per type.
    if (dto.type === 'FIELD_MOVEMENT') {
      for (const date of resolved.dates) {
        const log = input.fmLogs?.get(`${employee.id}:${toKey(date)}`);
        const problem = this.fieldMovementDayProblem(log);
        if (problem === null && log) {
          plan.dates.push(date);
          plan.dailyLogIdByDate.set(date.getTime(), log.id);
        } else if (isRange) {
          plan.skipped.add(date.getTime());
        } else {
          fail(toKey(date), problem ?? 'No attendance record for this day');
        }
      }
    } else {
      const kinds = await Promise.all(
        resolved.dates.map((date) =>
          this.workScheduleService.getDayKind(employee.id, companyId, date, {
            nationality: employee.nationality,
          }),
        ),
      );
      resolved.dates.forEach((date, position) => {
        const kind = kinds[position];
        if (kind !== undefined && isDutyDayKind(kind)) {
          plan.dates.push(date);
        } else if (isRange) {
          plan.skipped.add(date.getTime());
        } else {
          fail(
            toKey(date),
            kind === 'HOLIDAY'
              ? 'Public holiday - nothing can be recorded for this day'
              : 'Day off in the employee schedule - nothing can be recorded',
          );
        }
      });
    }

    if (plan.dates.length === 0) {
      if (failures.length === 0) {
        fail(
          toKey(resolved.dates[0] ?? new Date(0)),
          'No eligible days in the selected range',
        );
      }
      return { failures, warnings, plan: null, impact: null };
    }

    // 2. Existing coverage (leave, site, WFH, field movement).
    const check =
      dto.type === 'LEAVE' && (dto.dayPortion ?? 'FULL') !== 'FULL'
        ? COVER_HALF_DAY_LEAVE
        : COVER_ALL;
    const days: CoverCheckDay[] = plan.dates.map((date) => ({
      date,
      halfDay: dto.type === 'LEAVE' && (dto.dayPortion ?? 'FULL') !== 'FULL',
    }));
    const covers = await this.dayCoverage.findCovers(
      companyId,
      employee.id,
      days,
      check,
    );
    const coveredKeys = new Set<string>();
    for (const cover of covers) {
      if (input.ignoreCover?.(cover)) {
        continue;
      }
      coveredKeys.add(cover.date);
      fail(cover.date, dayCoverMessage(cover));
    }

    // 3. Leave specific rules + balance impact.
    let impact: AttendanceReviewBalancePreview | null = null;
    if (dto.type === 'LEAVE') {
      const leaveType = this.requireLeaveType(dto);
      const firstDate = toKey(plan.dates[0] ?? new Date(0));
      if (leaveType === LeaveType.MATERNITY && employee.gender !== Gender.FEMALE) {
        fail(firstDate, 'Maternity leave is only available for female employees');
      }
      if (leaveType === LeaveType.PATERNITY && employee.gender !== Gender.MALE) {
        fail(firstDate, 'Paternity leave is only available for male employees');
      }
      if (failures.length === 0) {
        try {
          const preview =
            await this.leaveService.previewAttendanceReviewBalanceImpact({
              employeeId: employee.id,
              companyId,
              leaveType,
              dates: plan.dates,
              dayPortion: dto.dayPortion ?? 'FULL',
            });
          impact = {
            employeeId: employee.id,
            employeeNumber: number,
            balanceLeaveType: preview.balanceLeaveType,
            affectsBalance: preview.affectsBalance,
            days: preview.days,
            years: preview.years,
          };
          if (input.checkBalance && preview.affectsBalance) {
            for (const year of preview.years) {
              if (year.remainingAfter < 0) {
                fail(
                  firstDate,
                  `Insufficient ${preview.balanceLeaveType} leave balance for ${year.year}: ${year.remainingBefore} day(s) left, ${year.requestedDays} requested`,
                );
              }
            }
          }
        } catch (error: unknown) {
          fail(firstDate, errorMessage(error));
        }
      }
    }

    // Drop covered dates from the plan so a failing employee is never written.
    plan.dates = plan.dates.filter((date) => !coveredKeys.has(toKey(date)));
    const employeeFailed = failures.length > 0;
    return {
      failures,
      warnings,
      plan: employeeFailed ? null : plan,
      impact,
    };
  }

  /** Why a daily attendance log cannot take a field movement (null = fine). */
  private fieldMovementDayProblem(
    log: FieldMovementDayLog | undefined,
  ): string | null {
    if (!log) {
      return 'No attendance record for this day';
    }
    if (log.dayStatus === 'ENROLMENT_GRACE') {
      return 'Day is within enrolment grace - no explanation needed';
    }
    const absent =
      log.dayStatus === 'ABSENT' || log.dayStatus === 'HALF_ABSENT';
    if (!absent && log.flag === 'NONE') {
      return 'This day has no absence or flag to explain';
    }
    return null;
  }

  private async loadFieldMovementLogs(
    companyId: string,
    employeeIds: string[],
    resolved: ResolvedDates,
  ): Promise<Map<string, FieldMovementDayLog>> {
    if (employeeIds.length === 0) {
      return new Map();
    }
    const rows = await this.prisma.attendanceDailyLog.findMany({
      where: {
        date: { in: resolved.dates },
        record: {
          companyId,
          employeeId: { in: employeeIds },
          month: resolved.month,
          year: resolved.year,
        },
      },
      select: {
        id: true,
        date: true,
        dayStatus: true,
        flag: true,
        record: { select: { employeeId: true } },
      },
    });
    return new Map(
      rows.map((row) => [
        `${row.record.employeeId}:${toKey(row.date)}`,
        { id: row.id, dayStatus: row.dayStatus, flag: row.flag },
      ]),
    );
  }

  /** Request-level checks that do not depend on an employee or date. */
  private assertTypeFields(
    dto: Pick<
      CreateAttendanceReviewRecordsDto,
      | 'type'
      | 'leaveType'
      | 'fieldMovementReason'
      | 'siteName'
      | 'destination'
      | 'departureTime'
      | 'returnTime'
      | 'notes'
      | 'reason'
    >,
  ): void {
    if (dto.type === 'LEAVE') {
      this.requireLeaveType(dto);
    }
    if (dto.type === 'SITE_ASSIGNMENT' && !dto.siteName?.trim()) {
      throw new BadRequestException('Site name is required');
    }
    if (dto.type === 'FIELD_MOVEMENT') {
      const fields = this.fieldMovementFields(dto);
      const issues = validateStorageEntry({
        reason: fields.reason,
        destination: fields.destination,
        departureTime: fields.departureTime,
        returnTime: fields.returnTime,
        notes: fields.notes,
      });
      if (issues.length > 0) {
        throw new BadRequestException(formatValidationMessage(issues));
      }
    }
  }

  private requireLeaveType(dto: { leaveType?: LeaveType }): LeaveType {
    if (!dto.leaveType) {
      throw new BadRequestException('Leave type is required');
    }
    return dto.leaveType;
  }

  private fieldMovementFields(
    dto: Pick<
      CreateAttendanceReviewRecordsDto,
      | 'fieldMovementReason'
      | 'destination'
      | 'departureTime'
      | 'returnTime'
      | 'notes'
      | 'reason'
    >,
  ): FieldMovementFields {
    if (!dto.fieldMovementReason) {
      throw new BadRequestException('Field movement reason is required');
    }
    return {
      reason: dto.fieldMovementReason,
      destination: dto.destination?.trim() || null,
      departureTime: dto.departureTime?.trim() || null,
      returnTime: dto.returnTime?.trim() || null,
      // HR's reason doubles as the note when no separate note is given.
      notes: dto.notes?.trim() || dto.reason.trim(),
    };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Writes
  // ────────────────────────────────────────────────────────────────────────

  /**
   * Writes the validated plans through the domain services. If any write
   * fails, every record already created in this batch is cancelled again.
   */
  private async writeRecords(input: {
    dto: CreateAttendanceReviewRecordsDto;
    plans: EmployeePlan[];
    companyId: string;
    actorUserId: string;
    month: number;
    year: number;
    files?: Express.Multer.File[];
  }): Promise<{ created: AttendanceReviewCreatedRecord[]; warnings: string[] }> {
    const { dto, plans, companyId, actorUserId } = input;
    const created: AttendanceReviewCreatedRecord[] = [];
    const warnings: string[] = [];
    const reason = dto.reason.trim();

    try {
      switch (dto.type) {
        case 'LEAVE': {
          const leaveType = this.requireLeaveType(dto);
          for (const plan of plans) {
            const result =
              await this.leaveService.createApprovedFromAttendanceReview({
                employeeId: plan.employee.id,
                companyId,
                actorUserId,
                leaveType,
                dates: plan.dates,
                dayPortion: dto.dayPortion ?? 'FULL',
                reason,
                warnOnlySickCertificate: true,
                files: input.files,
              });
            warnings.push(...result.warnings.map((w) => `${plan.number}: ${w}`));
            created.push(
              this.toCreatedRecord('LEAVE', plan, {
                recordId: result.leaveId,
                requestNumber: result.requestNumber,
                dates: plan.dates,
              }),
            );
          }
          break;
        }
        case 'WORK_FROM_HOME': {
          for (const group of this.groupPlansByDates(plans)) {
            const result =
              await this.workFromHomeService.applyEmployeesFromAttendanceReview({
                companyId,
                actorUserId,
                employeeIds: group.plans.map((plan) => plan.employee.id),
                dates: group.dates,
                reason,
              });
            group.dates.forEach((date, position) => {
              const dayId = result.dayIds[position];
              if (!dayId) {
                return;
              }
              for (const plan of group.plans) {
                created.push(
                  this.toCreatedRecord('WORK_FROM_HOME', plan, {
                    recordId: dayId,
                    requestNumber: null,
                    dates: [date],
                  }),
                );
              }
            });
          }
          break;
        }
        case 'SITE_ASSIGNMENT': {
          const siteName = dto.siteName?.trim() ?? '';
          for (const plan of plans) {
            for (const range of groupContiguous(plan.dates, plan.skipped)) {
              const result =
                await this.siteAssignmentService.createApprovedFromAttendanceReview(
                  {
                    companyId,
                    actorUserId,
                    employeeId: plan.employee.id,
                    siteName,
                    projectName: dto.projectName?.trim() || null,
                    projectId: dto.projectId ?? null,
                    startDate: range.start,
                    endDate: range.end,
                    reason,
                  },
                );
              created.push(
                this.toCreatedRecord('SITE_ASSIGNMENT', plan, {
                  recordId: result.id,
                  requestNumber: result.requestNumber,
                  dates: range.dates,
                }),
              );
            }
          }
          break;
        }
        case 'FIELD_MOVEMENT': {
          const fields = this.fieldMovementFields(dto);
          for (const plan of plans) {
            const dailyLogIds = plan.dates
              .map((date) => plan.dailyLogIdByDate.get(date.getTime()))
              .filter((id): id is string => id !== undefined);
            const result =
              await this.attendanceService.createApprovedFieldMovementFromAttendanceReview(
                {
                  companyId,
                  actorUserId,
                  employeeId: plan.employee.id,
                  month: input.month,
                  year: input.year,
                  dailyLogIds,
                  reasonCode: fields.reason,
                  destination: fields.destination ?? undefined,
                  departureTime: fields.departureTime ?? undefined,
                  returnTime: fields.returnTime ?? undefined,
                  notes: fields.notes,
                  explanation: reason,
                },
              );
            created.push(
              this.toCreatedRecord('FIELD_MOVEMENT', plan, {
                recordId: result.logId,
                requestNumber: result.requestNumber,
                dates: plan.dates,
              }),
            );
          }
          break;
        }
      }
    } catch (error: unknown) {
      await this.rollbackCreated(created, companyId, actorUserId);
      throw error;
    }
    return { created, warnings };
  }

  /** Employees that share the same date set are applied to WFH in one call. */
  private groupPlansByDates(
    plans: EmployeePlan[],
  ): Array<{ dates: Date[]; plans: EmployeePlan[] }> {
    const groups = new Map<string, { dates: Date[]; plans: EmployeePlan[] }>();
    for (const plan of plans) {
      const dates = sortedUnique(plan.dates);
      const key = dates.map((date) => date.getTime()).join(',');
      const group = groups.get(key);
      if (group) {
        group.plans.push(plan);
      } else {
        groups.set(key, { dates, plans: [plan] });
      }
    }
    return [...groups.values()];
  }

  private toCreatedRecord(
    type: AttendanceReviewRecordType,
    plan: EmployeePlan,
    record: { recordId: string; requestNumber: string | null; dates: Date[] },
  ): AttendanceReviewCreatedRecord {
    return {
      type,
      recordId: record.recordId,
      requestNumber: record.requestNumber,
      employeeId: plan.employee.id,
      employeeNumber: plan.number,
      dates: sortedUnique(record.dates).map(toKey),
    };
  }

  /** Cancels one record through the domain that owns it. */
  private async cancelRecord(
    type: AttendanceReviewRecordType,
    input: {
      recordId: string;
      employeeId: string;
      companyId: string;
      actorUserId: string;
      reason: string;
    },
  ): Promise<void> {
    const { companyId, actorUserId, reason } = input;
    switch (type) {
      case 'LEAVE':
        await this.leaveService.cancelApprovedFromAttendanceReview({
          leaveId: input.recordId,
          companyId,
          actorUserId,
          reason,
        });
        return;
      case 'SITE_ASSIGNMENT':
        await this.siteAssignmentService.cancelApprovedFromAttendanceReview({
          id: input.recordId,
          companyId,
          actorUserId,
          reason,
        });
        return;
      case 'WORK_FROM_HOME':
        await this.workFromHomeService.removeEmployeeFromAttendanceReviewDay({
          dayId: input.recordId,
          companyId,
          actorUserId,
          employeeId: input.employeeId,
          reason,
        });
        return;
      case 'FIELD_MOVEMENT':
        await this.attendanceService.cancelFieldMovementFromAttendanceReview({
          logId: input.recordId,
          companyId,
          actorUserId,
          reason,
        });
        return;
    }
  }

  /** Best-effort undo of a partially written batch. Never throws. */
  private async rollbackCreated(
    created: AttendanceReviewCreatedRecord[],
    companyId: string,
    actorUserId: string,
  ): Promise<void> {
    for (const record of [...created].reverse()) {
      try {
        await this.cancelRecord(record.type, {
          recordId: record.recordId,
          employeeId: record.employeeId,
          companyId,
          actorUserId,
          reason: ROLLBACK_REASON,
        });
      } catch (error: unknown) {
        this.logger.error(
          `Attendance review rollback failed for ${record.type} ${record.recordId}: ${errorMessage(error)}`,
        );
      }
    }
  }

  /** Re-creates a record cancelled by an edit whose replacement failed. */
  private async restoreRecord(
    snapshot: RecordSnapshot,
    plan: EmployeePlan,
    companyId: string,
    actorUserId: string,
  ): Promise<void> {
    const restore = snapshot.restore;
    const fallbackReason = 'Restored after a failed edit';
    try {
      switch (restore.type) {
        case 'SITE_ASSIGNMENT':
          await this.siteAssignmentService.createApprovedFromAttendanceReview({
            companyId,
            actorUserId,
            employeeId: snapshot.employeeId,
            siteName: restore.siteName,
            projectName: restore.projectName,
            projectId: restore.projectId,
            startDate: restore.startDate,
            endDate: restore.endDate,
            reason: restore.reason,
          });
          return;
        case 'WORK_FROM_HOME':
          await this.workFromHomeService.applyEmployeesFromAttendanceReview({
            companyId,
            actorUserId,
            employeeIds: [snapshot.employeeId],
            dates: [restore.date],
            reason: restore.reason,
          });
          return;
        case 'FIELD_MOVEMENT':
          await this.attendanceService.createApprovedFieldMovementFromAttendanceReview(
            {
              companyId,
              actorUserId,
              employeeId: snapshot.employeeId,
              month: restore.month,
              year: restore.year,
              dailyLogIds: restore.dailyLogIds,
              reasonCode: restore.reason,
              destination: restore.destination ?? undefined,
              departureTime: restore.departureTime ?? undefined,
              returnTime: restore.returnTime ?? undefined,
              notes: restore.notes ?? undefined,
              explanation: fallbackReason,
            },
          );
          return;
        case 'LEAVE':
          // Leave edit restores itself inside the leave domain.
          return;
      }
    } catch (error: unknown) {
      this.logger.error(
        `Could not restore ${restore.type} record for ${plan.number} after a failed edit: ${errorMessage(error)}`,
      );
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Loading helpers
  // ────────────────────────────────────────────────────────────────────────

  private async loadEmployees(
    companyId: string,
    employeeIds: string[],
  ): Promise<Map<string, EmployeeRow>> {
    const rows = await this.prisma.user.findMany({
      where: {
        id: { in: employeeIds },
        companyId,
        deletedAt: null,
        isActive: true,
      },
      select: { id: true, employeeId: true, gender: true, nationality: true },
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  private employeeNumber(
    employee: EmployeeRow | undefined,
    fallback: string,
  ): string {
    return employee?.employeeId?.trim() || fallback;
  }

  /** Loads the existing record (company scoped) for edit / remove. */
  private async loadSnapshot(
    type: AttendanceReviewRecordType,
    id: string,
    employeeId: string | null,
    companyId: string,
  ): Promise<RecordSnapshot> {
    switch (type) {
      case 'LEAVE': {
        const leave = await this.prisma.leaveRequest.findFirst({
          where: { id, companyId, deletedAt: null },
          select: {
            employeeId: true,
            requestNumber: true,
            periods: { select: { startDate: true, endDate: true } },
          },
        });
        if (!leave) {
          throw new NotFoundException('Leave request not found');
        }
        const dates = sortedUnique(
          leave.periods.flatMap((period) =>
            eachAddisDateInclusive(period.startDate, period.endDate),
          ),
        ).map(toKey);
        return {
          employeeId: leave.employeeId,
          reference: leave.requestNumber,
          dates,
          restore: { type: 'LEAVE' },
        };
      }
      case 'SITE_ASSIGNMENT': {
        const row = await this.prisma.siteAssignment.findFirst({
          where: { id, companyId, deletedAt: null },
          select: {
            employeeId: true,
            requestNumber: true,
            siteName: true,
            projectName: true,
            projectId: true,
            startDate: true,
            endDate: true,
            reason: true,
          },
        });
        if (!row) {
          throw new NotFoundException('Site assignment not found');
        }
        return {
          employeeId: row.employeeId,
          reference: row.requestNumber,
          dates: eachAddisDateInclusive(row.startDate, row.endDate).map(toKey),
          restore: {
            type: 'SITE_ASSIGNMENT',
            siteName: row.siteName,
            projectName: row.projectName ?? null,
            projectId: row.projectId ?? null,
            startDate: row.startDate,
            endDate: row.endDate,
            reason: row.reason?.trim() || 'Restored after a failed edit',
          },
        };
      }
      case 'WORK_FROM_HOME': {
        if (!employeeId) {
          throw new BadRequestException(
            'employeeId is required for work from home records',
          );
        }
        const day = await this.prisma.workFromHomeDay.findFirst({
          where: { id, companyId, deletedAt: null },
          select: { date: true, employeeIds: true, reason: true },
        });
        if (!day) {
          throw new NotFoundException('Work-from-home day not found');
        }
        if (!day.employeeIds.includes(employeeId)) {
          throw new NotFoundException(
            'The employee is not on this work-from-home day',
          );
        }
        return {
          employeeId,
          reference: null,
          dates: [toKey(day.date)],
          restore: {
            type: 'WORK_FROM_HOME',
            date: day.date,
            reason: day.reason?.trim() || 'Restored after a failed edit',
          },
        };
      }
      case 'FIELD_MOVEMENT': {
        const log = await this.prisma.fieldMovementLog.findFirst({
          where: { id, companyId, deletedAt: null },
          select: {
            employeeId: true,
            requestNumber: true,
            entries: {
              select: {
                date: true,
                dailyLogId: true,
                reason: true,
                destination: true,
                departureTime: true,
                returnTime: true,
                notes: true,
              },
              orderBy: { date: 'asc' },
            },
          },
        });
        const first = log?.entries[0];
        if (!log || !first) {
          throw new NotFoundException('Field movement log not found');
        }
        const entryMonths = monthsOfKeys(log.entries.map((e) => toKey(e.date)));
        const entryMonth = entryMonths[0];
        if (!entryMonth) {
          throw new NotFoundException('Field movement log not found');
        }
        return {
          employeeId: log.employeeId,
          reference: log.requestNumber,
          dates: sortedUnique(log.entries.map((entry) => entry.date)).map(
            toKey,
          ),
          restore: {
            type: 'FIELD_MOVEMENT',
            month: entryMonth.month,
            year: entryMonth.year,
            dailyLogIds: [
              ...new Set(log.entries.map((entry) => entry.dailyLogId)),
            ],
            reason: first.reason,
            destination: first.destination ?? null,
            departureTime: first.departureTime ?? null,
            returnTime: first.returnTime ?? null,
            notes: first.notes ?? null,
          },
        };
      }
    }
  }

  /** True when a cover is the record being edited (so it is not a conflict). */
  private isOwnCover(
    type: AttendanceReviewRecordType,
    cover: DayCover,
    snapshot: RecordSnapshot,
  ): boolean {
    if (cover.module !== COVER_MODULE_OF_TYPE[type]) {
      return false;
    }
    if (type === 'WORK_FROM_HOME') {
      return snapshot.dates.includes(cover.date);
    }
    return snapshot.reference !== null && cover.reference === snapshot.reference;
  }

  private toCreateShape(
    dto: UpdateAttendanceReviewRecordDto,
    employeeId: string,
  ): CreateAttendanceReviewRecordsDto {
    return {
      type: dto.type,
      employeeIds: [employeeId],
      dates: dto.dates,
      dateFrom: dto.dateFrom,
      dateTo: dto.dateTo,
      reason: dto.reason,
      leaveType: dto.leaveType,
      dayPortion: dto.dayPortion,
      fieldMovementReason: dto.fieldMovementReason,
      destination: dto.destination,
      departureTime: dto.departureTime,
      returnTime: dto.returnTime,
      notes: dto.notes,
      siteName: dto.siteName,
      projectName: dto.projectName,
      projectId: dto.projectId,
    };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Dates and months
  // ────────────────────────────────────────────────────────────────────────

  private parseKey(key: string): Date {
    try {
      return parseAddisYyyyMmDd(key);
    } catch {
      throw new BadRequestException(`Invalid date: ${key}`);
    }
  }

  /**
   * Turns `dates` or `dateFrom`/`dateTo` into sorted calendar days that all
   * fall in one month. With `month`/`year` null the month comes from the
   * first date (used by edits, which have no month in the path).
   */
  private resolveDates(
    dto: Pick<
      CreateAttendanceReviewRecordsDto,
      'dates' | 'dateFrom' | 'dateTo'
    >,
    month: number | null,
    year: number | null,
  ): ResolvedDates {
    const hasList = Array.isArray(dto.dates) && dto.dates.length > 0;
    const hasRange = dto.dateFrom !== undefined || dto.dateTo !== undefined;
    if (hasList === hasRange) {
      throw new BadRequestException(
        'Provide either dates, or both dateFrom and dateTo',
      );
    }

    let dates: Date[];
    let mode: 'LIST' | 'RANGE';
    if (hasList) {
      mode = 'LIST';
      dates = (dto.dates ?? []).map((key) => this.parseKey(key));
    } else {
      mode = 'RANGE';
      if (!dto.dateFrom || !dto.dateTo) {
        throw new BadRequestException('Both dateFrom and dateTo are required');
      }
      const from = this.parseKey(dto.dateFrom);
      const to = this.parseKey(dto.dateTo);
      if (to.getTime() < from.getTime()) {
        throw new BadRequestException('dateTo must be on or after dateFrom');
      }
      const span = (to.getTime() - from.getTime()) / MS_PER_DAY + 1;
      if (span > ATTENDANCE_REVIEW_MAX_DATES) {
        throw new BadRequestException(
          `The date range cannot exceed ${ATTENDANCE_REVIEW_MAX_DATES} days`,
        );
      }
      dates = eachAddisDateInclusive(from, to);
    }

    const sorted = sortedUnique(dates);
    const first = sorted[0];
    if (!first) {
      throw new BadRequestException('At least one date is required');
    }
    const targetMonth = month ?? first.getUTCMonth() + 1;
    const targetYear = year ?? first.getUTCFullYear();
    const prefix = `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
    for (const date of sorted) {
      if (!toKey(date).startsWith(prefix)) {
        throw new BadRequestException(
          `Date ${toKey(date)} is outside the attendance month ${prefix}`,
        );
      }
    }
    return { dates: sorted, mode, month: targetMonth, year: targetYear };
  }

  private uniqueMonths(months: MonthKey[]): MonthKey[] {
    return [
      ...new Map(
        months.map((m) => [`${m.year}-${m.month}`, m] as const),
      ).values(),
    ];
  }

  /**
   * The month must have an attendance import that is still open for edits
   * (PENDING_REVIEW, REVIEWED or UNLOCKED).
   */
  private async assertMonthOpen(
    companyId: string,
    month: number,
    year: number,
  ): Promise<void> {
    if (
      !Number.isInteger(month) ||
      month < 1 ||
      month > 12 ||
      !Number.isInteger(year) ||
      year < MIN_YEAR ||
      year > MAX_YEAR
    ) {
      throw new BadRequestException('Invalid month or year');
    }
    const approval = await this.prisma.attendanceMonthlyApproval.findUnique({
      where: { companyId_month_year: { companyId, month, year } },
      select: { status: true },
    });
    if (!approval) {
      throw new BadRequestException(
        'No attendance has been imported for this month',
      );
    }
    if (approval.status === AttendanceMonthStatus.APPROVED) {
      throw new BadRequestException('Unlock the month to record changes');
    }
    if (!OPEN_MONTH_STATUSES.has(approval.status)) {
      throw new BadRequestException('This attendance month is not open');
    }
  }

  private async assertMonthsOpen(
    companyId: string,
    months: MonthKey[],
  ): Promise<void> {
    for (const { month, year } of this.uniqueMonths(months)) {
      await this.assertMonthOpen(companyId, month, year);
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Payroll, recalculation, audit, notifications
  // ────────────────────────────────────────────────────────────────────────

  /** Marks payroll runs stale for locked months; true when any month was locked. */
  private async flagPayroll(
    companyId: string,
    months: MonthKey[],
  ): Promise<boolean> {
    let locked = false;
    for (const { month, year } of this.uniqueMonths(months)) {
      if (await isPayrollMonthLocked(this.prisma, companyId, month, year)) {
        await markPayrollAttendanceSnapshotStale(
          this.prisma,
          companyId,
          month,
          year,
        );
        locked = true;
      }
    }
    return locked;
  }

  /** Recalculates attendance per employee; failures become warnings. */
  private async recalculate(
    companyId: string,
    employeeIds: string[],
    months: MonthKey[],
    numberOf: ReadonlyMap<string, string>,
    warnings: string[],
  ): Promise<void> {
    for (const employeeId of employeeIds) {
      for (const { month, year } of this.uniqueMonths(months)) {
        try {
          await this.attendanceService.recalculateEmployeeMonth(
            employeeId,
            companyId,
            month,
            year,
          );
        } catch (error: unknown) {
          const label = numberOf.get(employeeId) ?? employeeId;
          this.logger.error(
            `Attendance recalculation failed for ${label} (${month}/${year}): ${errorMessage(error)}`,
          );
          warnings.push(
            `Attendance recalculation failed for ${label} (${month}/${year}); recalculate the month manually`,
          );
        }
      }
    }
  }

  private createdDetails(
    dto: CreateAttendanceReviewRecordsDto,
  ): Prisma.InputJsonObject {
    const details: Record<string, Prisma.InputJsonValue> = {};
    if (dto.type === 'LEAVE' && dto.leaveType) {
      details.leaveType = dto.leaveType;
      details.dayPortion = dto.dayPortion ?? 'FULL';
    }
    if (dto.type === 'FIELD_MOVEMENT' && dto.fieldMovementReason) {
      details.fieldMovementReason = dto.fieldMovementReason;
      if (dto.destination) {
        details.destination = dto.destination;
      }
    }
    if (dto.type === 'SITE_ASSIGNMENT') {
      if (dto.siteName) {
        details.siteName = dto.siteName;
      }
      if (dto.projectName) {
        details.projectName = dto.projectName;
      }
      if (dto.projectId) {
        details.projectId = dto.projectId;
      }
    }
    return details;
  }

  /**
   * Writes the attendance-review audit entry (always) so `source:
   * attendance_review` is recorded even for self-filed or non-on-behalf cases.
   */
  private async auditRecord(
    action: string,
    input: {
      companyId: string;
      actorUserId: string;
      record: AttendanceReviewCreatedRecord;
      reason: string;
      before?: Prisma.InputJsonObject;
      afterExtra?: Prisma.InputJsonObject;
    },
  ): Promise<void> {
    const { record } = input;
    const target = AUDIT_TARGET[record.type];
    const isRemove = action === AUDIT_ACTION_REMOVE;
    try {
      await this.auditService.create({
        userId: input.actorUserId,
        companyId: input.companyId,
        module: target.module,
        action,
        recordType: target.recordType,
        recordId: record.recordId,
        recordReference: record.requestNumber ?? undefined,
        beforeValue: input.before,
        afterValue: isRemove
          ? { source: SOURCE_LABEL, removed: true, reason: input.reason }
          : {
              source: SOURCE_LABEL,
              type: record.type,
              onBehalfOf: record.employeeId,
              employeeNumber: record.employeeNumber,
              dates: record.dates,
              reason: input.reason,
              ...(input.afterExtra ?? {}),
            },
      });
    } catch (error: unknown) {
      this.logger.warn(
        `Attendance review audit failed for ${record.type} ${record.recordId}: ${errorMessage(error)}`,
      );
    }
  }

  private async recordOnBehalf(
    companyId: string,
    actorUserId: string,
    record: AttendanceReviewCreatedRecord,
  ): Promise<void> {
    try {
      await this.onBehalfService.recordOnBehalfCreate({
        moduleCode: ON_BEHALF_MODULE[record.type],
        companyId,
        actorUserId,
        employeeId: record.employeeId,
        recordId: record.recordId,
        recordReference: record.requestNumber ?? undefined,
        autoApproveTier: false,
        source: SOURCE_LABEL,
      });
    } catch (error: unknown) {
      this.logger.warn(
        `On-behalf audit failed for ${record.type} ${record.recordId}: ${errorMessage(error)}`,
      );
    }
  }

  /** One informational notification per employee, merging all of their records. */
  private async notifyPerEmployee(input: {
    companyId: string;
    actorUserId: string;
    eventType: string;
    records: AttendanceReviewCreatedRecord[];
    reason: string;
    verb: 'recorded' | 'updated' | 'removed';
  }): Promise<void> {
    const byEmployee = new Map<string, AttendanceReviewCreatedRecord[]>();
    for (const record of input.records) {
      const list = byEmployee.get(record.employeeId) ?? [];
      list.push(record);
      byEmployee.set(record.employeeId, list);
    }

    for (const [employeeId, records] of byEmployee) {
      if (employeeId === input.actorUserId) {
        continue;
      }
      const first = records[0];
      if (!first) {
        continue;
      }
      const dates = records.flatMap((record) => record.dates);
      const months = monthsOfKeys(dates);
      const month = months[0];
      const types = [...new Set(records.map((record) => TYPE_LABEL[record.type]))];
      try {
        await this.notificationService.send(
          { companyId: input.companyId, userId: input.actorUserId },
          {
            recipientId: employeeId,
            eventType: input.eventType,
            channel: 'IN_APP',
            subject: `HR ${input.verb} ${types.join(' and ')} on your attendance`,
            body: `HR ${input.verb} ${types.join(' and ')} for ${formatDateRanges(dates)}: ${input.reason}`,
            link: month
              ? `/profile?tab=attendance&month=${month.month}&year=${month.year}`
              : '/profile?tab=attendance',
          },
        );
      } catch (error: unknown) {
        this.logger.warn(
          `Attendance review notification failed for ${first.employeeNumber}: ${errorMessage(error)}`,
        );
      }
    }
  }
}

/** Attendance daily log fields needed to decide if a field movement fits. */
interface FieldMovementDayLog {
  id: string;
  dayStatus: string;
  flag: string;
}
