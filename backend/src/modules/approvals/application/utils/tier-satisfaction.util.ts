import type { ApprovalTierDecision } from '@prisma/client';

/**
 * Decisions that count as a tier being finished (before conditions are
 * considered). Mirrors ApprovalsService.tierIsSatisfied.
 */
const SATISFIED_DECISIONS: ReadonlyArray<ApprovalTierDecision> = [
  'APPROVED',
  'SKIPPED',
];

/** Minimal tier shape needed to evaluate first-tier satisfaction. */
export interface TierSatisfactionInput {
  tierOrder: number;
  decision: ApprovalTierDecision;
  /** Raw `conditions` JSON column of the approval tier. */
  conditions: unknown;
}

/**
 * True when every stored tier condition is resolved and at least one exists.
 * Malformed entries (not an object, or without text) are ignored, matching
 * the approvals service condition parser.
 */
function allConditionsResolved(conditionsJson: unknown): boolean {
  if (!Array.isArray(conditionsJson)) {
    return false;
  }
  let count = 0;
  for (const item of conditionsJson) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const text = String(record.text ?? '');
    if (!text) {
      continue;
    }
    count += 1;
    if (!record.resolved) {
      return false;
    }
  }
  return count > 0;
}

/**
 * Whether a single tier decision is satisfied: APPROVED / SKIPPED, or
 * CONDITIONALLY_APPROVED with every condition resolved.
 */
export function isTierDecisionSatisfied(
  decision: ApprovalTierDecision,
  conditionsJson: unknown,
): boolean {
  if (SATISFIED_DECISIONS.includes(decision)) {
    return true;
  }
  if (decision === 'CONDITIONALLY_APPROVED') {
    return allConditionsResolved(conditionsJson);
  }
  return false;
}

/**
 * Whether the first tier (lowest tierOrder) of an approval chain is
 * satisfied. An empty chain is never satisfied.
 */
export function isFirstTierSatisfied(
  tiers: ReadonlyArray<TierSatisfactionInput>,
): boolean {
  if (tiers.length === 0) {
    return false;
  }
  let first = tiers[0];
  for (const tier of tiers) {
    if (tier.tierOrder < first.tierOrder) {
      first = tier;
    }
  }
  return isTierDecisionSatisfied(first.decision, first.conditions);
}
