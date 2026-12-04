import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { AttendanceRecalcJob } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { NotificationService } from '../../../notifications/application/services/notification.service';
import { PAYROLL_LOCKED_RUN_STATUSES } from '../utils/attendance-recalc-policy.util';
import { AttendanceService } from './attendance.service';

/** A job that has not reported progress for this long is treated as abandoned (e.g. server restart). */
export const RECALC_JOB_STALE_AFTER_MS = 30 * 60 * 1000;
/** Longest error text stored on a job row. */
const MAX_ERROR_LENGTH = 1000;
/** How long a job waits for another job to finish the same company month. */
export const RECALC_MONTH_LOCK_MAX_WAIT_MS = 10 * 60 * 1000;
/** Poll interval while another job holds the month lock. */
export const RECALC_MONTH_LOCK_RETRY_MS = 250;
/** In-app notification event types sent to the user who started a job. */
export const ATTENDANCE_RECALC_COMPLETED_EVENT = 'ATTENDANCE_RECALC_COMPLETED';
export const ATTENDANCE_RECALC_FAILED_EVENT = 'ATTENDANCE_RECALC_FAILED';
/** Where the finished-job notification leads (policy-driven jobs). */
export const ATTENDANCE_RECALC_NOTIFICATION_LINK = '/hr/policy-settings';

/** Policy key prefix for a single-month recalculation started from attendance review. */
export const ATTENDANCE_RECALC_REVIEW_POLICY_PREFIX = 'review:';

/** Builds the review-page deep link for a finished single-month job. */
export function attendanceRecalcReviewLink(month: number, year: number): string {
  return `/hr/attendance/review/${month}/${year}`;
}

/** Parses `review:YYYY-MM` into month/year, or null when the key is not a review job. */
export function parseAttendanceRecalcReviewPolicyKey(
  policyKey: string | null | undefined,
): { month: number; year: number } | null {
  if (!policyKey?.startsWith(ATTENDANCE_RECALC_REVIEW_POLICY_PREFIX)) {
    return null;
  }
  const label = policyKey.slice(ATTENDANCE_RECALC_REVIEW_POLICY_PREFIX.length);
  const match = /^(\d{4})-(\d{2})$/.exec(label);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || month < 1 || month > 12) {
    return null;
  }
  return { month, year };
}

/**
 * In-process month locks (`companyId:YYYY-MM`) so two recalculations of the same
 * month never run at the same time. Released in a finally block; the value
 * resolves when the lock is freed so waiters wake immediately.
 */
const monthLocks = new Map<string, Promise<void>>();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Lock key for one company month. */
export function recalcMonthLockKey(companyId: string, month: number, year: number): string {
  return `${companyId}:${year}-${String(month).padStart(2, '0')}`;
}

/** True while some job in this process is recalculating the month. */
export function isRecalcMonthLocked(key: string): boolean {
  return monthLocks.has(key);
}

/**
 * Waits (polling, up to `maxWaitMs`) until the month is free, then takes the lock.
 * Returns the release function. Throws when the wait times out.
 */
export async function acquireRecalcMonthLock(
  key: string,
  maxWaitMs: number = RECALC_MONTH_LOCK_MAX_WAIT_MS,
  retryMs: number = RECALC_MONTH_LOCK_RETRY_MS,
): Promise<() => void> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const held = monthLocks.get(key);
    if (!held) {
      break;
    }
    if (Date.now() >= deadline) {
      throw new Error(`another recalculation of ${key} is still running`);
    }
    await Promise.race([held, sleep(retryMs)]);
  }
  // No await between the check above and the set below: acquisition is atomic.
  let resolveLock: () => void = () => undefined;
  const lock = new Promise<void>((resolve) => {
    resolveLock = resolve;
  });
  monthLocks.set(key, lock);
  return (): void => {
    // Only the current holder may free the key (release is idempotent).
    if (monthLocks.get(key) === lock) {
      monthLocks.delete(key);
    }
    resolveLock();
  };
}

export interface RecalcMonth {
  month: number;
  year: number;
}

/** Attendance months a policy change would rewrite vs. leave locked. */
export interface AttendanceRecalcPreview {
  /** Months that will be rewritten. */
  openMonths: number;
  /** Months that are attendance-approved or payroll-locked (only marked stale). */
  lockedMonths: number;
  /** Labels (YYYY-MM) of the open months, oldest first. */
  monthLabels: string[];
  /** Distinct employees with attendance records in the open and locked months. */
  employeeCount: number;
  /** First affected month (YYYY-MM); the effective month when nothing is imported yet. */
  fromMonthLabel: string;
}

export interface AttendanceRecalcJobView {
  id: string;
  policyKey: string | null;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  totalMonths: number;
  completedMonths: number;
  lockedMonths: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

interface ClassifiedMonths {
  open: RecalcMonth[];
  locked: RecalcMonth[];
}

const monthIndex = (year: number, month: number): number => year * 12 + (month - 1);
const monthKey = (month: number, year: number): string => `${year}-${String(month).padStart(2, '0')}`;

/** Maps a job row to its API shape. */
function toView(job: AttendanceRecalcJob): AttendanceRecalcJobView {
  return {
    id: job.id,
    policyKey: job.policyKey,
    status: job.status,
    totalMonths: job.totalMonths,
    completedMonths: job.completedMonths,
    lockedMonths: job.lockedMonths,
    error: job.error,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
  };
}

/**
 * Tracks and runs background attendance recalculation after policy changes.
 * The HTTP request only creates the job row; months are processed sequentially
 * on a later tick through AttendanceService.recalculateCompanyAttendanceMonth,
 * which skips approved / payroll-locked months and flags them stale instead.
 * A month is recalculated under an in-process company-month lock, and the user
 * who started the job is notified when it finishes.
 */
@Injectable()
export class AttendanceRecalcJobService {
  private readonly logger = new Logger(AttendanceRecalcJobService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly attendanceService: AttendanceService,
    private readonly notificationService: NotificationService,
  ) {}

  /**
   * Splits the company's imported attendance months from `fromMonthStart` (inclusive)
   * up to `untilMonthIndexExclusive` into open and locked months. Locked means the
   * attendance month is APPROVED or a payroll run is APPROVED / GM_APPROVED / PAID.
   */
  async classifyMonths(
    companyId: string,
    fromMonthStart: Date,
    untilMonthIndexExclusive: number = Number.POSITIVE_INFINITY,
  ): Promise<ClassifiedMonths> {
    const from = monthIndex(fromMonthStart.getUTCFullYear(), fromMonthStart.getUTCMonth() + 1);
    const [batches, approvals, runs] = await Promise.all([
      this.prisma.attendanceImportBatch.findMany({
        where: { companyId },
        select: { month: true, year: true },
      }),
      this.prisma.attendanceMonthlyApproval.findMany({
        where: { companyId, status: 'APPROVED' },
        select: { month: true, year: true },
      }),
      this.prisma.payrollRun.findMany({
        where: {
          companyId,
          deletedAt: null,
          status: { in: [...PAYROLL_LOCKED_RUN_STATUSES] },
        },
        select: { month: true, year: true },
      }),
    ]);
    const lockedKeys = new Set<string>([
      ...approvals.map((a) => monthKey(a.month, a.year)),
      ...runs.map((r) => monthKey(r.month, r.year)),
    ]);
    const inRange = batches
      .filter((b) => {
        const idx = monthIndex(b.year, b.month);
        return idx >= from && idx < untilMonthIndexExclusive;
      })
      .sort((a, b) => monthIndex(a.year, a.month) - monthIndex(b.year, b.month));
    const result: ClassifiedMonths = { open: [], locked: [] };
    for (const b of inRange) {
      const target = lockedKeys.has(monthKey(b.month, b.year)) ? result.locked : result.open;
      target.push({ month: b.month, year: b.year });
    }
    return result;
  }

  /**
   * Counts the months a recalculation would rewrite vs. leave locked (read-only).
   */
  async preview(
    companyId: string,
    fromMonthStart: Date,
    untilMonthIndexExclusive?: number,
  ): Promise<AttendanceRecalcPreview> {
    const { open, locked } = await this.classifyMonths(
      companyId,
      fromMonthStart,
      untilMonthIndexExclusive,
    );
    const months = [...open, ...locked].sort(
      (a, b) => monthIndex(a.year, a.month) - monthIndex(b.year, b.month),
    );
    const first = months[0];
    return {
      openMonths: open.length,
      lockedMonths: locked.length,
      monthLabels: open.map((m) => monthKey(m.month, m.year)),
      employeeCount: await this.countEmployees(companyId, months),
      fromMonthLabel: first
        ? monthKey(first.month, first.year)
        : monthKey(fromMonthStart.getUTCMonth() + 1, fromMonthStart.getUTCFullYear()),
    };
  }

  /** Distinct employees with an attendance record in any of the months. */
  private async countEmployees(companyId: string, months: readonly RecalcMonth[]): Promise<number> {
    if (months.length === 0) {
      return 0;
    }
    const rows = await this.prisma.attendanceRecord.findMany({
      where: {
        companyId,
        OR: months.map(({ month, year }) => ({ month, year })),
      },
      select: { employeeId: true },
      distinct: ['employeeId'],
    });
    return rows.length;
  }

  /**
   * Creates a job for the months from `fromMonthStart` and starts processing it in
   * the background. Returns immediately with the job id; never awaits the loop.
   * Returns null when the company has no imported months to process.
   */
  async enqueue(params: {
    companyId: string;
    userId: string;
    policyKey: string;
    fromMonthStart: Date;
    untilMonthIndexExclusive?: number;
  }): Promise<{ jobId: string } | null> {
    const { open, locked } = await this.classifyMonths(
      params.companyId,
      params.fromMonthStart,
      params.untilMonthIndexExclusive,
    );
    const months = [...open, ...locked].sort(
      (a, b) => monthIndex(a.year, a.month) - monthIndex(b.year, b.month),
    );
    return this.startJob(params.companyId, params.userId, params.policyKey, months);
  }

  /**
   * Starts a background recalculation for one attendance month (review page).
   * Requires at least one attendance record for that period.
   */
  async enqueueMonth(params: {
    companyId: string;
    userId: string;
    month: number;
    year: number;
  }): Promise<{ jobId: string }> {
    const { companyId, userId, month, year } = params;
    if (month < 1 || month > 12 || year < 2000) {
      throw new BadRequestException('Invalid attendance month');
    }
    const recordCount = await this.prisma.attendanceRecord.count({
      where: { companyId, month, year },
    });
    if (recordCount === 0) {
      throw new BadRequestException(
        'No attendance records for this month. Import attendance before recalculating.',
      );
    }
    const started = await this.startJob(
      companyId,
      userId,
      `${ATTENDANCE_RECALC_REVIEW_POLICY_PREFIX}${monthKey(month, year)}`,
      [{ month, year }],
    );
    if (!started) {
      throw new BadRequestException('Could not start attendance recalculation');
    }
    return started;
  }

  /**
   * Creates the job row and kicks off {@link process} without awaiting it.
   * Returns null when `months` is empty.
   */
  private async startJob(
    companyId: string,
    userId: string,
    policyKey: string,
    months: readonly RecalcMonth[],
  ): Promise<{ jobId: string } | null> {
    if (months.length === 0) {
      return null;
    }
    const job = await this.prisma.attendanceRecalcJob.create({
      data: {
        companyId,
        policyKey,
        status: 'PENDING',
        totalMonths: months.length,
        completedMonths: 0,
        lockedMonths: 0,
        createdBy: userId,
      },
    });
    setImmediate(() => {
      this.process(job.id, companyId, months).catch((error: unknown) => {
        this.logger.error(
          `[AttendanceRecalcJob] ${job.id} crashed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    });
    return { jobId: job.id };
  }

  /**
   * Processes months sequentially, updating progress after each one. A failing
   * month is recorded and skipped so one bad month does not block the rest; the
   * job ends FAILED when any month failed.
   */
  async process(jobId: string, companyId: string, months: readonly RecalcMonth[]): Promise<void> {
    await this.prisma.attendanceRecalcJob.update({
      where: { id: jobId },
      data: { status: 'RUNNING' },
    });
    let completed = 0;
    let locked = 0;
    const failures: string[] = [];
    for (const { month, year } of months) {
      // Two recalculations of the same company month never run at the same time.
      let release: (() => void) | null = null;
      try {
        release = await acquireRecalcMonthLock(recalcMonthLockKey(companyId, month, year));
        const result = await this.attendanceService.recalculateCompanyAttendanceMonth(
          companyId,
          month,
          year,
        );
        if (result.skippedAttendanceApproved || result.skippedPayrollLocked) {
          locked += 1;
        }
        completed += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${monthKey(month, year)}: ${message}`);
        this.logger.error(`[AttendanceRecalcJob] ${jobId} ${monthKey(month, year)} failed: ${message}`);
      } finally {
        release?.();
      }
      await this.prisma.attendanceRecalcJob.update({
        where: { id: jobId },
        data: { completedMonths: completed, lockedMonths: locked },
      });
    }
    const finished = await this.prisma.attendanceRecalcJob.update({
      where: { id: jobId },
      data: {
        status: failures.length > 0 ? 'FAILED' : 'COMPLETED',
        completedMonths: completed,
        lockedMonths: locked,
        error: failures.length > 0 ? failures.join('; ').slice(0, MAX_ERROR_LENGTH) : null,
        finishedAt: new Date(),
      },
    });
    await this.notifyFinished(finished);
  }

  /**
   * Tells the user who started the job how it ended (months done, locked, errors).
   * A notification failure is logged and never fails the job.
   */
  private async notifyFinished(job: AttendanceRecalcJob): Promise<void> {
    const failed = job.status === 'FAILED';
    const reviewPeriod = parseAttendanceRecalcReviewPolicyKey(job.policyKey);
    const policy = reviewPeriod
      ? monthKey(reviewPeriod.month, reviewPeriod.year)
      : (job.policyKey ?? 'policy');
    const link = reviewPeriod
      ? attendanceRecalcReviewLink(reviewPeriod.month, reviewPeriod.year)
      : ATTENDANCE_RECALC_NOTIFICATION_LINK;
    const summary = `${job.completedMonths} of ${job.totalMonths} month(s) recalculated; ${job.lockedMonths} locked month(s) left unchanged and flagged under Needs attention.`;
    try {
      await this.notificationService.send(
        { companyId: job.companyId, userId: job.createdBy },
        {
          recipientId: job.createdBy,
          eventType: failed ? ATTENDANCE_RECALC_FAILED_EVENT : ATTENDANCE_RECALC_COMPLETED_EVENT,
          channel: 'IN_APP',
          subject: failed
            ? 'Attendance recalculation finished with errors'
            : 'Attendance recalculation completed',
          body: failed
            ? `The recalculation for ${policy} finished with errors. ${summary} Errors: ${job.error ?? 'unknown error'}`
            : `The recalculation for ${policy} is complete. ${summary}`,
          link,
        },
      );
    } catch (error) {
      this.logger.warn(
        `[AttendanceRecalcJob] ${job.id} could not notify ${job.createdBy}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Progress of one job (company-scoped).
   */
  async getJob(companyId: string, id: string): Promise<AttendanceRecalcJobView> {
    const job = await this.prisma.attendanceRecalcJob.findFirst({ where: { id, companyId } });
    if (!job) {
      throw new NotFoundException('Recalculation job not found');
    }
    return toView(job);
  }

  /**
   * Latest PENDING / RUNNING job for the company; jobs silent for longer than
   * {@link RECALC_JOB_STALE_AFTER_MS} are ignored as abandoned.
   */
  async getActiveJob(companyId: string): Promise<{ job: AttendanceRecalcJobView | null }> {
    const job = await this.prisma.attendanceRecalcJob.findFirst({
      where: {
        companyId,
        status: { in: ['PENDING', 'RUNNING'] },
        updatedAt: { gte: new Date(Date.now() - RECALC_JOB_STALE_AFTER_MS) },
      },
      orderBy: { createdAt: 'desc' },
    });
    return { job: job ? toView(job) : null };
  }
}
