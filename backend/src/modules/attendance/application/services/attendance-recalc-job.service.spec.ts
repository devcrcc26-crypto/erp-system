import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  ATTENDANCE_RECALC_COMPLETED_EVENT,
  ATTENDANCE_RECALC_FAILED_EVENT,
  ATTENDANCE_RECALC_NOTIFICATION_LINK,
  AttendanceRecalcJobService,
  acquireRecalcMonthLock,
  isRecalcMonthLocked,
  recalcMonthLockKey,
} from './attendance-recalc-job.service';

const COMPANY = 'company-1';
const CREATOR = 'user-1';

interface JobRow {
  id: string;
  companyId: string;
  policyKey: string | null;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  totalMonths: number;
  completedMonths: number;
  lockedMonths: number;
  error: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

type RecalcResult = { skippedAttendanceApproved?: boolean; skippedPayrollLocked?: boolean };

function makeService(opts: {
  imported?: Array<{ month: number; year: number }>;
  approved?: Array<{ month: number; year: number }>;
  payrollLocked?: Array<{ month: number; year: number }>;
  employees?: string[];
  recalc?: (companyId: string, month: number, year: number) => Promise<RecalcResult>;
}) {
  const job: JobRow = {
    id: 'job-1',
    companyId: COMPANY,
    policyKey: 'missingPunchCountsAsHalfAbsent',
    status: 'PENDING',
    totalMonths: 0,
    completedMonths: 0,
    lockedMonths: 0,
    error: null,
    createdBy: CREATOR,
    createdAt: new Date(),
    updatedAt: new Date(),
    finishedAt: null,
  };
  const prisma = {
    attendanceImportBatch: {
      findMany: jest.fn(async () =>
        (opts.imported ?? [
          { month: 10, year: 2026 },
          { month: 11, year: 2026 },
          { month: 12, year: 2026 },
        ]).map((m) => ({ ...m })),
      ),
    },
    attendanceMonthlyApproval: { findMany: jest.fn(async () => opts.approved ?? [{ month: 11, year: 2026 }]) },
    payrollRun: { findMany: jest.fn(async () => opts.payrollLocked ?? []) },
    attendanceRecord: {
      findMany: jest.fn(async () => (opts.employees ?? ['e1', 'e2', 'e3']).map((employeeId) => ({ employeeId }))),
      count: jest.fn(async () => (opts.employees ?? ['e1', 'e2', 'e3']).length),
    },
    attendanceRecalcJob: {
      create: jest.fn(async ({ data }: { data: Partial<JobRow> }) => Object.assign(job, data)),
      update: jest.fn(async ({ data }: { data: Partial<JobRow> }) => Object.assign(job, data)),
    },
  };
  const attendanceService = {
    recalculateCompanyAttendanceMonth: jest.fn(
      opts.recalc ?? (async (): Promise<RecalcResult> => ({})),
    ),
  };
  const notifications = {
    send: jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ emailQueued: false })),
  };
  const service = new AttendanceRecalcJobService(prisma as never, attendanceService as never, notifications as never);
  return { service, prisma, attendanceService, notifications, job };
}

const OCT = new Date(Date.UTC(2026, 9, 1));

describe('AttendanceRecalcJobService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('classification and preview', () => {
    it('separates open months from approved / payroll-locked months', async () => {
      const { service } = makeService({ payrollLocked: [{ month: 12, year: 2026 }] });
      const { open, locked } = await service.classifyMonths(COMPANY, OCT);
      expect(open).toEqual([{ month: 10, year: 2026 }]);
      expect(locked).toEqual([
        { month: 11, year: 2026 },
        { month: 12, year: 2026 },
      ]);
    });

    it('stops before the next version and ignores months before the effective month', async () => {
      const { service } = makeService({});
      const { open, locked } = await service.classifyMonths(COMPANY, new Date(Date.UTC(2026, 10, 1)), 2026 * 12 + 11);
      expect(open).toEqual([]);
      expect(locked).toEqual([{ month: 11, year: 2026 }]);
    });

    it('preview returns month counts, distinct employee count and the first month', async () => {
      const { service, prisma } = makeService({});
      const preview = await service.preview(COMPANY, OCT);
      expect(preview).toEqual({
        openMonths: 2,
        lockedMonths: 1,
        monthLabels: ['2026-10', '2026-12'],
        employeeCount: 3,
        fromMonthLabel: '2026-10',
      });
      expect(prisma.attendanceRecord.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ companyId: COMPANY }),
          distinct: ['employeeId'],
        }),
      );
    });

    it('preview with nothing imported has zero employees and falls back to the effective month', async () => {
      const { service, prisma } = makeService({ imported: [] });
      const preview = await service.preview(COMPANY, new Date(Date.UTC(2027, 2, 1)));
      expect(preview).toEqual({
        openMonths: 0,
        lockedMonths: 0,
        monthLabels: [],
        employeeCount: 0,
        fromMonthLabel: '2027-03',
      });
      expect(prisma.attendanceRecord.findMany).not.toHaveBeenCalled();
    });
  });

  describe('enqueue', () => {
    it('creates a job covering open and locked months and starts processing in the background', async () => {
      const { service, prisma } = makeService({});
      const process = jest.spyOn(service, 'process').mockResolvedValue(undefined);
      const started = await service.enqueue({
        companyId: COMPANY,
        userId: CREATOR,
        policyKey: 'missingPunchCountsAsHalfAbsent',
        fromMonthStart: OCT,
      });
      expect(started).toEqual({ jobId: 'job-1' });
      expect(prisma.attendanceRecalcJob.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ companyId: COMPANY, totalMonths: 3, createdBy: CREATOR, status: 'PENDING' }),
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(process).toHaveBeenCalledWith('job-1', COMPANY, [
        { month: 10, year: 2026 },
        { month: 11, year: 2026 },
        { month: 12, year: 2026 },
      ]);
    });

    it('returns null when there is nothing to recalculate', async () => {
      const { service, prisma } = makeService({ imported: [] });
      await expect(
        service.enqueue({ companyId: COMPANY, userId: CREATOR, policyKey: 'x', fromMonthStart: OCT }),
      ).resolves.toBeNull();
      expect(prisma.attendanceRecalcJob.create).not.toHaveBeenCalled();
    });
  });

  describe('enqueueMonth', () => {
    it('starts a single-month review job when records exist', async () => {
      const { service, prisma } = makeService({});
      const process = jest.spyOn(service, 'process').mockResolvedValue(undefined);
      const started = await service.enqueueMonth({
        companyId: COMPANY,
        userId: CREATOR,
        month: 11,
        year: 2026,
      });
      expect(started).toEqual({ jobId: 'job-1' });
      expect(prisma.attendanceRecord.count).toHaveBeenCalledWith({
        where: { companyId: COMPANY, month: 11, year: 2026 },
      });
      expect(prisma.attendanceRecalcJob.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          companyId: COMPANY,
          policyKey: 'review:2026-11',
          totalMonths: 1,
          createdBy: CREATOR,
          status: 'PENDING',
        }),
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(process).toHaveBeenCalledWith('job-1', COMPANY, [{ month: 11, year: 2026 }]);
    });

    it('rejects when the month has no attendance records', async () => {
      const { service, prisma } = makeService({ employees: [] });
      prisma.attendanceRecord.count = jest.fn(async () => 0);
      await expect(
        service.enqueueMonth({
          companyId: COMPANY,
          userId: CREATOR,
          month: 11,
          year: 2026,
        }),
      ).rejects.toThrow(/No attendance records/);
      expect(prisma.attendanceRecalcJob.create).not.toHaveBeenCalled();
    });
  });

  describe('process', () => {
    it('counts locked months, completes the job and notifies the creator', async () => {
      const { service, notifications, job } = makeService({
        recalc: async (_c, month) => (month === 11 ? { skippedAttendanceApproved: true } : {}),
      });
      job.totalMonths = 3; // set by enqueue in production
      await service.process('job-1', COMPANY, [
        { month: 10, year: 2026 },
        { month: 11, year: 2026 },
        { month: 12, year: 2026 },
      ]);
      expect(job).toMatchObject({ status: 'COMPLETED', completedMonths: 3, lockedMonths: 1, error: null });
      expect(notifications.send).toHaveBeenCalledTimes(1);
      const [ctx, dto] = notifications.send.mock.calls[0] as [Record<string, string>, Record<string, string>];
      expect(ctx).toEqual({ companyId: COMPANY, userId: CREATOR });
      expect(dto).toMatchObject({
        recipientId: CREATOR,
        eventType: ATTENDANCE_RECALC_COMPLETED_EVENT,
        link: ATTENDANCE_RECALC_NOTIFICATION_LINK,
      });
      expect(dto.body).toContain('3 of 3');
      expect(dto.body).toContain('1 locked');
    });

    it('fails the job, keeps going and notifies with the errors when a month throws', async () => {
      const { service, notifications, job } = makeService({
        recalc: async (_c, month) => {
          if (month === 11) throw new Error('boom');
          return {};
        },
      });
      await service.process('job-1', COMPANY, [
        { month: 10, year: 2026 },
        { month: 11, year: 2026 },
        { month: 12, year: 2026 },
      ]);
      expect(job.status).toBe('FAILED');
      expect(job.completedMonths).toBe(2);
      expect(job.error).toContain('2026-11: boom');
      const dto = notifications.send.mock.calls[0]![1] as Record<string, string>;
      expect(dto.eventType).toBe(ATTENDANCE_RECALC_FAILED_EVENT);
      expect(dto.body).toContain('boom');
      expect(dto.link).toBe('/hr/policy-settings');
    });

    it('a notification failure never fails the job', async () => {
      const { service, notifications, job } = makeService({});
      notifications.send.mockRejectedValueOnce(new Error('mail down'));
      await expect(service.process('job-1', COMPANY, [{ month: 10, year: 2026 }])).resolves.toBeUndefined();
      expect(job.status).toBe('COMPLETED');
    });
  });

  describe('per-month lock', () => {
    it('two jobs for the same company month never recalculate it at the same time', async () => {
      let active = 0;
      let maxActive = 0;
      const { service, attendanceService } = makeService({
        recalc: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 20));
          active -= 1;
          return {};
        },
      });
      const month = [{ month: 10, year: 2026 }];
      await Promise.all([service.process('job-a', COMPANY, month), service.process('job-b', COMPANY, month)]);
      expect(attendanceService.recalculateCompanyAttendanceMonth).toHaveBeenCalledTimes(2);
      expect(maxActive).toBe(1);
      expect(isRecalcMonthLocked(recalcMonthLockKey(COMPANY, 10, 2026))).toBe(false);
    });

    it('releases the lock when the recalculation throws', async () => {
      const { service } = makeService({
        recalc: async () => {
          throw new Error('boom');
        },
      });
      await service.process('job-1', COMPANY, [{ month: 10, year: 2026 }]);
      expect(isRecalcMonthLocked(recalcMonthLockKey(COMPANY, 10, 2026))).toBe(false);
    });

    it('different months and different companies do not block each other', async () => {
      const releaseA = await acquireRecalcMonthLock(recalcMonthLockKey(COMPANY, 10, 2026), 20, 5);
      const releaseB = await acquireRecalcMonthLock(recalcMonthLockKey(COMPANY, 11, 2026), 20, 5);
      const releaseC = await acquireRecalcMonthLock(recalcMonthLockKey('company-2', 10, 2026), 20, 5);
      releaseA();
      releaseB();
      releaseC();
    });

    it('a waiter gets the lock as soon as it is released, and gives up after the maximum wait', async () => {
      const key = recalcMonthLockKey(COMPANY, 9, 2026);
      const release = await acquireRecalcMonthLock(key, 20, 5);
      await expect(acquireRecalcMonthLock(key, 30, 5)).rejects.toThrow('still running');

      const waiter = acquireRecalcMonthLock(key, 1000, 5);
      setTimeout(release, 20);
      const releaseWaiter = await waiter;
      expect(isRecalcMonthLocked(key)).toBe(true);
      releaseWaiter();
      releaseWaiter(); // idempotent
      expect(isRecalcMonthLocked(key)).toBe(false);
    });
  });
});
