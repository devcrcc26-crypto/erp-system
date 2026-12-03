export interface AttendanceDailyLogCoverageNote {
  requestNumber?: string;
  approverRole?: string;
}

export interface ApprovalRequestCoverageRow {
  id: string;
  requestNumber: string;
  tiers: ReadonlyArray<{ tierOrder: number; label: string }>;
}

/**
 * Maps approval requests to tooltip fields for first-tier-covered attendance days.
 */
export function mapFirstTierCoverageNotesByRequestId(
  requests: ReadonlyArray<ApprovalRequestCoverageRow>,
): Map<string, AttendanceDailyLogCoverageNote> {
  const map = new Map<string, AttendanceDailyLogCoverageNote>();
  for (const request of requests) {
    const tierOne =
      request.tiers.find((tier) => tier.tierOrder === 1) ??
      [...request.tiers].sort((a, b) => a.tierOrder - b.tierOrder)[0];
    map.set(request.id, {
      requestNumber: request.requestNumber,
      approverRole: tierOne?.label,
    });
  }
  return map;
}

export interface DailyLogWithCoverageFields {
  coverageState?: string | null;
  coverageRequestId?: string | null;
}

/**
 * Attaches {@link AttendanceDailyLogCoverageNote} to daily logs covered at tier 1 only.
 */
export function attachCoverageNotesToDailyLogs<T extends DailyLogWithCoverageFields>(
  logs: ReadonlyArray<T>,
  notesByRequestId: ReadonlyMap<string, AttendanceDailyLogCoverageNote>,
): Array<T & { coverageNote?: AttendanceDailyLogCoverageNote }> {
  return logs.map((log) => {
    if (
      log.coverageState !== 'FIRST_TIER_APPROVED' ||
      !log.coverageRequestId
    ) {
      return log;
    }
    const coverageNote = notesByRequestId.get(log.coverageRequestId);
    return coverageNote ? { ...log, coverageNote } : log;
  });
}