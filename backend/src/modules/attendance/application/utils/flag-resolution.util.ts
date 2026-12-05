import { isFirstTierCoverageActive } from './first-tier-coverage.util';

/** Punch / early-leave flags that can be explained by a field movement. */
export type PunchExplainFlag =
  | 'MISSING_CLOCK_IN'
  | 'MISSING_CLOCK_OUT'
  | 'EARLY_LEAVE';

/**
 * How a visible punch flag is resolved for display. Does not change
 * dayStatus, deduction or stored flag values.
 */
export type FlagResolutionState =
  | 'EXPLAINED_APPROVED'
  | 'FIRST_TIER_APPROVED'
  | 'PENDING'
  | 'UNEXPLAINED'
  | 'POLICY_NOT_COUNTED';

/** Field-movement reasons that explain a punch flag. */
export type FlagResolutionReasonCode =
  | 'FORGOT_CLOCK_IN'
  | 'FORGOT_CLOCK_OUT'
  | 'EARLY_LEAVE'
  | 'FIELD_VISIT';

export interface FlagResolution {
  flag: PunchExplainFlag;
  state: FlagResolutionState;
  reasonCode: FlagResolutionReasonCode | null;
  requestNumber: string | null;
  approvalRequestId: string | null;
  fieldMovementLogId: string | null;
}

/** Minimal field-movement entry shape used for resolution. */
export interface FlagResolutionEntry {
  reason: string;
  status?: string | null;
  log: {
    id: string;
    status: string;
    requestNumber: string;
    approvalRequestId?: string | null;
    approvalRequest?: {
      status: string;
      tiers: ReadonlyArray<{
        tierOrder: number;
        decision: string;
        conditions?: unknown;
      }>;
    } | null;
  };
}

/** Daily-log fields needed to decide which punch flags are visible. */
export interface FlagResolutionDayInput {
  dayStatus: string | null | undefined;
  isWeekend: boolean;
  isHoliday: boolean;
  flag: string;
  clockInLocal: string | null;
  clockOutLocal: string | null;
  correctedClockInLocal: string | null;
  correctedClockOutLocal: string | null;
  isLastExportDay: boolean;
  fieldMovementEntries?: ReadonlyArray<FlagResolutionEntry>;
  /**
   * When false, a one-punch MISSING_CLOCK_* flag is "not counted" under
   * missingPunchCountsAsHalfAbsent (unless an explanation covers it).
   */
  missingPunchCountsAsHalfAbsent: boolean;
}

const NO_PUNCH_EXPECTED = new Set([
  'NOT_EMPLOYED',
  'INACTIVE',
  'SUNDAY',
  'DAY_OFF',
  'WORKED_ON_DAY_OFF',
  'HOLIDAY',
  'LEAVE',
  'UNPAID_LEAVE',
  'WORK_FROM_HOME',
  'ON_SITE',
  'ENROLMENT_GRACE',
]);

const OPEN_ENTRY_STATUSES = new Set(['SUBMITTED', 'IN_REVIEW', 'PENDING']);
const APPROVED_STATUSES = new Set(['APPROVED']);

/** Reasons that explain each punch flag. */
export function matchingReasonsForFlag(
  flag: PunchExplainFlag,
): ReadonlyArray<FlagResolutionReasonCode> {
  switch (flag) {
    case 'MISSING_CLOCK_IN':
      return ['FORGOT_CLOCK_IN'];
    case 'MISSING_CLOCK_OUT':
      return ['FORGOT_CLOCK_OUT'];
    case 'EARLY_LEAVE':
      return ['EARLY_LEAVE', 'FIELD_VISIT'];
    default:
      return [];
  }
}

function effectiveStatus(entry: FlagResolutionEntry): string {
  return entry.status ?? entry.log.status;
}

function isApprovedEntry(entry: FlagResolutionEntry): boolean {
  return APPROVED_STATUSES.has(effectiveStatus(entry));
}

function isOpenEntry(entry: FlagResolutionEntry): boolean {
  const status = effectiveStatus(entry);
  return OPEN_ENTRY_STATUSES.has(status) || OPEN_ENTRY_STATUSES.has(entry.log.status);
}

function pickMatchingEntry(
  flag: PunchExplainFlag,
  entries: ReadonlyArray<FlagResolutionEntry>,
): FlagResolutionEntry | null {
  const reasons = new Set(matchingReasonsForFlag(flag));
  const matching = entries.filter((entry) => reasons.has(entry.reason as FlagResolutionReasonCode));
  if (matching.length === 0) {
    return null;
  }
  const approved = matching.find(isApprovedEntry);
  if (approved) {
    return approved;
  }
  const firstTier = matching.find(
    (entry) =>
      isOpenEntry(entry) &&
      isFirstTierCoverageActive(entry.log.approvalRequest ?? null),
  );
  if (firstTier) {
    return firstTier;
  }
  return matching.find(isOpenEntry) ?? matching[0] ?? null;
}

/** True when any non-draft field-movement explanation exists for the day. */
export function hasSubmittedExplanation(
  entries: ReadonlyArray<FlagResolutionEntry> | undefined,
): boolean {
  if (!entries || entries.length === 0) {
    return false;
  }
  return entries.some((entry) => isApprovedEntry(entry) || isOpenEntry(entry));
}

/**
 * Punch flags visible for the day (same rules as the shared frontend
 * resolveDayFlags for MISSING_CLOCK_* / EARLY_LEAVE).
 *
 * Missing clock-in / clock-out are never shown when the day is covered by
 * site / WFH / leave (or similar), or when any explanation has been submitted
 * for the day — stale stored flags are ignored in those cases.
 */
export function visiblePunchExplainFlags(
  day: FlagResolutionDayInput,
): PunchExplainFlag[] {
  const status = day.dayStatus ?? 'PRESENT';
  const coveredNoPunch = NO_PUNCH_EXPECTED.has(status);
  const explanationSubmitted = hasSubmittedExplanation(day.fieldMovementEntries);
  const expected =
    !day.isWeekend &&
    !day.isHoliday &&
    !coveredNoPunch &&
    !explanationSubmitted;
  const clockIn = day.correctedClockInLocal ?? day.clockInLocal;
  const clockOut = day.correctedClockOutLocal ?? day.clockOutLocal;
  const stored = day.flag === 'NONE' ? null : day.flag;
  const flags: PunchExplainFlag[] = [];

  // Covered / explained days: never surface missing-punch flags (ignore stored).
  if (!coveredNoPunch && !explanationSubmitted) {
    if (stored === 'MISSING_CLOCK_IN' || (expected && !clockIn)) {
      flags.push('MISSING_CLOCK_IN');
    }
    if (
      stored === 'MISSING_CLOCK_OUT' ||
      (expected && !clockOut && !day.isLastExportDay)
    ) {
      flags.push('MISSING_CLOCK_OUT');
    }
  }

  if (stored === 'EARLY_LEAVE') {
    flags.push('EARLY_LEAVE');
  }
  return flags;
}

function emptyResolution(flag: PunchExplainFlag): FlagResolution {
  return {
    flag,
    state: 'UNEXPLAINED',
    reasonCode: null,
    requestNumber: null,
    approvalRequestId: null,
    fieldMovementLogId: null,
  };
}

function fromEntry(
  flag: PunchExplainFlag,
  entry: FlagResolutionEntry,
  state: FlagResolutionState,
): FlagResolution {
  return {
    flag,
    state,
    reasonCode: entry.reason as FlagResolutionReasonCode,
    requestNumber: entry.log.requestNumber,
    approvalRequestId: entry.log.approvalRequestId ?? null,
    fieldMovementLogId: entry.log.id,
  };
}

/**
 * Resolves display state for each visible punch / early-leave flag on a day.
 * Priority: approved FM → first-tier FM → pending FM → policy not counted → unexplained.
 */
export function resolveFlagResolutions(
  day: FlagResolutionDayInput,
): FlagResolution[] {
  const entries = day.fieldMovementEntries ?? [];
  const clockIn = day.correctedClockInLocal ?? day.clockInLocal;
  const clockOut = day.correctedClockOutLocal ?? day.clockOutLocal;
  const onePunchMissing =
    (Boolean(clockIn) && !clockOut && !day.isLastExportDay) ||
    (!clockIn && Boolean(clockOut));

  return visiblePunchExplainFlags(day).map((flag) => {
    const entry = pickMatchingEntry(flag, entries);
    if (entry) {
      if (isApprovedEntry(entry)) {
        return fromEntry(flag, entry, 'EXPLAINED_APPROVED');
      }
      if (
        isOpenEntry(entry) &&
        isFirstTierCoverageActive(entry.log.approvalRequest ?? null)
      ) {
        return fromEntry(flag, entry, 'FIRST_TIER_APPROVED');
      }
      if (isOpenEntry(entry)) {
        return fromEntry(flag, entry, 'PENDING');
      }
    }

    if (
      (flag === 'MISSING_CLOCK_IN' || flag === 'MISSING_CLOCK_OUT') &&
      !day.missingPunchCountsAsHalfAbsent &&
      onePunchMissing
    ) {
      return { ...emptyResolution(flag), state: 'POLICY_NOT_COUNTED' };
    }

    return emptyResolution(flag);
  });
}
