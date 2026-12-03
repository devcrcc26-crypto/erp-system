import {
  isFirstTierSatisfied,
  type TierSatisfactionInput,
} from '../../../approvals/application/utils/tier-satisfaction.util';
import type { CoverageMeta } from './day-deduction.util';

/**
 * Approval request statuses that are still "open" (submitted, awaiting
 * further tiers). RETURNED / REJECTED / CANCELLED / DRAFT never cover a day.
 */
export const OPEN_COVERAGE_REQUEST_STATUSES = [
  'SUBMITTED',
  'IN_REVIEW',
  'PENDING',
] as const;

/** True for SUBMITTED / IN_REVIEW / PENDING approval request statuses. */
export function isOpenCoverageRequestStatus(status: string): boolean {
  return (OPEN_COVERAGE_REQUEST_STATUSES as ReadonlyArray<string>).includes(
    status,
  );
}

/** Source-record statuses (leave / site / field movement) that may be open. */
export const OPEN_COVERAGE_SOURCE_STATUSES = ['SUBMITTED', 'IN_REVIEW'] as const;

/** Approval request with the tiers needed to judge first-tier coverage. */
export interface CoverageApprovalRequest {
  status: string;
  tiers: ReadonlyArray<TierSatisfactionInput>;
}

/**
 * True when the request is open (SUBMITTED / IN_REVIEW / PENDING) and its
 * first tier is approved (or conditionally approved with every condition
 * resolved). Unresolved conditions, returned and rejected requests are not
 * covered.
 */
export function isFirstTierCoverageActive(
  request: CoverageApprovalRequest | null | undefined,
): boolean {
  if (!request) {
    return false;
  }
  return (
    isOpenCoverageRequestStatus(request.status) &&
    isFirstTierSatisfied(request.tiers)
  );
}

/**
 * Per-date coverage provenance for one coverage source. FULLY_APPROVED
 * always wins over FIRST_TIER_APPROVED on the same date.
 */
export class DateCoverageLedger {
  private readonly full = new Map<string, string | null>();
  private readonly firstTier = new Map<string, string | null>();

  /** Records a date covered by a fully approved request / applied row. */
  markFullyApproved(dateKey: string, requestId: string | null): void {
    if (!this.full.has(dateKey)) {
      this.full.set(dateKey, requestId);
    }
  }

  /** Records a date covered by an open request whose first tier approved. */
  markFirstTier(dateKey: string, requestId: string | null): void {
    if (!this.firstTier.has(dateKey)) {
      this.firstTier.set(dateKey, requestId);
    }
  }

  /**
   * Coverage meta for the date. With `preferFullyApproved` false the
   * first-tier entry is returned even when a fully approved one exists
   * (used when a merged half-day portion depends on the open request).
   */
  get(dateKey: string, preferFullyApproved = true): CoverageMeta | null {
    if (preferFullyApproved && this.full.has(dateKey)) {
      return {
        state: 'FULLY_APPROVED',
        requestId: this.full.get(dateKey) ?? null,
      };
    }
    if (this.firstTier.has(dateKey)) {
      return {
        state: 'FIRST_TIER_APPROVED',
        requestId: this.firstTier.get(dateKey) ?? null,
      };
    }
    if (this.full.has(dateKey)) {
      return {
        state: 'FULLY_APPROVED',
        requestId: this.full.get(dateKey) ?? null,
      };
    }
    return null;
  }

  /** Every date key with any coverage. */
  keys(): string[] {
    return [...new Set([...this.full.keys(), ...this.firstTier.keys()])];
  }
}

/** Inclusive UTC date keys (YYYY-MM-DD) of [start, end] clamped to the month. */
export function clampedDateKeys(
  start: Date,
  end: Date,
  monthStart: Date,
  monthEnd: Date,
  toKey: (date: Date) => string,
): string[] {
  const keys: string[] = [];
  const cursor = new Date(Math.max(start.getTime(), monthStart.getTime()));
  const last = Math.min(end.getTime(), monthEnd.getTime());
  while (cursor.getTime() <= last) {
    keys.push(toKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return keys;
}
