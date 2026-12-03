import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { AttendanceRecalcJob } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { PAYROLL_LOCKED_RUN_STATUSES } from '../utils/attendance-recalc-policy.util';
import { AttendanceService } from './attendance.service';

/** A job that has not reported progress for this long is treated as abandoned (e.g. server restart). */
export const RECALC_JOB_STALE_AFTER_MS = 30 * 60 * 1000;
/** Longest error text stored on a job row. */
const MAX_ERROR_LENGTH = 1000;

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
 */
@Injectable()
export class AttendanceRecalcJobService {
  private readonly logger = new Logger(AttendanceRecalcJobService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly attendanceService: AttendanceService,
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
    return {
      openMonths: open.length,
      lockedMonths: locked.length,
      monthLabels: open.map((m) => monthKey(m.month, m.year)),
    };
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
    if (months.length === 0) {
      return null;
    }
    const job = await this.prisma.attendanceRecalcJob.create({
      data: {
        companyId: params.companyId,
        policyKey: params.policyKey,
        status: 'PENDING',
        totalMonths: months.length,
        completedMonths: 0,
        lockedMonths: 0,
        createdBy: params.userId,
      },
    });
    setImmediate(() => {
      this.process(job.id, params.companyId, months).catch((error: unknown) => {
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
      try {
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
      }
      await this.prisma.attendanceRecalcJob.update({
        where: { id: jobId },
        data: { completedMonths: completed, lockedMonths: locked },
      });
    }
    await this.prisma.attendanceRecalcJob.update({
      where: { id: jobId },
      data: {
        status: failures.length > 0 ? 'FAILED' : 'COMPLETED',
        completedMonths: completed,
        lockedMonths: locked,
        error: failures.length > 0 ? failures.join('; ').slice(0, MAX_ERROR_LENGTH) : null,
        finishedAt: new Date(),
      },
    });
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
