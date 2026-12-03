import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { LeaveRequestStatus, LeaveType } from '@prisma/client';
import { LeaveService } from './leave.service';

const COMPANY = 'company-cc';
const HR = 'hr-cc-1';
const LEAVE_ID = 'leave-cc-1';

function buildLeaveService(): {
  service: LeaveService;
  reverseLeaveUsed: ReturnType<typeof jest.fn>;
} {
  const reverseLeaveUsed = jest.fn(async () => {});
  const prisma = {
    leaveRequest: {
      findFirst: jest.fn(async () => ({
        id: LEAVE_ID,
        requestNumber: 'LV-CC-1001',
        employeeId: 'user-cc-1001',
        leaveType: LeaveType.ANNUAL,
        startDate: new Date('2026-08-04T00:00:00.000Z'),
        endDate: new Date('2026-08-04T00:00:00.000Z'),
        days: { toNumber: () => 1 },
        reason: 'Attendance review',
        status: LeaveRequestStatus.APPROVED,
        source: 'ATTENDANCE_REVIEW',
        periods: [
          {
            startDate: new Date('2026-08-04T00:00:00.000Z'),
            endDate: new Date('2026-08-04T00:00:00.000Z'),
            days: { toNumber: () => 1 },
            dayPortion: 'FULL',
          },
        ],
      })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };

  const service = new LeaveService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { reverseLeaveUsed } as never,
  );

  return { service, reverseLeaveUsed };
}

describe('LeaveService.cancelApprovedFromAttendanceReview', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reverses USED ledger entries when attendance-review leave is cancelled', async () => {
    const { service, reverseLeaveUsed } = buildLeaveService();

    await service.cancelApprovedFromAttendanceReview({
      leaveId: LEAVE_ID,
      companyId: COMPANY,
      actorUserId: HR,
      reason: 'Removed from attendance review',
    });

    expect(reverseLeaveUsed).toHaveBeenCalledWith(LEAVE_ID, HR);
  });
});