import {
  BadRequestException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  ApprovalRequestStatus,
  FolderContextType,
  Gender,
  LeaveRequestStatus,
  LeaveType,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { activeOnly } from '../../../../shared/prisma/soft-delete.util';
import {
  canViewThroughTeam,
  resolveTeamScopedEmployeeIds,
  teamScopeWhere,
} from '../../../../shared/org/team-scope.util';
import { assertWithinEmploymentWindow, datesInRange } from '../../../../shared/employment/employment-guard.util';
import { PermissionService } from '../../../../shared/permissions/permission.service';
import {
  ALLOWED_UPLOAD_MIME_TYPES,
  STORAGE_BUCKETS,
  STORAGE_SERVICE,
} from '../../../../shared/storage/storage.constants';
import type { IStorageService } from '../../../../shared/storage/storage.interface';
import {
  buildPaginatedResult,
  buildPrismaPagination,
  PaginatedResult,
} from '../../../../shared/utils/pagination.util';
import { ApprovalDecisionRegistry } from '../../../approvals/application/services/approval-decision-registry.service';
import { ApprovalsService } from '../../../approvals/application/services/approvals.service';
import type {
  ApprovalDecisionListener,
  ApprovalFinalDecision,
} from '../../../approvals/application/ports/approval-decision.listener';
import { HrApprovalChainService } from '../../../hr-shared/application/services/hr-approval-chain.service';
import { OnBehalfService } from '../../../on-behalf/on-behalf.service';
import { DayCoverageService } from '../../../hr-shared/application/services/day-coverage.service';
import {
  dateKey as coverDateKey,
  eachDay,
} from '../../../hr-shared/application/utils/day-coverage.util';
import { AttendanceService } from '../../../attendance/application/services/attendance.service';
import { monthsTouchedByRange } from '../../../site-assignment/application/utils/site-assignment.util';
import { WorkScheduleService } from '../../../work-schedule/application/services/work-schedule.service';
import { formatDateOnly } from '../../../work-schedule/application/services/work-schedule.dates';
import {
  LeavePeriodInputDto,
  ListLeaveRequestsDto,
  SubmitLeaveRequestDto,
  UpdateLeaveRequestDto,
} from '../dtos/leave.dtos';
import type {
  AttendanceReviewBalanceImpact,
  AttendanceReviewBalanceSnapshot,
  AttendanceReviewBalanceYearImpact,
  AttendanceReviewDayPortion,
  AttendanceReviewLeaveResult,
  CancelApprovedFromAttendanceReviewInput,
  CreateApprovedFromAttendanceReviewInput,
  PreviewAttendanceReviewBalanceInput,
  UpdateApprovedFromAttendanceReviewInput,
  UpdateApprovedFromAttendanceReviewResult,
} from '../dtos/leave-attendance-review.types';
import { LeaveBalanceService } from './leave-balance.service';
import { LeaveLedgerService } from '../../../leave-policy/application/services/leave-ledger.service';
import {
  leaveTypeAffectsBalance,
  resolveBalanceLeaveType,
} from './leave-balance-rules';

export {
  DEDUCTS_FROM_ANNUAL,
  leaveTypeAffectsBalance,
  resolveBalanceLeaveType,
} from './leave-balance-rules';

/** `leave_request.source` value for leave recorded by HR from an attendance review. */
const ATTENDANCE_REVIEW_SOURCE = 'ATTENDANCE_REVIEW';

type UploadedFile = {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
};

const USER_SELECT = {
  id: true,
  firstName: true,
  middleName: true,
  lastName: true,
  email: true,
  chineseName: true,
  /** Badge / HR employee number (User.employeeId). Mapped to employeeCode in responses. */
  employeeId: true,
  gender: true,
} as const;

/**
 * Maps a Prisma user select to the LeaveUserSummary shape (employeeId → employeeCode).
 */
function mapLeaveUser(
  user: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!user) {
    return null;
  }
  const { employeeId: employeeCode, ...rest } = user;
  return {
    ...rest,
    employeeCode:
      typeof employeeCode === 'string' && employeeCode.trim().length > 0
        ? employeeCode
        : null,
  };
}

const DOCUMENT_SELECT = {
  id: true,
  name: true,
  fileType: true,
  fileSizeBytes: true,
  createdAt: true,
} as const;

const LEAVE_DETAIL_INCLUDE = {
  employee: { select: USER_SELECT },
  creator: { select: USER_SELECT },
  documents: {
    include: { document: { select: DOCUMENT_SELECT } },
    orderBy: { createdAt: 'asc' as const },
  },
  periods: { orderBy: { startDate: 'asc' as const } },
  approvalRequest: {
    include: {
      category: {
        select: { id: true, code: true, name: true, icon: true },
      },
      tiers: {
        include: { approver: { select: USER_SELECT } },
        orderBy: { tierOrder: 'asc' as const },
      },
    },
  },
} as const;

/**
 * Leave request lifecycle - owns leave data; delegates tier workflow to ApprovalsService.
 * Leave day counts come from WorkScheduleService - the canonical source of
 * working days, half days, weekends, and public holidays. Do not hardcode
 * those rules in this service.
 */
@Injectable()
export class LeaveService
  implements ApprovalDecisionListener, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(LeaveService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly approvalsService: ApprovalsService,
    private readonly leaveBalanceService: LeaveBalanceService,
    private readonly hrApprovalChain: HrApprovalChainService,
    private readonly decisionRegistry: ApprovalDecisionRegistry,
    private readonly permissionService: PermissionService,
    private readonly workScheduleService: WorkScheduleService,
    private readonly onBehalfService: OnBehalfService,
    @Inject(forwardRef(() => AttendanceService))
    private readonly attendanceService: AttendanceService,
    @Inject(STORAGE_SERVICE)
    private readonly storage: IStorageService,
    private readonly dayCoverage: DayCoverageService,
    private readonly leaveLedger: LeaveLedgerService,
  ) {}
   
  onModuleInit(): void {
    this.decisionRegistry.register(this);
  }

  onModuleDestroy(): void {
    this.decisionRegistry.unregister(this);
  }

  /**
   * Creates a leave request, reserves balance, and opens an approval workflow.
   * Heavy reads (org chain, balance) run before any transaction / approval write.
   */
  async submitRequest(
    dto: SubmitLeaveRequestDto,
    companyId: string,
    userId: string,
    files: UploadedFile[] = [],
  ): Promise<unknown> {
    const employeeId = await this.onBehalfService.resolveHrProcessSubjectId(
      userId,
      companyId,
      dto.onBehalfOfEmployeeId,
    );
    return this.submitLeaveForEmployee(
      employeeId,
      dto,
      companyId,
      userId,
      files,
    );
  }

  /**
   * Submits a leave request on behalf of an employee (HR import / proxy).
   * Uses employeeId for ownership and approval-chain subject; actorUserId for audit fields.
   */
  async submitOnBehalf(
    employeeId: string,
    dto: SubmitLeaveRequestDto,
    companyId: string,
    actorUserId: string,
  ): Promise<unknown> {
    const employee = await this.prisma.user.findFirst({
      where: activeOnly({ id: employeeId, companyId }),
      select: { id: true },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found');
    }
    return this.submitLeaveForEmployee(
      employeeId,
      dto,
      companyId,
      actorUserId,
      [],
    );
  }

  /**
   * Shared leave submit path for self-service and on-behalf flows.
   */
  private async submitLeaveForEmployee(
    employeeId: string,
    dto: SubmitLeaveRequestDto,
    companyId: string,
    actorUserId: string,
    files: UploadedFile[] = [],
  ): Promise<unknown> {
    await this.assertOnBehalfLeaveSubmitScope(
      actorUserId,
      employeeId,
      companyId,
    );

    await this.assertLeaveTypeEligibility({
      employeeId,
      companyId,
      leaveType: dto.leaveType,
      hasFiles: files.length > 0,
      warnOnlySickCertificate: false,
    });

    const resolved = await this.workScheduleService.calculateLeaveDays(
      employeeId,
      companyId,
      this.resolvePeriodInputs(dto),
    );
    const startDate = resolved.startDate;
    const endDate = resolved.endDate;
    const days = resolved.days;
    await assertWithinEmploymentWindow(this.prisma, employeeId, datesInRange(startDate, endDate));
    // Charge each working day to the leave year that contains it (split on anniversary).
    const yearCharges = await this.leaveBalanceService.chargeDaysByLeaveYear(
      employeeId,
      companyId,
      resolved.breakdown,
    );

    // A leave day must not already be covered by leave, a site assignment,
    // work from home, a field movement or attendance scans (approved or requested).
    // Half-day leave: the other half may be another half-day leave or scans.
    const halfDayKeys = new Set<string>();
    for (const period of resolved.periodRows) {
      if (period.dayPortion !== 'FULL') {
        for (const day of eachDay(period.startDate, period.endDate)) {
          halfDayKeys.add(coverDateKey(day.date));
        }
      }
    }
    const leaveDays = resolved.breakdown
      .filter((day) => day.weight > 0)
      .map((day) => ({ date: day.date, halfDay: halfDayKeys.has(coverDateKey(day.date)) }));
    // Attendance is imported after month-end — never hard-block leave create on scans.
    await this.dayCoverage.assertUncovered(
      companyId,
      employeeId,
      leaveDays.filter((day) => !day.halfDay),
      ['LEAVE', 'SITE_ASSIGNMENT', 'WORK_FROM_HOME', 'FIELD_MOVEMENT'],
    );
    await this.dayCoverage.assertUncovered(
      companyId,
      employeeId,
      leaveDays.filter((day) => day.halfDay),
      ['SITE_ASSIGNMENT', 'WORK_FROM_HOME', 'FIELD_MOVEMENT'],
    );

    // Step 1 - resolve chain for the leave owner (not necessarily the actor)
    // Leave: Reports to → HR Manager (no General Manager tier)
    const resolvedTiers = await this.hrApprovalChain.buildOrgApprovalChain(
      employeeId,
      companyId,
      false,
    );

    // Step 2–3 - balance ensure + check (skipped for unpaid leave)
    if (leaveTypeAffectsBalance(dto.leaveType)) {
      for (const charge of yearCharges) {
        await this.leaveBalanceService.ensureBalance(
          employeeId,
          charge.year.label,
          companyId,
        );
      }
      await this.leaveBalanceService.assertSufficientBalanceForCharges(
        employeeId,
        companyId,
        dto.leaveType,
        yearCharges,
      );
    }

    const title = `${this.formatLeaveType(dto.leaveType)} leave - ${formatDateOnly(startDate)} to ${formatDateOnly(endDate)}`;
    const now = new Date();
    const leaveId = randomUUID();

    // HR+ / Discipline Lead with no remaining tiers - auto-approve (no self-approval).
    if (resolvedTiers.length === 0) {
      const requestNumber = await this.nextLeaveRequestNumber();
      await this.prisma.leaveRequest.create({
        data: {
          id: leaveId,
          companyId,
          requestNumber,
          employeeId,
          leaveType: dto.leaveType,
          startDate,
          endDate,
          days: new Prisma.Decimal(days),
          reason: dto.reason?.trim() || null,
          status: LeaveRequestStatus.APPROVED,
          submittedAt: now,
          completedAt: now,
          createdBy: actorUserId,
          updatedBy: actorUserId,
          periods: {
            create: resolved.periodRows.map((period) => ({
              id: randomUUID(),
              startDate: period.startDate,
              endDate: period.endDate,
              days: new Prisma.Decimal(period.days),
              dayPortion: period.dayPortion,
            })),
          },
        },
      });

      if (files.length > 0) {
        await this.attachFiles(leaveId, companyId, actorUserId, files);
      }

      await this.leaveLedger.recordLeaveUsed(leaveId);

      this.logger.log(
        `Leave request ${requestNumber} auto-approved (no further tiers)`,
      );

      await this.onBehalfService.recordOnBehalfCreate({
        moduleCode: 'LEAVE_REQUEST',
        companyId,
        actorUserId,
        employeeId,
        recordId: leaveId,
        recordReference: requestNumber,
        autoApproveTier: dto.autoApproveTier,
      });

      // Mirror site-assignment auto-approve: sync attendance daily logs to LEAVE.
      await this.recalculateAttendanceForLeavePeriods(
        companyId,
        employeeId,
        resolved.periodRows,
      );

      return this.fetchLeaveDetail(leaveId, companyId);
    }

    // Step 4 - approval write only (requestedBy = leave owner / chain subject)
    const approval = (await this.approvalsService.submitRequest(
      {
        categoryCode: 'LEAVE_REQUEST',
        title,
        formData: {
          leaveType: dto.leaveType,
          startDate: formatDateOnly(startDate),
          endDate: formatDateOnly(endDate),
          days,
          periods: resolved.periodRows.map((period) => ({
            startDate: formatDateOnly(period.startDate),
            endDate: formatDateOnly(period.endDate),
            days: period.days,
            dayPortion: period.dayPortion,
          })),
          reason: dto.reason ?? null,
        },
      },
      companyId,
      employeeId,
      {
        resolvedTiers: {
          ruleName: 'Leave org chain',
          tiers: resolvedTiers,
        },
        createdByUserId: actorUserId,
      },
    )) as { id: string; requestNumber: string };

    try {
      await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          await tx.leaveRequest.create({
            data: {
              id: leaveId,
              companyId,
              requestNumber: approval.requestNumber,
              employeeId,
              leaveType: dto.leaveType,
              startDate,
              endDate,
              days: new Prisma.Decimal(days),
              reason: dto.reason?.trim() || null,
              status: LeaveRequestStatus.SUBMITTED,
              approvalRequestId: approval.id,
              submittedAt: now,
              createdBy: actorUserId,
              updatedBy: actorUserId,
              periods: {
                create: resolved.periodRows.map((period) => ({
                  id: randomUUID(),
                  startDate: period.startDate,
                  endDate: period.endDate,
                  days: new Prisma.Decimal(period.days),
                  dayPortion: period.dayPortion,
                })),
              },
            },
          });
        },
        { maxWait: 10_000, timeout: 30_000 },
      );

      if (files.length > 0) {
        await this.attachFiles(leaveId, companyId, actorUserId, files);
      }

      for (const charge of yearCharges) {
        await this.leaveBalanceService.adjustBalance(
          employeeId,
          dto.leaveType,
          charge.year.label,
          'pending',
          charge.days,
          companyId,
        );
      }
    } catch (error: unknown) {
      this.logger.error(
        `Leave create failed after approval ${approval.id}; cancelling approval`,
        error instanceof Error ? error.message : String(error),
      );
      await this.prisma.approvalRequest.update({
        where: { id: approval.id },
        data: {
          status: ApprovalRequestStatus.CANCELLED,
          updatedBy: actorUserId,
          completedAt: now,
        },
      });
      throw error;
    }

    await this.onBehalfService.recordOnBehalfCreate({
      moduleCode: 'LEAVE_REQUEST',
      companyId,
      actorUserId,
      employeeId,
      recordId: leaveId,
      recordReference: approval.requestNumber,
      autoApproveTier: dto.autoApproveTier,
    });
    await this.onBehalfService.applyAutoApprove({
      moduleCode: 'LEAVE_REQUEST',
      companyId,
      actorUserId,
      employeeId,
      approvalRequestId: approval.id,
      autoApproveTier: dto.autoApproveTier === true,
    });

    return this.fetchLeaveDetail(leaveId, companyId);
  }

  /**
   * Cancels a DRAFT, SUBMITTED, or IN_REVIEW leave request (owner or HR), or
   * an APPROVED one (HR only - reverses its USED ledger entry and recalculates
   * attendance).
   */
  async cancelRequest(
    id: string,
    companyId: string,
    userId: string,
  ): Promise<unknown> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ id, companyId }),
      include: {
        periods: {
          select: { startDate: true, endDate: true, days: true },
          orderBy: { startDate: 'asc' },
        },
      },
    });
    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }
    await this.assertCanManageLeaveRequest(leave.employeeId, companyId, userId);
    const isApproved = leave.status === LeaveRequestStatus.APPROVED;
    if (isApproved) {
      const isHr = await this.permissionService.hasPermission(
        userId,
        companyId,
        'leave',
        'manage',
      );
      if (!isHr) {
        throw new ForbiddenException(
          'Only HR can cancel an approved leave request',
        );
      }
    } else if (
      leave.status !== LeaveRequestStatus.DRAFT &&
      leave.status !== LeaveRequestStatus.SUBMITTED &&
      leave.status !== LeaveRequestStatus.IN_REVIEW
    ) {
      throw new BadRequestException(
        'Only draft, submitted, in-review or approved leave requests can be cancelled',
      );
    }

    const previousStatus = leave.status;
    const now = new Date();
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.leaveRequest.update({
        where: { id: leave.id },
        data: {
          status: LeaveRequestStatus.CANCELLED,
          completedAt: now,
          updatedBy: userId,
        },
      });

      if (leave.approvalRequestId) {
        await tx.approvalRequest.update({
          where: { id: leave.approvalRequestId },
          data: {
            status: ApprovalRequestStatus.CANCELLED,
            completedAt: now,
            updatedBy: userId,
          },
        });
      }
    });

    if (
      previousStatus === LeaveRequestStatus.SUBMITTED ||
      previousStatus === LeaveRequestStatus.IN_REVIEW
    ) {
      await this.leaveBalanceService.adjustPendingForLeavePeriods(
        leave.employeeId,
        companyId,
        leave.leaveType,
        leave.periods.map((period) => ({
          startDate: period.startDate,
          endDate: period.endDate,
          days: Number(period.days),
        })),
        -1,
        leave.startDate ?? now,
        Number(leave.days ?? 0),
      );
      // A first-tier approval stops covering the days once the request is cancelled.
      await this.recalculateAttendanceForLeavePeriods(
        companyId,
        leave.employeeId,
        leave.periods,
      );
    }
    if (isApproved) {
      await this.leaveLedger.reverseLeaveUsed(leave.id, userId);
      await this.recalculateAttendanceForLeavePeriods(
        companyId,
        leave.employeeId,
        leave.periods,
      );
    }

    return this.getRequest(id, companyId, userId);
  }

  /**
   * Updates a DRAFT or RETURNED leave request.
   * Owner or HR (hr.view) may edit.
   */
  async updateRequest(
    id: string,
    dto: UpdateLeaveRequestDto,
    companyId: string,
    userId: string,
  ): Promise<unknown> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ id, companyId }),
    });
    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }
    await this.assertCanManageLeaveRequest(leave.employeeId, companyId, userId);
    if (
      leave.status !== LeaveRequestStatus.DRAFT &&
      leave.status !== LeaveRequestStatus.RETURNED
    ) {
      throw new ForbiddenException('This request can no longer be edited.');
    }

    const leaveType = dto.leaveType ?? leave.leaveType;
    const periodInputs = this.resolvePeriodInputs(dto, leave);
    const resolved = await this.workScheduleService.calculateLeaveDays(
      leave.employeeId,
      companyId,
      periodInputs,
    );

    const reason =
      dto.reason !== undefined ? dto.reason.trim() || null : leave.reason;

    await this.prisma.$transaction(async (tx) => {
      await tx.leaveRequestPeriod.deleteMany({
        where: { leaveRequestId: leave.id },
      });
      await tx.leaveRequest.update({
        where: { id: leave.id },
        data: {
          leaveType,
          startDate: resolved.startDate,
          endDate: resolved.endDate,
          days: new Prisma.Decimal(resolved.days),
          reason,
          updatedBy: userId,
          periods: {
            create: resolved.periodRows.map((period) => ({
              id: randomUUID(),
              startDate: period.startDate,
              endDate: period.endDate,
              days: new Prisma.Decimal(period.days),
              dayPortion: period.dayPortion,
            })),
          },
        },
      });
      if (leave.approvalRequestId) {
        // Keep the approval card in step with the edited leave.
        await tx.approvalRequest.update({
          where: { id: leave.approvalRequestId },
          data: {
            title: `${this.formatLeaveType(leaveType)} leave - ${formatDateOnly(resolved.startDate)} to ${formatDateOnly(resolved.endDate)}`,
            formData: {
              leaveType,
              startDate: formatDateOnly(resolved.startDate),
              endDate: formatDateOnly(resolved.endDate),
              days: resolved.days,
              periods: resolved.periodRows.map((period) => ({
                startDate: formatDateOnly(period.startDate),
                endDate: formatDateOnly(period.endDate),
                days: period.days,
                dayPortion: period.dayPortion,
              })),
              reason,
            },
            updatedBy: userId,
          },
        });
      }
    });

    return this.getRequest(id, companyId, userId);
  }

  /**
   * Soft-deletes a leave request (HR / full access only) and reverses balance impact.
   */
  async deleteRequest(
    id: string,
    companyId: string,
    userId: string,
  ): Promise<void> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ id, companyId }),
      include: {
        periods: {
          select: { startDate: true, endDate: true, days: true },
          orderBy: { startDate: 'asc' },
        },
      },
    });
    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }

    const isHrViewer = await this.permissionService.hasPermission(
      userId,
      companyId,
      'leave',
      'manage',
    );
    if (!isHrViewer) {
      throw new ForbiddenException(
        'Only HR can delete leave requests',
      );
    }

    const days = Number(leave.days ?? 0);
    const now = new Date();

    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.leaveRequest.update({
        where: { id: leave.id },
        data: {
          deletedAt: now,
          deletedBy: userId,
          updatedBy: userId,
        },
      });

      if (leave.approvalRequestId) {
        await tx.approvalRequest.update({
          where: { id: leave.approvalRequestId },
          data: {
            status: ApprovalRequestStatus.CANCELLED,
            completedAt: now,
            updatedBy: userId,
          },
        });
      }
    });

    if (
      leave.status === LeaveRequestStatus.SUBMITTED ||
      leave.status === LeaveRequestStatus.IN_REVIEW
    ) {
      await this.leaveBalanceService.adjustPendingForLeavePeriods(
        leave.employeeId,
        companyId,
        leave.leaveType,
        leave.periods.map((period) => ({
          startDate: period.startDate,
          endDate: period.endDate,
          days: Number(period.days),
        })),
        -1,
        leave.startDate ?? now,
        days,
      );
    } else if (leave.status === LeaveRequestStatus.APPROVED) {
      await this.leaveLedger.reverseLeaveUsed(leave.id, userId);
      await this.recalculateAttendanceForLeavePeriods(
        companyId,
        leave.employeeId,
        leave.periods,
      );
    }
  }

  /**
   * Records APPROVED leave on behalf of an employee from an HR attendance review.
   * No approval workflow, approver notification, on-behalf audit or attendance
   * recalculation happens here - the orchestrator owns those steps.
   */
  async createApprovedFromAttendanceReview(
    input: CreateApprovedFromAttendanceReviewInput,
  ): Promise<AttendanceReviewLeaveResult> {
    const employee = await this.prisma.user.findFirst({
      where: activeOnly({ id: input.employeeId, companyId: input.companyId }),
      select: { id: true },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found in this company');
    }
    return this.executeCreateApprovedFromAttendanceReview(input);
  }

  /**
   * Cancels an APPROVED leave that was recorded from an attendance review and
   * reverses its USED ledger entries. Attendance is not recalculated here.
   * The reason is logged (leave_request has no cancellation-reason column).
   */
  async cancelApprovedFromAttendanceReview(
    input: CancelApprovedFromAttendanceReviewInput,
  ): Promise<void> {
    const leave = await this.loadAttendanceReviewLeave(
      input.leaveId,
      input.companyId,
    );
    const now = new Date();
    // Status-guarded update so concurrent cancels cannot double-reverse.
    const updated = await this.prisma.leaveRequest.updateMany({
      where: {
        id: leave.id,
        companyId: input.companyId,
        status: LeaveRequestStatus.APPROVED,
        source: ATTENDANCE_REVIEW_SOURCE,
        deletedAt: null,
      },
      data: {
        status: LeaveRequestStatus.CANCELLED,
        completedAt: now,
        updatedBy: input.actorUserId,
      },
    });
    if (updated.count === 0) {
      throw new BadRequestException(
        'Leave request is no longer approved and cannot be cancelled',
      );
    }
    await this.leaveLedger.reverseLeaveUsed(leave.id, input.actorUserId);
    this.logger.log(
      `Attendance-review leave ${leave.requestNumber} cancelled by ${input.actorUserId}: ${input.reason.trim()}`,
    );
  }

  /**
   * Edits an attendance-review leave. The ledger dedupes USED entries per leave
   * id, so the edit cancels the old leave (reversing its ledger) and records a
   * replacement leave with a new id. Existing attachments move to the
   * replacement. If the replacement cannot be created, the previous leave is
   * restored as a fresh APPROVED leave so the employee is never left uncovered.
   */
  async updateApprovedFromAttendanceReview(
    input: UpdateApprovedFromAttendanceReviewInput,
  ): Promise<UpdateApprovedFromAttendanceReviewResult> {
    const previous = await this.loadAttendanceReviewLeave(
      input.leaveId,
      input.companyId,
    );
    const newFiles = this.usableAttendanceReviewFiles(input.files);
    const existingDocuments = await this.prisma.leaveRequestDocument.count({
      where: { leaveRequestId: previous.id },
    });

    // Pre-flight checks that do not depend on the old leave being reversed.
    await this.assertLeaveTypeEligibility({
      employeeId: previous.employeeId,
      companyId: input.companyId,
      leaveType: input.leaveType,
      hasFiles: newFiles.length > 0 || existingDocuments > 0,
      warnOnlySickCertificate: input.warnOnlySickCertificate === true,
    });
    const plan = await this.buildAttendanceReviewPlan(
      previous.employeeId,
      input.companyId,
      input.dates,
      input.dayPortion,
    );
    this.assertAttendanceReviewFilesAllowed(newFiles);

    const balanceBefore = await this.attendanceReviewBalanceSnapshot(
      previous.employeeId,
      input.companyId,
      input.leaveType,
      plan.firstDate,
    );

    await this.cancelApprovedFromAttendanceReview({
      leaveId: previous.id,
      companyId: input.companyId,
      actorUserId: input.actorUserId,
      reason: `Edited: ${input.reason.trim()}`,
    });

    let created: AttendanceReviewLeaveResult;
    try {
      created = await this.executeCreateApprovedFromAttendanceReview(
        {
          employeeId: previous.employeeId,
          companyId: input.companyId,
          actorUserId: input.actorUserId,
          leaveType: input.leaveType,
          dates: input.dates,
          dayPortion: input.dayPortion,
          reason: input.reason,
          files: newFiles,
          warnOnlySickCertificate: input.warnOnlySickCertificate,
        },
        previous.id,
      );
    } catch (error: unknown) {
      await this.restoreCancelledAttendanceReviewLeave(
        previous,
        input.companyId,
        input.actorUserId,
      );
      throw error;
    }

    const balanceAfter = await this.attendanceReviewBalanceSnapshot(
      previous.employeeId,
      input.companyId,
      input.leaveType,
      plan.firstDate,
    );
    return {
      ...created,
      previousLeaveId: previous.id,
      balanceBefore,
      balanceAfter,
    };
  }

  /**
   * Previews how recording leave on the given dates would change the employee's
   * remaining balance (per leave year touched). Read-only.
   */
  async previewAttendanceReviewBalanceImpact(
    input: PreviewAttendanceReviewBalanceInput,
  ): Promise<AttendanceReviewBalanceImpact> {
    const plan = await this.buildAttendanceReviewPlan(
      input.employeeId,
      input.companyId,
      input.dates,
      input.dayPortion,
    );
    const balanceLeaveType = resolveBalanceLeaveType(input.leaveType);
    const affectsBalance = leaveTypeAffectsBalance(input.leaveType);
    const years: AttendanceReviewBalanceYearImpact[] = [];
    if (affectsBalance) {
      for (const charge of plan.yearCharges) {
        const balance = await this.leaveBalanceService.getLeaveBalance(
          input.employeeId,
          input.companyId,
          balanceLeaveType,
          charge.year.start,
        );
        years.push({
          year: balance.year,
          leaveYearStart: balance.leaveYearStart,
          leaveYearEnd: balance.leaveYearEnd,
          requestedDays: charge.days,
          remainingBefore: balance.remaining,
          remainingAfter:
            Math.round((balance.remaining - charge.days) * 10) / 10,
        });
      }
    }
    return {
      balanceLeaveType,
      affectsBalance,
      days: plan.resolved.days,
      years,
    };
  }

  /**
   * Gender / certificate rules shared by submit and attendance-review recording.
   * Returns warnings (only when the sick certificate rule is warn-only).
   */
  private async assertLeaveTypeEligibility(params: {
    employeeId: string;
    companyId: string;
    leaveType: LeaveType;
    hasFiles: boolean;
    warnOnlySickCertificate: boolean;
  }): Promise<string[]> {
    const warnings: string[] = [];
    const { leaveType } = params;
    if (
      leaveType !== LeaveType.MATERNITY &&
      leaveType !== LeaveType.PATERNITY &&
      leaveType !== LeaveType.SICK
    ) {
      return warnings;
    }
    const employee = await this.prisma.user.findFirst({
      where: {
        id: params.employeeId,
        companyId: params.companyId,
        deletedAt: null,
      },
      select: {
        gender: true,
        leavePolicyId: true,
        leavePolicy: {
          select: {
            rules: {
              where: { leaveType },
              select: { requiresReceipt: true },
              take: 1,
            },
          },
        },
      },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found in this company');
    }
    if (leaveType === LeaveType.MATERNITY && employee.gender !== Gender.FEMALE) {
      throw new BadRequestException(
        'Maternity leave is only available for female employees',
      );
    }
    if (leaveType === LeaveType.PATERNITY && employee.gender !== Gender.MALE) {
      throw new BadRequestException(
        'Paternity leave is only available for male employees',
      );
    }
    if (leaveType === LeaveType.SICK) {
      const requiresReceipt = Boolean(
        employee.leavePolicy?.rules[0]?.requiresReceipt,
      );
      if (requiresReceipt && !params.hasFiles) {
        const message = 'A medical certificate is required for sick leave';
        if (params.warnOnlySickCertificate) {
          warnings.push(message);
        } else {
          throw new BadRequestException(message);
        }
      }
    }
    return warnings;
  }

  /**
   * Validates dates, computes leave days (one single-day period per date),
   * checks the employment window and splits charges by leave year. No writes.
   */
  private async buildAttendanceReviewPlan(
    employeeId: string,
    companyId: string,
    dates: Date[],
    dayPortion: AttendanceReviewDayPortion,
  ): Promise<{
    resolved: Awaited<ReturnType<WorkScheduleService['calculateLeaveDays']>>;
    yearCharges: Awaited<
      ReturnType<LeaveBalanceService['chargeDaysByLeaveYear']>
    >;
    firstDate: Date;
  }> {
    if (!Array.isArray(dates) || dates.length === 0) {
      throw new BadRequestException('At least one date is required');
    }
    const keys = dates.map((date) => {
      if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
        throw new BadRequestException('Invalid leave date');
      }
      return formatDateOnly(date);
    });
    if (new Set(keys).size !== keys.length) {
      throw new BadRequestException('Duplicate leave dates are not allowed');
    }
    const sortedKeys = [...keys].sort();
    const resolved = await this.workScheduleService.calculateLeaveDays(
      employeeId,
      companyId,
      sortedKeys.map((key) => ({
        startDate: key,
        endDate: key,
        dayPortion,
      })),
    );
    if (!(resolved.days > 0)) {
      throw new BadRequestException(
        'The selected dates contain no chargeable leave days',
      );
    }
    const dateObjects = sortedKeys.map((key) => this.parseDateOnly(key));
    await assertWithinEmploymentWindow(this.prisma, employeeId, dateObjects);
    const yearCharges = await this.leaveBalanceService.chargeDaysByLeaveYear(
      employeeId,
      companyId,
      resolved.breakdown,
    );
    return { resolved, yearCharges, firstDate: dateObjects[0] };
  }

  /**
   * Creates the APPROVED attendance-review leave. `replacesLeaveId` is set by
   * edit so attachments move from the cancelled leave to the replacement.
   */
  private async executeCreateApprovedFromAttendanceReview(
    input: CreateApprovedFromAttendanceReviewInput,
    replacesLeaveId?: string,
  ): Promise<AttendanceReviewLeaveResult> {
    const files = this.usableAttendanceReviewFiles(input.files);
    this.assertAttendanceReviewFilesAllowed(files);

    let hasFiles = files.length > 0;
    if (!hasFiles && replacesLeaveId) {
      hasFiles =
        (await this.prisma.leaveRequestDocument.count({
          where: { leaveRequestId: replacesLeaveId },
        })) > 0;
    }
    const warnings = await this.assertLeaveTypeEligibility({
      employeeId: input.employeeId,
      companyId: input.companyId,
      leaveType: input.leaveType,
      hasFiles,
      warnOnlySickCertificate: input.warnOnlySickCertificate === true,
    });

    const { resolved, yearCharges } = await this.buildAttendanceReviewPlan(
      input.employeeId,
      input.companyId,
      input.dates,
      input.dayPortion,
    );

    // Day coverage mirrors submit: full days vs half days.
    const halfDayKeys = new Set<string>();
    for (const period of resolved.periodRows) {
      if (period.dayPortion !== 'FULL') {
        for (const day of eachDay(period.startDate, period.endDate)) {
          halfDayKeys.add(coverDateKey(day.date));
        }
      }
    }
    const leaveDays = resolved.breakdown
      .filter((day) => day.weight > 0)
      .map((day) => ({
        date: day.date,
        halfDay: halfDayKeys.has(coverDateKey(day.date)),
      }));
    await this.dayCoverage.assertUncovered(
      input.companyId,
      input.employeeId,
      leaveDays.filter((day) => !day.halfDay),
      ['LEAVE', 'SITE_ASSIGNMENT', 'WORK_FROM_HOME', 'FIELD_MOVEMENT'],
    );
    await this.dayCoverage.assertUncovered(
      input.companyId,
      input.employeeId,
      leaveDays.filter((day) => day.halfDay),
      ['SITE_ASSIGNMENT', 'WORK_FROM_HOME', 'FIELD_MOVEMENT'],
    );

    if (leaveTypeAffectsBalance(input.leaveType)) {
      for (const charge of yearCharges) {
        await this.leaveBalanceService.ensureBalance(
          input.employeeId,
          charge.year.label,
          input.companyId,
        );
      }
      await this.leaveBalanceService.assertSufficientBalanceForCharges(
        input.employeeId,
        input.companyId,
        input.leaveType,
        yearCharges,
      );
    }

    const persisted = await this.persistApprovedAttendanceReviewLeave({
      employeeId: input.employeeId,
      companyId: input.companyId,
      actorUserId: input.actorUserId,
      leaveType: input.leaveType,
      startDate: resolved.startDate,
      endDate: resolved.endDate,
      days: resolved.days,
      reason: input.reason.trim() || null,
      periodRows: resolved.periodRows,
      files,
      inheritDocumentsFromLeaveId: replacesLeaveId,
    });
    return {
      leaveId: persisted.leaveId,
      requestNumber: persisted.requestNumber,
      days: resolved.days,
      warnings,
    };
  }

  /**
   * Writes the leave (APPROVED, source ATTENDANCE_REVIEW, no approval request),
   * attaches files and records the USED ledger entries. If anything after the
   * row insert fails, the row is cancelled/soft-deleted and the ledger reversed.
   */
  private async persistApprovedAttendanceReviewLeave(params: {
    employeeId: string;
    companyId: string;
    actorUserId: string;
    leaveType: LeaveType;
    startDate: Date;
    endDate: Date;
    days: number;
    reason: string | null;
    periodRows: ReadonlyArray<{
      startDate: Date;
      endDate: Date;
      days: number;
      dayPortion: AttendanceReviewDayPortion;
    }>;
    files: UploadedFile[];
    inheritDocumentsFromLeaveId?: string;
  }): Promise<{ leaveId: string; requestNumber: string }> {
    const leaveId = randomUUID();
    const requestNumber = await this.nextLeaveRequestNumber();
    const now = new Date();
    await this.prisma.leaveRequest.create({
      data: {
        id: leaveId,
        companyId: params.companyId,
        requestNumber,
        employeeId: params.employeeId,
        leaveType: params.leaveType,
        startDate: params.startDate,
        endDate: params.endDate,
        days: new Prisma.Decimal(params.days),
        reason: params.reason,
        status: LeaveRequestStatus.APPROVED,
        source: ATTENDANCE_REVIEW_SOURCE,
        submittedAt: now,
        completedAt: now,
        createdBy: params.actorUserId,
        updatedBy: params.actorUserId,
        periods: {
          create: params.periodRows.map((period) => ({
            id: randomUUID(),
            startDate: period.startDate,
            endDate: period.endDate,
            days: new Prisma.Decimal(period.days),
            dayPortion: period.dayPortion,
          })),
        },
      },
    });

    try {
      if (params.inheritDocumentsFromLeaveId) {
        await this.moveLeaveDocuments(
          params.inheritDocumentsFromLeaveId,
          leaveId,
          params.companyId,
        );
      }
      if (params.files.length > 0) {
        await this.attachFiles(
          leaveId,
          params.companyId,
          params.actorUserId,
          params.files,
        );
      }
      await this.leaveLedger.recordLeaveUsed(leaveId);
    } catch (error: unknown) {
      this.logger.error(
        `Attendance-review leave ${requestNumber} failed after insert; rolling back`,
        error instanceof Error ? error.message : String(error),
      );
      await this.prisma.leaveRequest.update({
        where: { id: leaveId },
        data: {
          status: LeaveRequestStatus.CANCELLED,
          deletedAt: new Date(),
          deletedBy: params.actorUserId,
          updatedBy: params.actorUserId,
        },
      });
      await this.leaveLedger.reverseLeaveUsed(leaveId, params.actorUserId);
      if (params.inheritDocumentsFromLeaveId) {
        // Give inherited attachments back so the previous leave keeps them.
        await this.moveLeaveDocuments(
          leaveId,
          params.inheritDocumentsFromLeaveId,
          params.companyId,
        ).catch((moveError: unknown) => {
          this.logger.error(
            `Could not return attachments to leave ${params.inheritDocumentsFromLeaveId}`,
            moveError instanceof Error ? moveError.message : String(moveError),
          );
        });
      }
      throw error;
    }

    this.logger.log(`Attendance-review leave ${requestNumber} recorded`);
    return { leaveId, requestNumber };
  }

  /**
   * Moves attachments (and the attachment folder) from one leave to another.
   */
  private async moveLeaveDocuments(
    fromLeaveId: string,
    toLeaveId: string,
    companyId: string,
  ): Promise<void> {
    const from = await this.prisma.leaveRequest.findFirst({
      where: { id: fromLeaveId, companyId },
      select: { attachmentFolderId: true },
    });
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.leaveRequestDocument.updateMany({
        where: { leaveRequestId: fromLeaveId },
        data: { leaveRequestId: toLeaveId },
      });
      if (from?.attachmentFolderId) {
        await tx.leaveRequest.update({
          where: { id: toLeaveId },
          data: { attachmentFolderId: from.attachmentFolderId },
        });
      }
    });
  }

  /**
   * Recreates a just-cancelled attendance-review leave when its replacement
   * could not be created. Best effort: failures are logged, never thrown, so the
   * original error reaches the caller.
   */
  private async restoreCancelledAttendanceReviewLeave(
    previous: {
      id: string;
      employeeId: string;
      leaveType: LeaveType;
      startDate: Date | null;
      endDate: Date | null;
      days: Prisma.Decimal | null;
      reason: string | null;
      periods: Array<{
        startDate: Date;
        endDate: Date;
        days: Prisma.Decimal;
        dayPortion: AttendanceReviewDayPortion;
      }>;
    },
    companyId: string,
    actorUserId: string,
  ): Promise<void> {
    try {
      const startDate = previous.startDate ?? previous.periods[0]?.startDate;
      const endDate = previous.endDate ?? previous.periods[0]?.endDate;
      if (!startDate || !endDate) {
        throw new Error('Previous leave has no dates to restore');
      }
      await this.persistApprovedAttendanceReviewLeave({
        employeeId: previous.employeeId,
        companyId,
        actorUserId,
        leaveType: previous.leaveType,
        startDate,
        endDate,
        days: Number(previous.days ?? 0),
        reason: previous.reason,
        periodRows: previous.periods.map((period) => ({
          startDate: period.startDate,
          endDate: period.endDate,
          days: Number(period.days),
          dayPortion: period.dayPortion,
        })),
        files: [],
        inheritDocumentsFromLeaveId: previous.id,
      });
    } catch (restoreError: unknown) {
      this.logger.error(
        `Failed to restore attendance-review leave ${previous.id} after a failed edit`,
        restoreError instanceof Error
          ? restoreError.message
          : String(restoreError),
      );
    }
  }

  /**
   * Loads an APPROVED, ATTENDANCE_REVIEW-sourced leave for the company.
   */
  private async loadAttendanceReviewLeave(
    leaveId: string,
    companyId: string,
  ): Promise<{
    id: string;
    requestNumber: string;
    employeeId: string;
    leaveType: LeaveType;
    startDate: Date | null;
    endDate: Date | null;
    days: Prisma.Decimal | null;
    reason: string | null;
    periods: Array<{
      startDate: Date;
      endDate: Date;
      days: Prisma.Decimal;
      dayPortion: AttendanceReviewDayPortion;
    }>;
  }> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ id: leaveId, companyId }),
      select: {
        id: true,
        requestNumber: true,
        employeeId: true,
        leaveType: true,
        startDate: true,
        endDate: true,
        days: true,
        reason: true,
        status: true,
        source: true,
        periods: {
          select: {
            startDate: true,
            endDate: true,
            days: true,
            dayPortion: true,
          },
          orderBy: { startDate: 'asc' },
        },
      },
    });
    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }
    if (leave.source !== ATTENDANCE_REVIEW_SOURCE) {
      throw new BadRequestException(
        'Only leave recorded from an attendance review can be changed here',
      );
    }
    if (leave.status !== LeaveRequestStatus.APPROVED) {
      throw new BadRequestException('Only approved leave can be changed here');
    }
    return leave;
  }

  /** Drops empty file entries so they are neither validated nor stored. */
  private usableAttendanceReviewFiles(
    files: UploadedFile[] | undefined,
  ): UploadedFile[] {
    return (files ?? []).filter((file) => Boolean(file?.buffer?.length));
  }

  /** Rejects disallowed mime types before any row is written. */
  private assertAttendanceReviewFilesAllowed(files: UploadedFile[]): void {
    for (const file of files) {
      if (!ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)) {
        throw new BadRequestException(
          `File type not allowed: ${file.mimetype}`,
        );
      }
    }
  }

  /** Balance of the (balance-bucket) leave type for the leave year of `date`. */
  private async attendanceReviewBalanceSnapshot(
    employeeId: string,
    companyId: string,
    leaveType: LeaveType,
    date: Date,
  ): Promise<AttendanceReviewBalanceSnapshot | null> {
    if (!leaveTypeAffectsBalance(leaveType)) {
      return null;
    }
    const balanceLeaveType = resolveBalanceLeaveType(leaveType);
    const balance = await this.leaveBalanceService.getLeaveBalance(
      employeeId,
      companyId,
      balanceLeaveType,
      date,
    );
    return {
      leaveType: balance.leaveType,
      year: balance.year,
      leaveYearStart: balance.leaveYearStart,
      leaveYearEnd: balance.leaveYearEnd,
      entitled: balance.entitled,
      broughtForward: balance.broughtForward,
      used: balance.used,
      pending: balance.pending,
      remaining: balance.remaining,
    };
  }

  /**
   * Tightens on-behalf leave submit scope for department / discipline leaders
   * after eligibility checks (full-access roles bypass).
   */
  private async assertOnBehalfLeaveSubmitScope(
    actorUserId: string,
    employeeId: string,
    companyId: string,
  ): Promise<void> {
    if (actorUserId === employeeId) {
      return;
    }

    const primaryRole = await this.hrApprovalChain.getPrimaryRoleName(
      actorUserId,
      companyId,
    );
    const fullAccessRoles = new Set([
      'General Manager',
      'Managing Director',
      'HR Manager',
      'Local HR Manager',
      'System Administrator',
    ]);
    if (primaryRole !== null && fullAccessRoles.has(primaryRole)) {
      return;
    }

    if (primaryRole === 'Department Head') {
      const users = await this.prisma.user.findMany({
        where: {
          id: { in: [actorUserId, employeeId] },
          companyId,
          deletedAt: null,
        },
        select: { id: true, departmentId: true },
      });
      const initiator = users.find((user) => user.id === actorUserId);
      const target = users.find((user) => user.id === employeeId);
      if (
        !initiator?.departmentId ||
        !target?.departmentId ||
        initiator.departmentId !== target.departmentId
      ) {
        throw new ForbiddenException(
          'You may only submit leave on behalf of employees in your department',
        );
      }
      return;
    }

    if (primaryRole === 'Discipline Lead') {
      const ledDisciplines = await this.prisma.discipline.findMany({
        where: activeOnly({
          companyId,
          OR: [{ leaderId: actorUserId }, { localLeaderId: actorUserId }],
        }),
        select: { id: true },
      });
      const disciplineIds = ledDisciplines.map((discipline) => discipline.id);
      const target = await this.prisma.user.findFirst({
        where: activeOnly({ id: employeeId, companyId }),
        select: { engineeringDisciplineId: true },
      });
      if (
        !target?.engineeringDisciplineId ||
        !disciplineIds.includes(target.engineeringDisciplineId)
      ) {
        throw new ForbiddenException(
          'You may only submit leave on behalf of employees in your discipline',
        );
      }
    }
  }

  /**
   * Owner or HR may mutate a leave request (edit / cancel).
   */
  private async assertCanManageLeaveRequest(
    employeeId: string,
    companyId: string,
    userId: string,
  ): Promise<void> {
    if (employeeId === userId) {
      return;
    }
    const isHrViewer = await this.permissionService.hasPermission(
      userId,
      companyId,
      'leave',
      'manage',
    );
    if (!isHrViewer) {
      throw new ForbiddenException(
        'You do not have permission to modify this leave request',
      );
    }
  }

  /**
   * Fetches a leave request with employee and approval tier details.
   * HR viewers see any company request; others must be the employee or a tier approver.
   */
  async getRequest(
    id: string,
    companyId: string,
    userId: string,
  ): Promise<unknown> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ id, companyId }),
      include: LEAVE_DETAIL_INCLUDE,
    });
    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }

    await this.assertCanViewLeaveRequest(leave, companyId, userId);
    return this.mapLeaveWithBalance(leave, companyId);
  }

  /**
   * Loads leave detail + balance without permission checks (post-create return path).
   */
  private async fetchLeaveDetail(
    id: string,
    companyId: string,
  ): Promise<unknown> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ id, companyId }),
      include: LEAVE_DETAIL_INCLUDE,
    });
    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }
    return this.mapLeaveWithBalance(leave, companyId);
  }

  private async mapLeaveWithBalance(
    leave: {
      employeeId: string;
      leaveType: LeaveType;
      startDate: Date | null;
    } & Record<string, unknown>,
    companyId: string,
  ): Promise<Record<string, unknown>> {
    const mapped = this.mapLeave(leave);
    const year = await this.leaveBalanceService.yearLabelForDate(
      leave.employeeId,
      companyId,
      leave.startDate ?? new Date(),
    );
    const balances = (await this.leaveBalanceService.getBalance(
      leave.employeeId,
      year,
      companyId,
    )) as Array<Record<string, unknown>>;
    const balance = leaveTypeAffectsBalance(leave.leaveType)
      ? (balances.find(
          (row) =>
            row.leaveType === resolveBalanceLeaveType(leave.leaveType),
        ) ?? null)
      : null;

    const periodRows = Array.isArray(leave.periods)
      ? (leave.periods as Array<{
          startDate: Date;
          endDate: Date;
          dayPortion?: 'FULL' | 'MORNING' | 'AFTERNOON';
        }>)
      : [];
    const breakdown: Array<{
      date: string;
      type: string;
      holidayName?: string;
      weight: number;
    }> = [];
    for (const period of periodRows) {
      const dayPortion = period.dayPortion ?? 'FULL';
      const result = await this.workScheduleService.calculateWorkingDays(
        leave.employeeId,
        companyId,
        period.startDate,
        period.endDate,
        dayPortion,
      );
      const forceHalf =
        dayPortion === 'MORNING' || dayPortion === 'AFTERNOON';
      for (const row of result.breakdown) {
        const isCharged = row.weight > 0;
        breakdown.push({
          date: formatDateOnly(row.date),
          type: forceHalf && isCharged ? 'half' : row.type,
          holidayName: row.holidayName,
          weight: forceHalf && isCharged ? 0.5 : row.weight,
        });
      }
    }

    return {
      ...mapped,
      balance,
      breakdown,
    };
  }

  /**
   * Paginated leave requests. HR viewers see company-wide; others see own rows only.
   */
  async listRequests(
    filters: ListLeaveRequestsDto,
    companyId: string,
    userId: string,
  ): Promise<PaginatedResult<unknown>> {
    const page = filters.page ?? 1;
    const limit = filters.limit ?? 20;
    const { skip, take } = buildPrismaPagination(page, limit);
    const statuses = this.normalizeStatuses(filters.status);
    const isHrViewer = await this.permissionService.hasPermission(
      userId,
      companyId,
      'leave',
      'manage',
    );

    // Supervisors (anyone with reports) see their team's requests too.
    const teamScope = isHrViewer
      ? null
      : teamScopeWhere(
          userId,
          await resolveTeamScopedEmployeeIds(this.prisma, userId, companyId),
          filters.employeeId,
        );

    const where = activeOnly({
      companyId,
      ...(teamScope ? { AND: [teamScope] } : {}),
      ...(statuses ? { status: { in: statuses } } : {}),
      ...(filters.leaveType ? { leaveType: filters.leaveType } : {}),
      ...(isHrViewer && filters.employeeId
        ? { employeeId: filters.employeeId }
        : {}),
      ...(filters.dateFrom || filters.dateTo
        ? {
            startDate: {
              ...(filters.dateFrom
                ? { gte: this.parseDateOnly(filters.dateFrom) }
                : {}),
              ...(filters.dateTo
                ? { lte: this.parseDateOnly(filters.dateTo) }
                : {}),
            },
          }
        : {}),
      ...(filters.search?.trim()
        ? {
            OR: [
              {
                requestNumber: {
                  contains: filters.search.trim(),
                  mode: 'insensitive' as const,
                },
              },
              {
                reason: {
                  contains: filters.search.trim(),
                  mode: 'insensitive' as const,
                },
              },
            ],
          }
        : {}),
    });

    const [rows, total] = await Promise.all([
      this.prisma.leaveRequest.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        include: {
          employee: { select: USER_SELECT },
          // Period segments are required so profile history can show days
          // charged inside a selected contract window (anniversary splits).
          periods: { orderBy: { startDate: 'asc' as const } },
          approvalRequest: {
            select: { id: true, status: true, currentTier: true },
          },
        },
      }),
      this.prisma.leaveRequest.count({ where }),
    ]);

    return buildPaginatedResult(
      rows.map((row) => this.mapLeave(row)),
      total,
      page,
      limit,
    );
  }

  /**
   * Leave requests for the authenticated employee (always employee-scoped).
   */
  async getMyRequests(
    userId: string,
    companyId: string,
    filters: ListLeaveRequestsDto,
  ): Promise<PaginatedResult<unknown>> {
    return this.listRequests(
      { ...filters, employeeId: userId },
      companyId,
      userId,
    );
  }

  /**
   * Ensures the caller may read this leave request.
   */
  private async assertCanViewLeaveRequest(
    leave: {
      status: string;
      employeeId: string;
      createdBy?: string;
      approvalRequest?: {
        tiers?: Array<{ approverId: string }>;
      } | null;
    },
    companyId: string,
    userId: string,
  ): Promise<void> {
    const isHrViewer = await this.permissionService.hasPermission(
      userId,
      companyId,
      'leave',
      'manage',
    );
    if (isHrViewer) {
      return;
    }

    const isOwner = leave.employeeId === userId || leave.createdBy === userId;
    const isApprover =
      // Cancelled requests are hidden from the approval chain.
      leave.status !== 'CANCELLED' &&
      (leave.approvalRequest?.tiers?.some((tier) => tier.approverId === userId) ??
      false);

    if (
      !isOwner &&
      !isApprover &&
      !(await canViewThroughTeam(this.prisma, userId, companyId, leave))
    ) {
      throw new ForbiddenException(
        'You do not have access to this leave request',
      );
    }
  }

  /**
   * Called by the approval engine when a linked request reaches a terminal decision.
   */
  async onApprovalDecision(
    approvalRequestId: string,
    decision: ApprovalFinalDecision,
  ): Promise<void> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ approvalRequestId }),
      include: {
        periods: {
          select: { startDate: true, endDate: true, days: true },
          orderBy: { startDate: 'asc' },
        },
      },
    });
    if (!leave) {
      return;
    }

    if (
      leave.status === LeaveRequestStatus.APPROVED ||
      leave.status === LeaveRequestStatus.REJECTED ||
      leave.status === LeaveRequestStatus.CANCELLED
    ) {
      return;
    }

    const days = Number(leave.days ?? 0);
    const now = new Date();

    let nextStatus: LeaveRequestStatus;
    if (decision === 'APPROVED') {
      nextStatus = LeaveRequestStatus.APPROVED;
    } else if (decision === 'REJECTED') {
      nextStatus = LeaveRequestStatus.REJECTED;
    } else {
      nextStatus = LeaveRequestStatus.RETURNED;
    }

    await this.prisma.leaveRequest.update({
      where: { id: leave.id },
      data: {
        status: nextStatus,
        completedAt:
          decision === 'RETURNED' ? null : now,
        updatedBy: leave.employeeId,
      },
    });

    // Record USED first so a pending-release failure cannot leave approved
    // leave without ledger usage (anniversary-split requests were affected).
    if (decision === 'APPROVED') {
      await this.leaveLedger.recordLeaveUsed(leave.id);
    }

    // Release pending by leave-year segments (same split used when reserving).
    await this.leaveBalanceService.adjustPendingForLeavePeriods(
      leave.employeeId,
      leave.companyId,
      leave.leaveType,
      leave.periods.map((period) => ({
        startDate: period.startDate,
        endDate: period.endDate,
        days: Number(period.days),
      })),
      -1,
      leave.startDate ?? now,
      days,
    );

    await this.recalculateAttendanceForLeavePeriods(
      leave.companyId,
      leave.employeeId,
      leave.periods,
    );
  }

  /**
   * Recomputes imported attendance months touched by leave periods.
   */
  private async recalculateAttendanceForLeavePeriods(
    companyId: string,
    employeeId: string,
    periods: ReadonlyArray<{ startDate: Date; endDate: Date }>,
  ): Promise<void> {
    const seen = new Set<string>();
    for (const period of periods) {
      const months = monthsTouchedByRange(period.startDate, period.endDate);
      for (const { month, year } of months) {
        const key = `${year}-${month}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        await this.attendanceService.recalculateCompanyAttendanceMonth(
          companyId,
          month,
          year,
          employeeId,
        );
      }
    }
  }

  private async nextLeaveRequestNumber(): Promise<string> {
    const result = await this.prisma.$queryRawUnsafe<
      Array<{ nextval: bigint | number }>
    >(`SELECT nextval('leave_request_number_seq') as nextval`);
    const next = Number(result[0]?.nextval ?? 1);
    return `LR-${String(next).padStart(4, '0')}`;
  }

  private normalizeStatuses(
    status: LeaveRequestStatus | LeaveRequestStatus[] | string | undefined,
  ): LeaveRequestStatus[] | undefined {
    if (!status) {
      return undefined;
    }
    if (Array.isArray(status)) {
      return status.length > 0 ? status : undefined;
    }
    if (typeof status === 'string' && status.includes(',')) {
      return status
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as LeaveRequestStatus[];
    }
    return [status as LeaveRequestStatus];
  }

  private resolvePeriodInputs(
    dto: {
      periods?: LeavePeriodInputDto[];
      startDate?: string;
      endDate?: string;
    },
    existing?: { startDate: Date | null; endDate: Date | null },
  ): Array<{
    startDate: string;
    endDate: string;
    dayPortion?: 'FULL' | 'MORNING' | 'AFTERNOON';
  }> {
    if (dto.periods && dto.periods.length > 0) {
      return dto.periods.map((period) => ({
        startDate: period.startDate,
        endDate: period.endDate,
        dayPortion: period.dayPortion ?? 'FULL',
      }));
    }
    if (dto.startDate && dto.endDate) {
      return [{ startDate: dto.startDate, endDate: dto.endDate, dayPortion: 'FULL' }];
    }
    if (existing?.startDate && existing.endDate) {
      return [
        {
          startDate: formatDateOnly(existing.startDate),
          endDate: formatDateOnly(existing.endDate),
          dayPortion: 'FULL',
        },
      ];
    }
    throw new BadRequestException(
      'Provide periods, or startDate and endDate',
    );
  }

  private parseDateOnly(value: string): Date {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (!match) {
      throw new BadRequestException(`Invalid date: ${value}`);
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    return new Date(Date.UTC(year, month - 1, day));
  }

  private formatLeaveType(leaveType: LeaveType): string {
    return leaveType
      .split('_')
      .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
      .join(' ');
  }

  private mapLeave(row: Record<string, unknown>): Record<string, unknown> {
    const days = row.days;
    const documents = Array.isArray(row.documents)
      ? (row.documents as Array<{ document?: Record<string, unknown> }>)
          .map((link) => link.document)
          .filter((doc): doc is Record<string, unknown> => Boolean(doc))
      : [];
    const periods = Array.isArray(row.periods)
      ? (row.periods as Array<Record<string, unknown>>).map((period) => ({
          ...period,
          days:
            period.days instanceof Prisma.Decimal
              ? Number(period.days)
              : Number(period.days),
        }))
      : [];
    const approvalRequest = row.approvalRequest as
      | (Record<string, unknown> & {
          tiers?: Array<Record<string, unknown>>;
        })
      | null
      | undefined;
    const mappedApproval = approvalRequest
      ? {
          ...approvalRequest,
          tiers: Array.isArray(approvalRequest.tiers)
            ? approvalRequest.tiers.map((tier) => ({
                ...tier,
                approver: mapLeaveUser(
                  tier.approver as Record<string, unknown> | null | undefined,
                ),
              }))
            : approvalRequest.tiers,
        }
      : approvalRequest;
    return {
      ...row,
      days: days instanceof Prisma.Decimal ? Number(days) : Number(days ?? 0),
      documents,
      periods,
      ...(row.employee !== undefined
        ? {
            employee: mapLeaveUser(
              row.employee as Record<string, unknown> | null,
            ),
          }
        : {}),
      ...(row.creator !== undefined
        ? {
            creator: mapLeaveUser(
              row.creator as Record<string, unknown> | null,
            ),
          }
        : {}),
      ...(row.approvalRequest !== undefined
        ? { approvalRequest: mappedApproval }
        : {}),
    };
  }

  /**
   * Attaches one or more files to a leave request in any status (HR).
   * Reuses the same storage / LeaveRequestDocument path as submit.
   */
  async attachDocuments(
    leaveRequestId: string,
    companyId: string,
    userId: string,
    files: UploadedFile[],
  ): Promise<unknown> {
    if (!files?.length) {
      throw new BadRequestException('At least one file is required');
    }
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ id: leaveRequestId, companyId }),
      select: { id: true },
    });
    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }
    await this.attachFiles(leaveRequestId, companyId, userId, files);
    return this.getRequest(leaveRequestId, companyId, userId);
  }

  /**
   * Creates attachment folder (if needed) and uploads files to erp-hr.
   */
  private async attachFiles(
    leaveRequestId: string,
    companyId: string,
    userId: string,
    files: UploadedFile[],
  ): Promise<void> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: activeOnly({ id: leaveRequestId, companyId }),
      select: {
        id: true,
        requestNumber: true,
        attachmentFolderId: true,
      },
    });
    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }

    const folderId =
      leave.attachmentFolderId ??
      (await this.ensureLeaveAttachmentFolder(leave, companyId, userId));

    for (const file of files) {
      if (!file?.buffer?.length) {
        continue;
      }
      if (!ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)) {
        throw new BadRequestException(
          `File type not allowed: ${file.mimetype}`,
        );
      }

      const documentId = randomUUID();
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      const fileKey = `${companyId}/hr/leave/${leaveRequestId}/attachments/${documentId}_${safeName}`;

      await this.storage.upload({
        bucket: STORAGE_BUCKETS.HR,
        key: fileKey,
        body: file.buffer,
        contentType: file.mimetype,
        contentLength: file.size,
      });

      await this.prisma.$transaction(async (tx) => {
        await tx.document.create({
          data: {
            id: documentId,
            companyId,
            folderId,
            name: file.originalname,
            fileKey,
            fileType: file.mimetype,
            fileSizeBytes: file.size,
            version: 1,
            isCurrent: true,
            createdBy: userId,
            updatedBy: userId,
          },
        });
        await tx.documentVersion.create({
          data: {
            documentId,
            uploadedBy: userId,
            versionNumber: 1,
            fileKey,
            fileSizeBytes: file.size,
          },
        });
        await tx.leaveRequestDocument.create({
          data: {
            id: randomUUID(),
            leaveRequestId,
            documentId,
          },
        });
      });
    }
  }

  private async ensureLeaveAttachmentFolder(
    leave: { id: string; requestNumber: string; attachmentFolderId: string | null },
    companyId: string,
    userId: string,
  ): Promise<string> {
    if (leave.attachmentFolderId) {
      return leave.attachmentFolderId;
    }

    const folderId = randomUUID();
    await this.prisma.$transaction(async (tx) => {
      await tx.documentFolder.create({
        data: {
          id: folderId,
          companyId,
          name: `Leave ${leave.requestNumber}`,
          path: `/hr/leave/${leave.requestNumber}`,
          contextType: FolderContextType.LEAVE,
          contextId: leave.id,
          isSystem: false,
          createdBy: userId,
          updatedBy: userId,
        },
      });
      await tx.leaveRequest.update({
        where: { id: leave.id },
        data: {
          attachmentFolderId: folderId,
          updatedBy: userId,
        },
      });
    });

    return folderId;
  }
}
