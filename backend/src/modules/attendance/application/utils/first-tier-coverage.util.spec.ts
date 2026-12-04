import { describe, expect, it } from '@jest/globals';
import {
  isFirstTierSatisfied,
  isTierDecisionSatisfied,
} from '../../../approvals/application/utils/tier-satisfaction.util';
import {
  buildDayDeductionContext,
  loadDeductionDataForMonth,
  type EmployeeDeductionProfile,
} from './attendance-day-deduction.context';
import {
  dayDeduction,
  type DayDeductionDayInput,
  type DayDeductionResult,
} from './day-deduction.util';
import { isFirstTierCoverageActive } from './first-tier-coverage.util';

const MONTH = 8;
const YEAR = 2026;
/** Tuesday - a normal duty day in the default Mon-Sat schedule. */
const DUTY_KEY = '2026-08-11';
const DUTY_DATE = new Date(Date.UTC(2026, 7, 11));

const employee: EmployeeDeductionProfile = {
  id: 'emp-tesfaye',
  departmentId: null,
  nationality: 'ETHIOPIAN',
  attendanceMode: 'SCANNER',
};

type TierRow = { tierOrder: number; decision: string; conditions: unknown };

function tier(
  tierOrder: number,
  decision: string,
  conditions: unknown = [],
): TierRow {
  return { tierOrder, decision, conditions };
}

const resolvedCondition = {
  text: 'Provide medical note',
  resolved: true,
  createdBy: 'mgr',
  createdAt: '2026-08-10T08:00:00.000Z',
};
const unresolvedCondition = { ...resolvedCondition, resolved: false };

/** First tier approved, second tier still pending. */
const firstTierApproved = [tier(1, 'APPROVED'), tier(2, 'PENDING')];

interface FakeRows {
  approvedLeave?: unknown[];
  openLeave?: unknown[];
  approvedSite?: unknown[];
  openSite?: unknown[];
  openWfhRequests?: unknown[];
  fieldMovementEntries?: unknown[];
}

type LoaderDb = Parameters<typeof loadDeductionDataForMonth>[0];

/** Minimal Prisma stand-in: only the reads loadDeductionDataForMonth performs. */
function fakeDb(rows: FakeRows): LoaderDb {
  const isApprovedQuery = (args: { where: { status?: unknown } }): boolean =>
    args.where.status === 'APPROVED';
  const db = {
    publicHoliday: { findMany: async (): Promise<unknown[]> => [] },
    workFromHomeDay: { findMany: async (): Promise<unknown[]> => [] },
    leaveRequest: {
      findMany: async (args: {
        where: { status?: unknown };
      }): Promise<unknown[]> =>
        isApprovedQuery(args) ? (rows.approvedLeave ?? []) : (rows.openLeave ?? []),
    },
    siteAssignment: {
      findMany: async (args: {
        where: { status?: unknown };
      }): Promise<unknown[]> =>
        isApprovedQuery(args) ? (rows.approvedSite ?? []) : (rows.openSite ?? []),
    },
    approvalRequest: {
      findMany: async (): Promise<unknown[]> => rows.openWfhRequests ?? [],
    },
    fieldMovementEntry: {
      findMany: async (): Promise<unknown[]> => rows.fieldMovementEntries ?? [],
    },
  };
  return db as unknown as LoaderDb;
}

function leaveRow(opts: {
  id: string;
  leaveType: string;
  tiers: TierRow[];
  requestStatus?: string;
}): unknown {
  return {
    id: opts.id,
    approvalRequestId: `ar-${opts.id}`,
    leaveType: opts.leaveType,
    periods: [
      {
        startDate: DUTY_DATE,
        endDate: DUTY_DATE,
        dayPortion: 'FULL',
      },
    ],
    approvalRequest: {
      status: opts.requestStatus ?? 'IN_REVIEW',
      tiers: opts.tiers,
    },
  };
}

async function evaluate(
  rows: FakeRows,
  input: Partial<DayDeductionDayInput> = {},
  dailyLogIds: Map<string, string> = new Map(),
): Promise<DayDeductionResult> {
  const data = await loadDeductionDataForMonth(
    fakeDb(rows),
    'company-1',
    employee,
    MONTH,
    YEAR,
    dailyLogIds,
  );
  const context = buildDayDeductionContext(employee, data);
  return dayDeduction(
    DUTY_DATE,
    {
      date: DUTY_DATE,
      clockIn: null,
      clockOut: null,
      isLastExportDay: false,
      scheduledEnd: '17:30',
      ...input,
    },
    context,
  );
}

describe('tier satisfaction util', () => {
  it('APPROVED and SKIPPED satisfy a tier; PENDING / RETURNED / REJECTED do not', () => {
    expect(isTierDecisionSatisfied('APPROVED', [])).toBe(true);
    expect(isTierDecisionSatisfied('SKIPPED', [])).toBe(true);
    expect(isTierDecisionSatisfied('PENDING', [])).toBe(false);
    expect(isTierDecisionSatisfied('RETURNED', [])).toBe(false);
    expect(isTierDecisionSatisfied('REJECTED', [])).toBe(false);
  });

  it('CONDITIONALLY_APPROVED needs at least one condition and all resolved', () => {
    expect(
      isTierDecisionSatisfied('CONDITIONALLY_APPROVED', [resolvedCondition]),
    ).toBe(true);
    expect(
      isTierDecisionSatisfied('CONDITIONALLY_APPROVED', [
        resolvedCondition,
        unresolvedCondition,
      ]),
    ).toBe(false);
    expect(isTierDecisionSatisfied('CONDITIONALLY_APPROVED', [])).toBe(false);
    expect(isTierDecisionSatisfied('CONDITIONALLY_APPROVED', null)).toBe(false);
  });

  it('isFirstTierSatisfied judges the lowest tierOrder regardless of array order', () => {
    expect(
      isFirstTierSatisfied([
        { tierOrder: 2, decision: 'PENDING', conditions: [] },
        { tierOrder: 1, decision: 'APPROVED', conditions: [] },
      ]),
    ).toBe(true);
    expect(
      isFirstTierSatisfied([
        { tierOrder: 1, decision: 'PENDING', conditions: [] },
        { tierOrder: 2, decision: 'APPROVED', conditions: [] },
      ]),
    ).toBe(false);
    expect(isFirstTierSatisfied([])).toBe(false);
  });

  it('open request statuses only: RETURNED / REJECTED / CANCELLED never cover', () => {
    const tiers = [tier(1, 'APPROVED')] as never;
    for (const status of ['SUBMITTED', 'IN_REVIEW', 'PENDING']) {
      expect(isFirstTierCoverageActive({ status, tiers })).toBe(true);
    }
    for (const status of ['RETURNED', 'REJECTED', 'CANCELLED', 'DRAFT', 'APPROVED']) {
      expect(isFirstTierCoverageActive({ status, tiers })).toBe(false);
    }
  });
});

describe('first-tier approval attendance coverage', () => {
  it('leave with only tier 1 approved → LEAVE (0) + FIRST_TIER_APPROVED meta', async () => {
    const result = await evaluate({
      openLeave: [
        leaveRow({ id: 'lv-abebe', leaveType: 'ANNUAL', tiers: firstTierApproved }),
      ],
    });
    expect(result.status).toBe('LEAVE');
    expect(result.deduction).toBe(0);
    expect(result.coverageState).toBe('FIRST_TIER_APPROVED');
    expect(result.coverageRequestId).toBe('ar-lv-abebe');
  });

  it('fully approved leave stays FULLY_APPROVED', async () => {
    const result = await evaluate({
      approvedLeave: [
        {
          id: 'lv-done',
          approvalRequestId: 'ar-done',
          leaveType: 'ANNUAL',
          periods: [{ startDate: DUTY_DATE, endDate: DUTY_DATE, dayPortion: 'FULL' }],
        },
      ],
    });
    expect(result.status).toBe('LEAVE');
    expect(result.coverageState).toBe('FULLY_APPROVED');
    expect(result.coverageRequestId).toBe('ar-done');
  });

  it('after coverage is removed (request returned / no open leave) → ABSENT', async () => {
    const returned = await evaluate({
      openLeave: [
        leaveRow({
          id: 'lv-returned',
          leaveType: 'ANNUAL',
          tiers: [tier(1, 'RETURNED'), tier(2, 'PENDING')],
          requestStatus: 'RETURNED',
        }),
      ],
    });
    expect(returned.status).toBe('ABSENT');
    expect(returned.deduction).toBe(1);
    expect(returned.coverageState).toBeUndefined();

    // Even an old first-tier approval is ignored once the request is RETURNED.
    const stale = await evaluate({
      openLeave: [
        leaveRow({
          id: 'lv-stale',
          leaveType: 'ANNUAL',
          tiers: firstTierApproved,
          requestStatus: 'RETURNED',
        }),
      ],
    });
    expect(stale.status).toBe('ABSENT');

    const none = await evaluate({});
    expect(none.status).toBe('ABSENT');
    expect(none.deduction).toBe(1);
  });

  it('WFH with tier 1 approved → WORK_FROM_HOME + FIRST_TIER_APPROVED meta', async () => {
    const result = await evaluate({
      openWfhRequests: [
        {
          id: 'ar-wfh-1',
          status: 'IN_REVIEW',
          formData: { employeeId: employee.id, dates: [DUTY_KEY] },
          tiers: firstTierApproved,
        },
      ],
    });
    expect(result.status).toBe('WORK_FROM_HOME');
    expect(result.deduction).toBe(0);
    expect(result.coverageState).toBe('FIRST_TIER_APPROVED');
    expect(result.coverageRequestId).toBe('ar-wfh-1');
  });

  it('WFH request returned or without first-tier approval is not covered', async () => {
    const pending = await evaluate({
      openWfhRequests: [
        {
          id: 'ar-wfh-2',
          status: 'SUBMITTED',
          formData: { employeeId: employee.id, dates: [DUTY_KEY] },
          tiers: [tier(1, 'PENDING'), tier(2, 'PENDING')],
        },
      ],
    });
    expect(pending.status).toBe('ABSENT');

    const returned = await evaluate({
      openWfhRequests: [
        {
          id: 'ar-wfh-3',
          status: 'RETURNED',
          formData: { employeeId: employee.id, dates: [DUTY_KEY] },
          tiers: firstTierApproved,
        },
      ],
    });
    expect(returned.status).toBe('ABSENT');
  });

  it('field movement with tier 1 approved → PRESENT (0); pending without approval → FIELD_MOVEMENT_PENDING', async () => {
    const logIds = new Map([[DUTY_KEY, 'daily-log-1']]);
    const entry = (tiers: TierRow[]): unknown => ({
      dailyLogId: 'daily-log-1',
      reason: 'FORGOT_CLOCK_OUT',
      status: 'SUBMITTED',
      log: {
        id: 'fm-log-1',
        status: 'SUBMITTED',
        approvalRequestId: 'ar-fm-1',
        approvalRequest: { status: 'IN_REVIEW', tiers },
      },
    });
    const oneScan = { clockIn: '08:00', clockOut: null };

    const covered = await evaluate(
      { fieldMovementEntries: [entry(firstTierApproved)] },
      oneScan,
      logIds,
    );
    expect(covered.status).toBe('PRESENT');
    expect(covered.deduction).toBe(0);
    expect(covered.coverageState).toBe('FIRST_TIER_APPROVED');
    expect(covered.coverageRequestId).toBe('ar-fm-1');

    const pending = await evaluate(
      { fieldMovementEntries: [entry([tier(1, 'PENDING'), tier(2, 'PENDING')])] },
      oneScan,
      logIds,
    );
    expect(pending.status).toBe('FIELD_MOVEMENT_PENDING');
    expect(pending.deduction).toBe(0.5);
    expect(pending.coverageState).toBeUndefined();
  });

  it('field movement FIELD_VISIT with no punches + tier 1 approved → PRESENT (0)', async () => {
    const logIds = new Map([[DUTY_KEY, 'daily-log-1']]);
    const covered = await evaluate(
      {
        fieldMovementEntries: [
          {
            dailyLogId: 'daily-log-1',
            reason: 'FIELD_VISIT',
            status: 'SUBMITTED',
            log: {
              id: 'fm-log-visit',
              status: 'SUBMITTED',
              approvalRequestId: 'ar-fm-visit',
              approvalRequest: { status: 'IN_REVIEW', tiers: firstTierApproved },
            },
          },
        ],
      },
      { clockIn: null, clockOut: null },
      logIds,
    );
    expect(covered.status).toBe('PRESENT');
    expect(covered.deduction).toBe(0);
    expect(covered.coverageState).toBe('FIRST_TIER_APPROVED');
    expect(covered.coverageRequestId).toBe('ar-fm-visit');
  });

  it('unresolved conditional approval does not cover; resolved conditions do', async () => {
    const unresolved = await evaluate({
      openLeave: [
        leaveRow({
          id: 'lv-cond-open',
          leaveType: 'ANNUAL',
          tiers: [
            tier(1, 'CONDITIONALLY_APPROVED', [unresolvedCondition]),
            tier(2, 'PENDING'),
          ],
        }),
      ],
    });
    expect(unresolved.status).toBe('ABSENT');

    const resolved = await evaluate({
      openLeave: [
        leaveRow({
          id: 'lv-cond-done',
          leaveType: 'ANNUAL',
          tiers: [
            tier(1, 'CONDITIONALLY_APPROVED', [resolvedCondition]),
            tier(2, 'PENDING'),
          ],
        }),
      ],
    });
    expect(resolved.status).toBe('LEAVE');
    expect(resolved.coverageState).toBe('FIRST_TIER_APPROVED');
  });

  it('unpaid leave with tier 1 approved → UNPAID_LEAVE deduction 1 + meta', async () => {
    const result = await evaluate({
      openLeave: [
        leaveRow({ id: 'lv-unpaid', leaveType: 'UNPAID', tiers: firstTierApproved }),
      ],
    });
    expect(result.status).toBe('UNPAID_LEAVE');
    expect(result.deduction).toBe(1);
    expect(result.coverageState).toBe('FIRST_TIER_APPROVED');
    expect(result.coverageRequestId).toBe('ar-lv-unpaid');
  });

  it('site assignment with tier 1 approved → ON_SITE + FIRST_TIER_APPROVED meta', async () => {
    const result = await evaluate({
      openSite: [
        {
          id: 'sa-1',
          approvalRequestId: 'ar-sa-1',
          startDate: DUTY_DATE,
          endDate: DUTY_DATE,
          siteName: 'Bole Tower',
          approvalRequest: { status: 'IN_REVIEW', tiers: firstTierApproved },
        },
      ],
    });
    expect(result.status).toBe('ON_SITE');
    expect(result.siteName).toBe('Bole Tower');
    expect(result.coverageState).toBe('FIRST_TIER_APPROVED');
    expect(result.coverageRequestId).toBe('ar-sa-1');
  });

  it('fully approved coverage wins over first-tier coverage on the same date', async () => {
    const result = await evaluate({
      approvedLeave: [
        {
          id: 'lv-final',
          approvalRequestId: 'ar-final',
          leaveType: 'ANNUAL',
          periods: [{ startDate: DUTY_DATE, endDate: DUTY_DATE, dayPortion: 'FULL' }],
        },
      ],
      openLeave: [
        leaveRow({ id: 'lv-open', leaveType: 'ANNUAL', tiers: firstTierApproved }),
      ],
    });
    expect(result.status).toBe('LEAVE');
    expect(result.coverageState).toBe('FULLY_APPROVED');
    expect(result.coverageRequestId).toBe('ar-final');
  });
});
