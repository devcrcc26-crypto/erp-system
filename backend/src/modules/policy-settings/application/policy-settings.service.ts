import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { AuditService } from '../../audit/application/services/audit.service';
import { SYSTEM_ADMINISTRATOR_ROLE } from '../../../shared/constants/protected-accounts';
import {
  POLICY_DEFAULTS,
  POLICY_DEFINITIONS,
  policyDefinition,
  validateAgainstSnapshot,
  type PolicyDefinition,
  type PolicyKey,
} from '../../../shared/policy/policy-definitions';
import {
  invalidatePolicyCache,
  policyMonthStart,
  resolvePolicyValues,
  type PolicyVersionRow,
} from '../../../shared/policy/policy-reader.util';
import { todayInAddisUtc } from '../../../shared/employment/separation-dates.util';
import { parseAddisYyyyMmDd } from '../../../shared/utils/addis-calendar-date.util';
import {
  AttendanceRecalcJobService,
  type AttendanceRecalcPreview,
} from '../../attendance/application/services/attendance-recalc-job.service';

/** Policy keys whose change rewrites stored attendance (background recalculation). */
export const ATTENDANCE_RECALC_POLICY_KEYS: readonly PolicyKey[] = ['missingPunchCountsAsHalfAbsent'];

type Ctx = { companyId: string; userId: string };

export const HR_MANAGER_ROLE = 'HR Manager';
export const LOCAL_HR_MANAGER_ROLE = 'Local HR Manager';
const OPEN_RUN_STATUSES = ['DRAFT', 'REVIEWED', 'SUBMITTED'] as const;
const LOCKED_RUN_STATUSES = ['APPROVED', 'GM_APPROVED', 'PAID'] as const;

export interface AffectedRun {
  id: string;
  runNumber: string;
  month: number;
  year: number;
  status: string;
  effect: 'STALE' | 'REVIEW_REQUIRED';
}

export interface PolicyHistoryItem {
  id: string;
  effectiveFrom: string;
  value: unknown;
  previousValue: unknown;
  reason: string;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
}

export interface PolicyListItem {
  key: PolicyKey;
  group: PolicyDefinition['group'];
  kind: PolicyDefinition['kind'];
  options: readonly string[] | null;
  adminOnly: boolean;
  informational: boolean;
  locked: boolean;
  /** Takes effect when saved (no effective month, no payroll impact). */
  immediate: boolean;
  /** Versions start on any calendar day (not only the 1st of a month). */
  dayLevelEffectiveFrom: boolean;
  defaultValue: unknown;
  currentValue: unknown;
  currentSource: 'DEFAULT' | 'SETTING';
  scheduled: Array<{ effectiveFrom: string; value: unknown }>;
  history: PolicyHistoryItem[];
}

export interface SavePolicyInput {
  value: unknown;
  /** YYYY-MM-01, or any YYYY-MM-DD for day-level keys (missingPunchCountsAsHalfAbsent). */
  effectiveFrom: string;
  reason: string;
  /** Required when the change reaches months that already have payroll runs. */
  confirmAffectedRuns?: boolean;
}

export interface PolicyPreviewResult {
  affectedRuns: AffectedRun[];
  /** Only for keys in {@link ATTENDANCE_RECALC_POLICY_KEYS}. */
  attendanceRecalc?: AttendanceRecalcPreview;
}

/** Save response; jobId is set when a background attendance recalculation was started. */
export type SavePolicyResult = PolicyListItem & { jobId?: string };

const ymd = (d: Date): string => d.toISOString().slice(0, 10);
const monthIndex = (year: number, month: number): number => year * 12 + (month - 1);

/** Policy settings: effective-dated, append-only versions per key. */
@Injectable()
export class PolicySettingsService {
  private readonly logger = new Logger(PolicySettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly attendanceRecalcJobs: AttendanceRecalcJobService,
  ) {}

  async list(ctx: Ctx): Promise<{
    canEdit: boolean;
    canEditAdminOnly: boolean;
    currentMonth: string;
    items: PolicyListItem[];
  }> {
    const [rows, roles] = await Promise.all([this.rows(ctx.companyId), this.roleNames(ctx)]);
    const today = todayInAddisUtc();
    const currentMonth = policyMonthStart(today);
    const currentByMonth = resolvePolicyValues(rows, currentMonth);
    const currentByDay = resolvePolicyValues(rows, today);
    const authorIds = [...new Set(rows.map((r) => r.createdById))];
    const authors = await this.prisma.user.findMany({
      where: { id: { in: authorIds } },
      select: { id: true, firstName: true, lastName: true },
    });
    const authorById = new Map(
      authors.map((a) => [a.id, `${a.firstName} ${a.lastName}`.trim()]),
    );

    const items = POLICY_DEFINITIONS.map((definition): PolicyListItem => {
      const keyRows = rows.filter((r) => r.key === definition.key);
      // Day-level keys are in force from their exact day; all others from their month.
      const dayLevel = definition.dayLevelEffectiveFrom ?? false;
      const asOf = dayLevel ? today : currentMonth;
      const current = dayLevel ? currentByDay : currentByMonth;
      const inForce = keyRows.some((r) => r.effectiveFrom.getTime() <= asOf.getTime());
      const history = [...keyRows]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((row) => {
          const earlier = rows.filter((r) => r.createdAt.getTime() < row.createdAt.getTime());
          return {
            id: row.id,
            effectiveFrom: ymd(row.effectiveFrom),
            value: row.value,
            previousValue: resolvePolicyValues(earlier, row.effectiveFrom)[definition.key],
            reason: row.reason,
            createdAt: row.createdAt.toISOString(),
            createdBy: authorById.has(row.createdById)
              ? { id: row.createdById, name: authorById.get(row.createdById)! }
              : null,
          };
        });
      const scheduled = [...keyRows]
        .filter((r) => r.effectiveFrom.getTime() > asOf.getTime())
        .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime())
        .map((r) => ({ effectiveFrom: ymd(r.effectiveFrom), value: r.value }));
      return {
        key: definition.key,
        group: definition.group,
        kind: definition.kind,
        options: definition.options ?? null,
        adminOnly: definition.adminOnly,
        informational: definition.informational ?? false,
        locked: definition.locked ?? false,
        immediate: definition.immediate ?? false,
        dayLevelEffectiveFrom: dayLevel,
        defaultValue: POLICY_DEFAULTS[definition.key],
        currentValue: current[definition.key],
        currentSource: inForce ? 'SETTING' : 'DEFAULT',
        scheduled,
        history,
      };
    });

    return {
      canEdit: this.canEdit(roles),
      canEditAdminOnly: roles.includes(SYSTEM_ADMINISTRATOR_ROLE),
      currentMonth: ymd(currentMonth),
      items,
    };
  }

  async preview(ctx: Ctx, key: string, effectiveFromRaw: string): Promise<PolicyPreviewResult> {
    const definition = this.requireDefinition(key);
    if (definition.immediate) {
      return { affectedRuns: [] };
    }
    const effectiveFrom = this.parseEffectiveFrom(effectiveFromRaw, definition);
    const affectedRuns = await this.affectedRuns(ctx.companyId, definition, effectiveFrom);
    if (!this.rewritesAttendance(definition)) {
      return { affectedRuns };
    }
    const until = await this.nextVersionMonthIndex(ctx.companyId, definition, effectiveFrom);
    return {
      affectedRuns,
      attendanceRecalc: await this.attendanceRecalcJobs.preview(
        ctx.companyId,
        policyMonthStart(effectiveFrom),
        until,
      ),
    };
  }

  async save(ctx: Ctx, key: string, input: SavePolicyInput): Promise<SavePolicyResult> {
    const definition = this.requireDefinition(key);
    const roles = await this.roleNames(ctx);
    if (!this.canEdit(roles)) {
      throw new ForbiddenException(
        'Only an HR Manager, Local HR Manager, or System Administrator can change policies',
      );
    }
    if (definition.adminOnly && !roles.includes(SYSTEM_ADMINISTRATOR_ROLE)) {
      throw new ForbiddenException('Only a System Administrator can change this policy');
    }
    if (definition.locked) {
      throw new BadRequestException('This policy is fixed and cannot be changed yet');
    }
    const reason = input.reason?.trim() ?? '';
    if (reason.length < 3) {
      throw new BadRequestException('A reason is required');
    }
    // Immediate keys: dated to the current month so the next read sees them;
    // the latest version in a month wins (createdAt tie-break).
    const effectiveFrom = definition.immediate
      ? policyMonthStart(todayInAddisUtc())
      : this.parseEffectiveFrom(input.effectiveFrom, definition);
    const error = definition.validate(input.value);
    if (error) {
      throw new BadRequestException(`${definition.key}: ${error}`);
    }
    const rows = await this.rows(ctx.companyId);
    const snapshot = resolvePolicyValues(rows, effectiveFrom);
    const crossError = validateAgainstSnapshot(definition.key, input.value, snapshot);
    if (crossError) {
      throw new BadRequestException(`${definition.key}: ${crossError}`);
    }

    const affected = definition.immediate
      ? []
      : await this.affectedRuns(ctx.companyId, definition, effectiveFrom);
    if (affected.length > 0 && !input.confirmAffectedRuns) {
      throw new ConflictException({
        message:
          'This change reaches months that already have payroll runs. Confirm to save: open runs are marked stale, approved/paid runs are marked "review required". Nothing is recalculated automatically.',
        code: 'POLICY_AFFECTS_PAYROLL_RUNS',
        affectedRuns: affected,
      });
    }

    const previousValue = snapshot[definition.key];
    const created = await this.prisma.policySetting.create({
      data: {
        companyId: ctx.companyId,
        key: definition.key,
        value: input.value as Prisma.InputJsonValue,
        effectiveFrom,
        reason,
        createdById: ctx.userId,
      },
    });
    invalidatePolicyCache(this.prisma, ctx.companyId);
    await this.markAffectedRuns(affected, definition.key, ymd(effectiveFrom));

    await this.audit.create(
      this.audit.buildFromRequestContext({
        userId: ctx.userId,
        companyId: ctx.companyId,
        module: 'policy_settings',
        action: 'update',
        recordType: 'policy_setting',
        recordId: created.id,
        beforeValue: { key: definition.key, value: previousValue } as Prisma.InputJsonValue,
        afterValue: {
          key: definition.key,
          value: input.value,
          effectiveFrom: ymd(effectiveFrom),
          reason,
          affectedRuns: affected.map((r) => `${r.runNumber} (${r.effect})`),
        } as Prisma.InputJsonValue,
      }),
    );
    this.logger.log(
      `[PolicySettings] ${definition.key} from ${ymd(effectiveFrom)} saved by ${ctx.userId}; ${affected.length} run(s) affected`,
    );

    const jobId = this.rewritesAttendance(definition)
      ? await this.startAttendanceRecalc(ctx, definition, effectiveFrom)
      : undefined;

    const list = await this.list(ctx);
    const item = list.items.find((i) => i.key === definition.key)!;
    return jobId ? { ...item, jobId } : item;
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private rewritesAttendance(definition: PolicyDefinition): boolean {
    return ATTENDANCE_RECALC_POLICY_KEYS.includes(definition.key);
  }

  /**
   * Creates the background recalculation job for a saved version. The loop runs
   * after this returns; a failure to start it never undoes the saved policy.
   */
  private async startAttendanceRecalc(
    ctx: Ctx,
    definition: PolicyDefinition,
    effectiveFrom: Date,
  ): Promise<string | undefined> {
    try {
      const until = await this.nextVersionMonthIndex(ctx.companyId, definition, effectiveFrom);
      const started = await this.attendanceRecalcJobs.enqueue({
        companyId: ctx.companyId,
        userId: ctx.userId,
        policyKey: definition.key,
        fromMonthStart: policyMonthStart(effectiveFrom),
        untilMonthIndexExclusive: until,
      });
      return started?.jobId;
    } catch (error) {
      this.logger.error(
        `[PolicySettings] ${definition.key}: could not start attendance recalculation: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Exclusive month index up to which this version governs attendance (Infinity
   * when no later version exists). A later day-level version that starts mid-month
   * leaves the first days of its own month under this version, so that month is
   * still included.
   */
  private async nextVersionMonthIndex(
    companyId: string,
    definition: PolicyDefinition,
    effectiveFrom: Date,
  ): Promise<number> {
    const nextVersion = await this.prisma.policySetting.findFirst({
      where: { companyId, key: definition.key, effectiveFrom: { gt: effectiveFrom } },
      orderBy: { effectiveFrom: 'asc' },
      select: { effectiveFrom: true },
    });
    if (!nextVersion) {
      return Number.POSITIVE_INFINITY;
    }
    const index = monthIndex(
      nextVersion.effectiveFrom.getUTCFullYear(),
      nextVersion.effectiveFrom.getUTCMonth() + 1,
    );
    const startsMidMonth = nextVersion.effectiveFrom.getUTCDate() !== 1;
    return definition.dayLevelEffectiveFrom && startsMidMonth ? index + 1 : index;
  }

  private canEdit(roles: readonly string[]): boolean {
    return (
      roles.includes(HR_MANAGER_ROLE) ||
      roles.includes(LOCAL_HR_MANAGER_ROLE) ||
      roles.includes(SYSTEM_ADMINISTRATOR_ROLE)
    );
  }

  private async roleNames(ctx: Ctx): Promise<string[]> {
    const assignments = await this.prisma.userRole.findMany({
      where: {
        userId: ctx.userId,
        deletedAt: null,
        role: { companyId: ctx.companyId, deletedAt: null },
      },
      select: { role: { select: { name: true } } },
    });
    return assignments.map((a) => a.role.name);
  }

  private async rows(companyId: string): Promise<Array<PolicyVersionRow & { id: string; reason: string; createdById: string }>> {
    return this.prisma.policySetting.findMany({
      where: { companyId },
      select: {
        id: true,
        key: true,
        value: true,
        effectiveFrom: true,
        reason: true,
        createdById: true,
        createdAt: true,
      },
    });
  }

  private requireDefinition(key: string): PolicyDefinition {
    const definition = policyDefinition(key);
    if (!definition) {
      throw new BadRequestException(`Unknown policy "${key}"`);
    }
    return definition;
  }

  /**
   * Parses the effective date. Day-level keys accept any real calendar day
   * (YYYY-MM-DD, Africa/Addis_Ababa calendar); all others must be the 1st of a month.
   */
  private parseEffectiveFrom(raw: string, definition?: PolicyDefinition): Date {
    if (definition?.dayLevelEffectiveFrom) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw ?? '')) {
        throw new BadRequestException('effectiveFrom must be a calendar date (YYYY-MM-DD)');
      }
      try {
        return parseAddisYyyyMmDd(raw);
      } catch {
        throw new BadRequestException('effectiveFrom is not a valid calendar date');
      }
    }
    const match = /^(\d{4})-(\d{2})-01$/.exec(raw ?? '');
    if (!match) {
      throw new BadRequestException('effectiveFrom must be the first day of a month (YYYY-MM-01)');
    }
    const month = Number(match[2]);
    if (month < 1 || month > 12) {
      throw new BadRequestException('effectiveFrom has an invalid month');
    }
    return new Date(Date.UTC(Number(match[1]), month - 1, 1));
  }

  /**
   * Runs in months this version would govern: from effectiveFrom up to (not
   * including) the next later version of the same key. Informational policies
   * are not read by any calculation yet, so they affect no runs.
   */
  private async affectedRuns(
    companyId: string,
    definition: PolicyDefinition,
    effectiveFrom: Date,
  ): Promise<AffectedRun[]> {
    if (definition.informational) return [];
    const from = monthIndex(effectiveFrom.getUTCFullYear(), effectiveFrom.getUTCMonth() + 1);
    const until = await this.nextVersionMonthIndex(companyId, definition, effectiveFrom);
    const runs = await this.prisma.payrollRun.findMany({
      where: {
        companyId,
        deletedAt: null,
        status: { in: [...OPEN_RUN_STATUSES, ...LOCKED_RUN_STATUSES] },
      },
      select: { id: true, runNumber: true, month: true, year: true, status: true },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
    });
    return runs
      .filter((r) => {
        const idx = monthIndex(r.year, r.month);
        return idx >= from && idx < until;
      })
      .map((r) => ({
        ...r,
        effect: (LOCKED_RUN_STATUSES as readonly string[]).includes(r.status)
          ? 'REVIEW_REQUIRED'
          : 'STALE',
      }));
  }

  private async markAffectedRuns(runs: AffectedRun[], key: string, effectiveFrom: string): Promise<void> {
    const stale = runs.filter((r) => r.effect === 'STALE').map((r) => r.id);
    const review = runs.filter((r) => r.effect === 'REVIEW_REQUIRED').map((r) => r.id);
    if (stale.length > 0) {
      await this.prisma.payrollRun.updateMany({
        where: { id: { in: stale } },
        data: { attendanceSnapshotStale: true },
      });
    }
    if (review.length > 0) {
      await this.prisma.payrollRun.updateMany({
        where: { id: { in: review } },
        data: {
          policyReviewRequired: true,
          policyReviewNote: `Policy "${key}" changed from ${effectiveFrom}. Review this run; it was not recalculated.`,
        },
      });
    }
  }
}
