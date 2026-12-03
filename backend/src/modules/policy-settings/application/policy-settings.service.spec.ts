import { describe, expect, it, jest } from '@jest/globals';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { PolicySettingsService } from './policy-settings.service';
import { todayInAddisUtc } from '../../../shared/employment/separation-dates.util';
import { policyMonthStart } from '../../../shared/policy/policy-reader.util';

const COMPANY = 'company-1';

interface Run {
  id: string;
  runNumber: string;
  month: number;
  year: number;
  status: string;
  attendanceSnapshotStale: boolean;
  policyReviewRequired: boolean;
  policyReviewNote: string | null;
}

function makeService(opts: { roles: string[]; runs?: Run[] }) {
  const settings: Array<Record<string, any>> = [];
  const runs = opts.runs ?? [];
  const prisma: any = {
    userRole: {
      findMany: jest.fn(async () => opts.roles.map((name) => ({ role: { name } }))),
    },
    user: {
      findMany: jest.fn(async () => [{ id: 'hr-manager', firstName: 'Hana', lastName: 'Manager' }]),
    },
    policySetting: {
      findMany: jest.fn(async () => settings.map((s) => ({ ...s }))),
      findFirst: jest.fn(async ({ where }: any) => {
        const later = settings
          .filter((s) => s.key === where.key && s.effectiveFrom > where.effectiveFrom.gt)
          .sort((a, b) => a.effectiveFrom - b.effectiveFrom);
        return later[0] ? { effectiveFrom: later[0].effectiveFrom } : null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `ps-${settings.length + 1}`, createdAt: new Date(Date.now() + settings.length), ...data };
        settings.push(row);
        return row;
      }),
    },
    payrollRun: {
      findMany: jest.fn(async () => runs.map((r) => ({ ...r }))),
      updateMany: jest.fn(async ({ where, data }: any) => {
        runs.filter((r) => where.id.in.includes(r.id)).forEach((r) => Object.assign(r, data));
      }),
    },
  };
  const audit = { create: jest.fn(async () => undefined), buildFromRequestContext: (x: any) => x };
  const recalcJobs = {
    preview: jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
      openMonths: 2,
      lockedMonths: 1,
      monthLabels: ['2026-10', '2026-11'],
      employeeCount: 7,
      fromMonthLabel: '2026-10',
    })),
    enqueue: jest.fn<(...args: unknown[]) => Promise<{ jobId: string } | null>>(async () => ({ jobId: 'job-1' })),
  };
  const service = new PolicySettingsService(prisma, audit as any, recalcJobs as any);
  return { service, prisma, settings, runs, audit, recalcJobs };
}

const ctx = { companyId: COMPANY, userId: 'hr-manager' };
const run = (id: string, month: number, status: string): Run => ({
  id,
  runNumber: `PR-2026-${String(month).padStart(2, '0')}`,
  month,
  year: 2026,
  status,
  attendanceSnapshotStale: false,
  policyReviewRequired: false,
  policyReviewNote: null,
});

describe('PolicySettingsService', () => {
  describe('permissions', () => {
    it('HR Officer can view but not edit', async () => {
      const { service } = makeService({ roles: ['HR Officer'] });
      const list = await service.list(ctx);
      expect(list.canEdit).toBe(false);
      await expect(
        service.save(ctx, 'lateGraceMinutes', { value: 20, effectiveFrom: '2026-11-01', reason: 'New rule' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('HR Manager edits HR policies but not tax or pension', async () => {
      const { service } = makeService({ roles: ['HR Manager'] });
      await expect(
        service.save(ctx, 'lateGraceMinutes', { value: 20, effectiveFrom: '2026-11-01', reason: 'New rule' }),
      ).resolves.toMatchObject({ key: 'lateGraceMinutes' });
      await expect(
        service.save(ctx, 'pensionEmployeePct', { value: 8, effectiveFrom: '2026-11-01', reason: 'Law change' }),
      ).rejects.toThrow('Only a System Administrator');
      await expect(
        service.save(ctx, 'incomeTaxBrackets', {
          value: [{ upTo: null, rate: 10, deduction: 0 }],
          effectiveFrom: '2026-11-01',
          reason: 'Law change',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('System Administrator can edit tax and pension', async () => {
      const { service } = makeService({ roles: ['System Administrator'] });
      // Use a month after the current Addis calendar month so it stays in `scheduled`.
      const saved = await service.save(ctx, 'pensionEmployeePct', {
        value: 8,
        effectiveFrom: '2027-02-01',
        reason: 'Pension proclamation',
      });
      expect(saved.scheduled).toEqual([{ effectiveFrom: '2027-02-01', value: 8 }]);
    });
  });

  describe('validation', () => {
    it('rejects bad dates, bad values, missing reasons and locked keys', async () => {
      const { service } = makeService({ roles: ['System Administrator'] });
      await expect(
        service.save(ctx, 'lateGraceMinutes', { value: 20, effectiveFrom: '2026-11-15', reason: 'x y z' }),
      ).rejects.toThrow('first day of a month');
      await expect(
        service.save(ctx, 'lateGraceMinutes', { value: -5, effectiveFrom: '2026-11-01', reason: 'x y z' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.save(ctx, 'lateGraceMinutes', { value: 20, effectiveFrom: '2026-11-01', reason: '  ' }),
      ).rejects.toThrow('reason');
      await expect(
        service.save(ctx, 'monthDays', { value: 30, effectiveFrom: '2026-11-01', reason: 'x y z' }),
      ).rejects.toThrow('fixed');
      await expect(
        service.save(ctx, 'notAPolicy', { value: 1, effectiveFrom: '2026-11-01', reason: 'x y z' }),
      ).rejects.toThrow('Unknown policy');
      await expect(
        service.save(ctx, 'earlyDepartureDeductMinutes', { value: 10, effectiveFrom: '2026-11-01', reason: 'x y z' }),
      ).rejects.toThrow('longer than the early-departure grace');
    });
  });

  describe('existing payroll runs', () => {
    it('warns first, then marks open runs stale and approved/paid runs "review required" - no recalculation', async () => {
      const runs = [run('oct', 10, 'PAID'), run('nov', 11, 'DRAFT'), run('dec', 12, 'GM_APPROVED'), run('sep', 9, 'PAID')];
      const { service, prisma } = makeService({ roles: ['HR Manager'], runs });
      const input = { value: { regular: 2, night: 2, weekend: 2.5, holiday: 3 }, effectiveFrom: '2026-10-01', reason: 'New CBA' };

      const preview = await service.preview(ctx, 'multipliers', '2026-10-01');
      expect(preview.affectedRuns.map((r) => [r.id, r.effect])).toEqual([
        ['oct', 'REVIEW_REQUIRED'],
        ['nov', 'STALE'],
        ['dec', 'REVIEW_REQUIRED'],
      ]);

      await expect(service.save(ctx, 'multipliers', input)).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.policySetting.create).not.toHaveBeenCalled();

      await service.save(ctx, 'multipliers', { ...input, confirmAffectedRuns: true });
      const byId = new Map(runs.map((r) => [r.id, r]));
      expect(byId.get('nov')!.attendanceSnapshotStale).toBe(true);
      expect(byId.get('oct')!.policyReviewRequired).toBe(true);
      expect(byId.get('dec')!.policyReviewNote).toContain('multipliers');
      expect(byId.get('sep')).toMatchObject({ attendanceSnapshotStale: false, policyReviewRequired: false });
    });

    it('a later existing version caps the affected range', async () => {
      const runs = [run('nov', 11, 'DRAFT'), run('dec', 12, 'DRAFT')];
      const { service } = makeService({ roles: ['HR Manager'], runs });
      await service.save(ctx, 'lateGraceMinutes', { value: 10, effectiveFrom: '2026-12-01', reason: 'Tighter', confirmAffectedRuns: true });
      const preview = await service.preview(ctx, 'lateGraceMinutes', '2026-11-01');
      expect(preview.affectedRuns.map((r) => r.id)).toEqual(['nov']);
    });

    it('separation settlement policies now affect runs (final settlement reads them)', async () => {
      const { service } = makeService({ roles: ['HR Manager'], runs: [run('nov', 11, 'PAID')] });
      const preview = await service.preview(ctx, 'noticePay', '2026-11-01');
      expect(preview.affectedRuns.map((r) => r.effect)).toEqual(['REVIEW_REQUIRED']);
    });
  });

  describe('history', () => {
    it('records who, when, why and old → new', async () => {
      const { service, audit } = makeService({ roles: ['HR Manager'] });
      await service.save(ctx, 'forgotToClockFlagThreshold', { value: 4, effectiveFrom: '2026-11-01', reason: 'Too many flags' });
      const item = await service.save(ctx, 'forgotToClockFlagThreshold', {
        value: 5,
        effectiveFrom: '2027-01-01',
        reason: 'Still too many',
      });
      expect(item.history).toHaveLength(2);
      expect(item.history[0]).toMatchObject({
        value: 5,
        previousValue: 4,
        reason: 'Still too many',
        effectiveFrom: '2027-01-01',
        createdBy: { id: 'hr-manager', name: 'Hana Manager' },
      });
      expect(item.history[1]).toMatchObject({ value: 4, previousValue: 3 });
      expect(audit.create).toHaveBeenCalledWith(
        expect.objectContaining({ module: 'policy_settings', beforeValue: { key: 'forgotToClockFlagThreshold', value: 4 } }),
      );
    });
  });

  describe('missingPunchCountsAsHalfAbsent (background attendance recalculation)', () => {
    const input = { value: false, effectiveFrom: '2026-10-01', reason: 'One punch is presence' };

    it('preview adds open vs locked attendance months for this key only', async () => {
      const { service, recalcJobs } = makeService({ roles: ['HR Manager'] });
      const preview = await service.preview(ctx, 'missingPunchCountsAsHalfAbsent', '2026-10-01');
      expect(preview.attendanceRecalc).toEqual({
        openMonths: 2,
        lockedMonths: 1,
        monthLabels: ['2026-10', '2026-11'],
        employeeCount: 7,
        fromMonthLabel: '2026-10',
      });
      expect(recalcJobs.preview).toHaveBeenCalledWith(COMPANY, new Date(Date.UTC(2026, 9, 1)), Number.POSITIVE_INFINITY);
      const other = await service.preview(ctx, 'lateGraceMinutes', '2026-10-01');
      expect(other.attendanceRecalc).toBeUndefined();
    });

    it('save returns the jobId and starts the job from the effective month', async () => {
      const { service, recalcJobs } = makeService({ roles: ['HR Manager'] });
      const saved = await service.save(ctx, 'missingPunchCountsAsHalfAbsent', input);
      expect(saved.jobId).toBe('job-1');
      expect(saved.currentValue).toBe(false);
      expect(recalcJobs.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: COMPANY,
          userId: 'hr-manager',
          policyKey: 'missingPunchCountsAsHalfAbsent',
          fromMonthStart: new Date(Date.UTC(2026, 9, 1)),
        }),
      );
    });

    it('other keys never start a recalculation job', async () => {
      const { service, recalcJobs } = makeService({ roles: ['HR Manager'] });
      const saved = await service.save(ctx, 'lateGraceMinutes', { value: 20, effectiveFrom: '2026-11-01', reason: 'New rule' });
      expect(saved.jobId).toBeUndefined();
      expect(recalcJobs.enqueue).not.toHaveBeenCalled();
    });

    it('a failure to start the job does not undo the saved policy', async () => {
      const { service, recalcJobs, settings } = makeService({ roles: ['HR Manager'] });
      recalcJobs.enqueue.mockRejectedValueOnce(new Error('db down'));
      const saved = await service.save(ctx, 'missingPunchCountsAsHalfAbsent', input);
      expect(saved.jobId).toBeUndefined();
      expect(settings).toHaveLength(1);
    });
  });

  describe('missingPunchCountsAsHalfAbsent (day-level effective dates)', () => {
    const KEY = 'missingPunchCountsAsHalfAbsent';
    const dayInput = (effectiveFrom: string) => ({ value: false, effectiveFrom, reason: 'One punch is presence' });
    const isoDay = (offsetDays: number): string =>
      new Date(todayInAddisUtc().getTime() + offsetDays * 86_400_000).toISOString().slice(0, 10);

    it('accepts any real calendar day and stores it as given', async () => {
      const { service, settings } = makeService({ roles: ['HR Manager'] });
      await service.save(ctx, KEY, dayInput('2026-10-15'));
      expect(settings[0]!.effectiveFrom).toEqual(new Date(Date.UTC(2026, 9, 15)));
    });

    it('rejects malformed and impossible dates', async () => {
      const { service } = makeService({ roles: ['HR Manager'] });
      for (const bad of ['2026-10', '15-10-2026', '2026-02-30', '2026-13-01', '']) {
        await expect(service.save(ctx, KEY, dayInput(bad))).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.preview(ctx, KEY, bad)).rejects.toBeInstanceOf(BadRequestException);
      }
    });

    it('other keys still require the 1st of a month', async () => {
      const { service } = makeService({ roles: ['HR Manager'] });
      await expect(
        service.save(ctx, 'lateGraceMinutes', { value: 20, effectiveFrom: '2026-10-15', reason: 'New rule' }),
      ).rejects.toThrow('first day of a month');
    });

    it('saving enqueues the recalculation from the month of the chosen day', async () => {
      const { service, recalcJobs } = makeService({ roles: ['HR Manager'] });
      const saved = await service.save(ctx, KEY, dayInput('2026-10-15'));
      expect(saved.jobId).toBe('job-1');
      expect(recalcJobs.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          policyKey: KEY,
          fromMonthStart: new Date(Date.UTC(2026, 9, 1)),
          untilMonthIndexExclusive: Number.POSITIVE_INFINITY,
        }),
      );
    });

    it('preview reports open vs locked months, employees and the first month', async () => {
      const { service, recalcJobs } = makeService({ roles: ['HR Manager'] });
      const preview = await service.preview(ctx, KEY, '2026-10-15');
      expect(preview.attendanceRecalc).toMatchObject({
        openMonths: 2,
        lockedMonths: 1,
        employeeCount: 7,
        fromMonthLabel: '2026-10',
      });
      expect(recalcJobs.preview).toHaveBeenCalledWith(COMPANY, new Date(Date.UTC(2026, 9, 1)), Number.POSITIVE_INFINITY);
    });

    it('a later version that starts mid-month still leaves its own month to this version', async () => {
      const { service, recalcJobs } = makeService({ roles: ['HR Manager'] });
      await service.save(ctx, KEY, { value: true, effectiveFrom: '2026-10-15', reason: 'Back to half-day' });
      await service.preview(ctx, KEY, '2026-09-10');
      // October (index 2026*12+9) is partly governed by the September version: until = November.
      expect(recalcJobs.preview).toHaveBeenLastCalledWith(
        COMPANY,
        new Date(Date.UTC(2026, 8, 1)),
        2026 * 12 + 10,
      );
      // A later version on the 1st governs its whole month: until = that month.
      await service.save(ctx, KEY, { value: true, effectiveFrom: '2026-12-01', reason: 'Fresh month start' });
      await service.preview(ctx, KEY, '2026-11-20');
      expect(recalcJobs.preview).toHaveBeenLastCalledWith(
        COMPANY,
        new Date(Date.UTC(2026, 10, 1)),
        2026 * 12 + 11,
      );
    });

    it('the current value follows the day, not the month', async () => {
      const { service } = makeService({ roles: ['HR Manager'] });
      const yesterday = isoDay(-1);
      const tomorrow = isoDay(1);
      const afterPast = await service.save(ctx, KEY, dayInput(yesterday));
      expect(afterPast).toMatchObject({ currentValue: false, currentSource: 'SETTING', dayLevelEffectiveFrom: true });
      const afterFuture = await service.save(ctx, KEY, { value: true, effectiveFrom: tomorrow, reason: 'Back on' });
      expect(afterFuture.currentValue).toBe(false);
      expect(afterFuture.scheduled).toEqual([{ effectiveFrom: tomorrow, value: true }]);
      expect(afterFuture.history).toHaveLength(2);
    });

    it('month-bound keys are not flagged day-level', async () => {
      const { service } = makeService({ roles: ['HR Manager'] });
      const list = await service.list(ctx);
      expect(list.items.find((i) => i.key === 'lateGraceMinutes')!.dayLevelEffectiveFrom).toBe(false);
      expect(list.items.find((i) => i.key === KEY)!.dayLevelEffectiveFrom).toBe(true);
    });
  });

  describe('allowedInitiators (immediate)', () => {
    const value = {
      SITE_ASSIGNMENT: ['SUPERVISOR', 'DELEGATE'],
      WORK_FROM_HOME: ['SELF', 'SUPERVISOR', 'DELEGATE'],
      FLIGHT_APPLICATION: ['SELF'],
      BUSINESS_TRIP: ['SELF', 'SUPERVISOR', 'DELEGATE'],
    };

    it('System Administrator only', async () => {
      const { service } = makeService({ roles: ['HR Manager'] });
      await expect(
        service.save(ctx, 'allowedInitiators', { value, effectiveFrom: '2027-01-01', reason: 'Tighter flights' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('takes effect when saved: dated to the current month, no payroll runs touched, audited', async () => {
      const runs = [run('oct', 10, 'PAID')];
      const { service, settings, prisma, audit } = makeService({ roles: ['System Administrator'], runs });
      const saved = await service.save(ctx, 'allowedInitiators', {
        value,
        effectiveFrom: '2027-01-01',
        reason: 'Tighter flights',
      });
      expect(settings[0]!.effectiveFrom).toEqual(policyMonthStart(todayInAddisUtc()));
      expect(prisma.payrollRun.updateMany).not.toHaveBeenCalled();
      expect(saved.currentValue).toEqual(value);
      expect(saved.immediate).toBe(true);
      expect(audit.create).toHaveBeenCalled();
      await expect(service.preview(ctx, 'allowedInitiators', '2026-10-01')).resolves.toEqual({ affectedRuns: [] });
    });

    it('rejects empty, duplicate or unknown initiators', async () => {
      const { service } = makeService({ roles: ['System Administrator'] });
      for (const bad of [
        { ...value, FLIGHT_APPLICATION: [] },
        { ...value, FLIGHT_APPLICATION: ['SELF', 'SELF'] },
        { ...value, FLIGHT_APPLICATION: ['MANAGER'] },
        { ...value, LEAVE: ['SELF'] },
      ]) {
        await expect(
          service.save(ctx, 'allowedInitiators', { value: bad, effectiveFrom: '2026-10-01', reason: 'x y z' }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
    });
  });
});
