import { describe, expect, it } from '@jest/globals';
import {
  resolveFlagResolutions,
  type FlagResolutionDayInput,
  type FlagResolutionEntry,
} from './flag-resolution.util';

function entry(opts: {
  reason: string;
  status?: string;
  logStatus?: string;
  requestNumber?: string;
  approvalRequestId?: string | null;
  tiers?: Array<{
    tierOrder: number;
    decision: 'APPROVED' | 'PENDING' | 'CONDITIONALLY_APPROVED' | 'SKIPPED';
    conditions?: unknown;
  }>;
  requestStatus?: string;
}): FlagResolutionEntry {
  const tiers = opts.tiers;
  return {
    reason: opts.reason,
    status: opts.status,
    log: {
      id: 'fm-log-1',
      status: opts.logStatus ?? opts.status ?? 'SUBMITTED',
      requestNumber: opts.requestNumber ?? 'FM-0001',
      approvalRequestId: opts.approvalRequestId ?? 'ar-1',
      approvalRequest: tiers
        ? {
            status: opts.requestStatus ?? 'IN_REVIEW',
            tiers: tiers.map((tier) => ({
              tierOrder: tier.tierOrder,
              decision: tier.decision,
              conditions: tier.conditions ?? [],
            })),
          }
        : null,
    },
  };
}

function day(
  overrides: Partial<FlagResolutionDayInput> = {},
): FlagResolutionDayInput {
  return {
    dayStatus: 'HALF_ABSENT',
    isWeekend: false,
    isHoliday: false,
    flag: 'MISSING_CLOCK_OUT',
    clockInLocal: '08:00',
    clockOutLocal: null,
    correctedClockInLocal: null,
    correctedClockOutLocal: null,
    isLastExportDay: false,
    missingPunchCountsAsHalfAbsent: true,
    fieldMovementEntries: [],
    ...overrides,
  };
}

describe('resolveFlagResolutions', () => {
  it('hides missing clock-out when an approved explanation is submitted', () => {
    const result = resolveFlagResolutions(
      day({
        fieldMovementEntries: [
          entry({
            reason: 'FORGOT_CLOCK_OUT',
            status: 'APPROVED',
            logStatus: 'APPROVED',
            requestNumber: 'FM-0042',
          }),
        ],
      }),
    );
    expect(result).toEqual([]);
  });

  it('hides missing clock-out when first-tier explanation is submitted', () => {
    const result = resolveFlagResolutions(
      day({
        fieldMovementEntries: [
          entry({
            reason: 'FORGOT_CLOCK_OUT',
            status: 'SUBMITTED',
            logStatus: 'IN_REVIEW',
            tiers: [
              { tierOrder: 1, decision: 'APPROVED' },
              { tierOrder: 2, decision: 'PENDING' },
            ],
          }),
        ],
      }),
    );
    expect(result).toEqual([]);
  });

  it('hides missing clock-out when explanation is pending approval', () => {
    const result = resolveFlagResolutions(
      day({
        fieldMovementEntries: [
          entry({
            reason: 'FORGOT_CLOCK_OUT',
            status: 'SUBMITTED',
            logStatus: 'SUBMITTED',
            tiers: [
              { tierOrder: 1, decision: 'PENDING' },
              { tierOrder: 2, decision: 'PENDING' },
            ],
          }),
        ],
      }),
    );
    expect(result).toEqual([]);
  });

  it('hides missing clocks on site / WFH / leave even with a stale stored flag', () => {
    for (const dayStatus of ['ON_SITE', 'WORK_FROM_HOME', 'LEAVE'] as const) {
      const result = resolveFlagResolutions(
        day({
          dayStatus,
          flag: 'MISSING_CLOCK_OUT',
          clockInLocal: null,
          clockOutLocal: null,
        }),
      );
      expect(result).toEqual([]);
    }
  });

  it('hides missing clocks when any field-visit explanation is submitted', () => {
    const result = resolveFlagResolutions(
      day({
        dayStatus: 'PRESENT',
        flag: 'MISSING_CLOCK_IN',
        clockInLocal: null,
        clockOutLocal: null,
        fieldMovementEntries: [
          entry({
            reason: 'FIELD_VISIT',
            status: 'SUBMITTED',
            logStatus: 'SUBMITTED',
          }),
        ],
      }),
    );
    expect(result).toEqual([]);
  });

  it('UNEXPLAINED: no matching field movement', () => {
    const result = resolveFlagResolutions(day());
    expect(result).toEqual([
      {
        flag: 'MISSING_CLOCK_OUT',
        state: 'UNEXPLAINED',
        reasonCode: null,
        requestNumber: null,
        approvalRequestId: null,
        fieldMovementLogId: null,
      },
    ]);
  });

  it('hides missing punch when missingPunchCountsAsHalfAbsent is off', () => {
    const result = resolveFlagResolutions(
      day({
        dayStatus: 'PRESENT',
        missingPunchCountsAsHalfAbsent: false,
        fieldMovementEntries: [],
      }),
    );
    expect(result).toEqual([]);
  });

  it('hides missing clocks when coveredByAttendanceRecord even if dayStatus is PRESENT', () => {
    const result = resolveFlagResolutions(
      day({
        dayStatus: 'PRESENT',
        flag: 'MISSING_CLOCK_OUT',
        coveredByAttendanceRecord: true,
      }),
    );
    expect(result).toEqual([]);
  });

  it('two flags: missing clock-in explained (hidden), early leave unexplained', () => {
    const result = resolveFlagResolutions(
      day({
        dayStatus: 'HALF_ABSENT',
        flag: 'EARLY_LEAVE',
        clockInLocal: null,
        clockOutLocal: '15:00',
        fieldMovementEntries: [
          entry({
            reason: 'FORGOT_CLOCK_IN',
            status: 'APPROVED',
            logStatus: 'APPROVED',
            requestNumber: 'FM-0099',
          }),
        ],
      }),
    );
    expect(result).toEqual([
      {
        flag: 'EARLY_LEAVE',
        state: 'UNEXPLAINED',
        reasonCode: null,
        requestNumber: null,
        approvalRequestId: null,
        fieldMovementLogId: null,
      },
    ]);
  });

  it('EARLY_LEAVE with matching approved explanation → EXPLAINED_APPROVED note', () => {
    const result = resolveFlagResolutions(
      day({
        dayStatus: 'PRESENT',
        flag: 'EARLY_LEAVE',
        clockInLocal: '08:00',
        clockOutLocal: '15:00',
        fieldMovementEntries: [
          entry({
            reason: 'EARLY_LEAVE',
            status: 'APPROVED',
            logStatus: 'APPROVED',
            requestNumber: 'FM-0011',
          }),
        ],
      }),
    );
    expect(result).toEqual([
      {
        flag: 'EARLY_LEAVE',
        state: 'EXPLAINED_APPROVED',
        reasonCode: 'EARLY_LEAVE',
        requestNumber: 'FM-0011',
        approvalRequestId: 'ar-1',
        fieldMovementLogId: 'fm-log-1',
      },
    ]);
  });
});
