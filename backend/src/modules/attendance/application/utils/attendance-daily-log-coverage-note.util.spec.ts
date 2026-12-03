import { describe, expect, it } from '@jest/globals';
import {
  attachCoverageNotesToDailyLogs,
  mapFirstTierCoverageNotesByRequestId,
} from './attendance-daily-log-coverage-note.util';

describe('mapFirstTierCoverageNotesByRequestId', () => {
  it('uses tier 1 label as approver role', () => {
    const map = mapFirstTierCoverageNotesByRequestId([
      {
        id: 'req-1',
        requestNumber: 'LV-2026-001',
        tiers: [
          { tierOrder: 1, label: 'Reports to' },
          { tierOrder: 2, label: 'HR Manager' },
        ],
      },
    ]);
    expect(map.get('req-1')).toEqual({
      requestNumber: 'LV-2026-001',
      approverRole: 'Reports to',
    });
  });
});

describe('attachCoverageNotesToDailyLogs', () => {
  it('enriches only FIRST_TIER_APPROVED logs with a matching request', () => {
    const notes = mapFirstTierCoverageNotesByRequestId([
      {
        id: 'req-9',
        requestNumber: 'WFH-9',
        tiers: [{ tierOrder: 1, label: 'Supervisor' }],
      },
    ]);
    const result = attachCoverageNotesToDailyLogs(
      [
        {
          id: 'a',
          coverageState: 'FIRST_TIER_APPROVED',
          coverageRequestId: 'req-9',
        },
        {
          id: 'b',
          coverageState: 'FULLY_APPROVED',
          coverageRequestId: 'req-9',
        },
        { id: 'c', coverageState: null, coverageRequestId: null },
      ],
      notes,
    );
    expect(result[0]?.coverageNote).toEqual({
      requestNumber: 'WFH-9',
      approverRole: 'Supervisor',
    });
    expect(result[1]?.coverageNote).toBeUndefined();
    expect(result[2]?.coverageNote).toBeUndefined();
  });
});