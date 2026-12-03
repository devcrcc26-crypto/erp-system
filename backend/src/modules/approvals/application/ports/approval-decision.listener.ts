/**
 * Listener interface for modules that react to final approval decisions.
 */
export type ApprovalFinalDecision = 'APPROVED' | 'REJECTED' | 'RETURNED';

/**
 * Non-terminal approval changes that can alter day coverage (e.g. attendance):
 * - FIRST_TIER_APPROVED: the first tier became satisfied while the request stays open.
 * - RESUBMITTED: a returned request re-entered the chain.
 */
export type ApprovalCoverageEvent = 'FIRST_TIER_APPROVED' | 'RESUBMITTED';

export interface ApprovalDecisionListener {
  onApprovalDecision(
    approvalRequestId: string,
    decision: ApprovalFinalDecision,
  ): Promise<void>;

  /**
   * Optional hook fired after an intermediate (non-final) approval change.
   */
  onApprovalCoverageChanged?(
    approvalRequestId: string,
    event: ApprovalCoverageEvent,
  ): Promise<void>;
}

/** Nest DI token for optional leave (or other) finalization handlers. */
export const APPROVAL_DECISION_LISTENER = 'APPROVAL_DECISION_LISTENER';
