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
  tiers?: Array<{ tierOrder: number; decision: string; conditions?: unknown }>;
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
            tiers,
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
  it('EXPLAINED_APPROVED: approved field movement with matching reason', () => {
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
    expect(result).toEqual([
      {
        flag: 'MISSING_CLOCK_OUT',
        state: 'EXPLAINED_APPROVED',
        reasonCode: 'FORGOT_CLOCK_OUT',
        requestNumber: 'FM-0042',
        approvalRequestId: 'ar-1',
        fieldMovementLogId: 'fm-log-1',
      },
    ]);
  });

  it('FIRST_TIER_APPROVED: open request with first tier approved', () => {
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
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      flag: 'MISSING_CLOCK_OUT',
      state: 'FIRST_TIER_APPROVED',
      reasonCode: 'FORGOT_CLOCK_OUT',
      requestNumber: 'FM-0001',
    });
  });

  it('PENDING: explanation submitted but not approved', () => {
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
    expect(result[0]).toMatchObject({
      flag: 'MISSING_CLOCK_OUT',
      state: 'PENDING',
      reasonCode: 'FORGOT_CLOCK_OUT',
    });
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

  it('POLICY_NOT_COUNTED: missing punch with missingPunchCountsAsHalfAbsent off', () => {
    const result = resolveFlagResolutions(
      day({
        dayStatus: 'PRESENT',
        missingPunchCountsAsHalfAbsent: false,
        fieldMovementEntries: [],
      }),
    );
    expect(result[0]).toMatchObject({
      flag: 'MISSING_CLOCK_OUT',
      state: 'POLICY_NOT_COUNTED',
      reasonCode: null,
      requestNumber: null,
    });
  });

  it('two flags: missing clock-in explained, early leave unexplained', () => {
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
        flag: 'MISSING_CLOCK_IN',
        state: 'EXPLAINED_APPROVED',
        reasonCode: 'FORGOT_CLOCK_IN',
        requestNumber: 'FM-0099',
        approvalRequestId: 'ar-1',
        fieldMovementLogId: 'fm-log-1',
      },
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
});
