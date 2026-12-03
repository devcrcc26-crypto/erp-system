import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  AttendanceMonthStatus,
  FieldMovementReason,
  Gender,
  LeaveType,
  Nationality,
} from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import { AttendanceReviewRecordingService } from './attendance-review-recording.service';
import type { AttendanceReviewRecordType } from '../dtos/attendance-review-recording.dto';

jest.mock('../utils/attendance-recalc-policy.util', () => ({
  isPayrollMonthLocked: jest.fn(),
  markPayrollAttendanceSnapshotStale: jest.fn(),
}));

import {
  isPayrollMonthLocked,
  markPayrollAttendanceSnapshotStale,
} from '../utils/attendance-recalc-policy.util';

const mockIsPayrollMonthLocked =
  isPayrollMonthLocked as jest.MockedFunction<typeof isPayrollMonthLocked>;
const mockMarkPayrollAttendanceSnapshotStale =
  markPayrollAttendanceSnapshotStale as jest.MockedFunction<
    typeof markPayrollAttendanceSnapshotStale
  >;

const COMPANY = 'company-cc';
const HR = 'f0000000-0000-4000-8000-000000000099';
const MONTH = 8;
const YEAR = 2026;
const DAY = '2026-08-04';
const REASON = 'Recorded during monthly attendance review';

const EMP1 = 'f1111111-1111-4111-8111-111111110001';
const EMP2 = 'f2222222-2222-4222-8222-222222220002';
const EMP3 = 'f3333333-3333-4333-8333-333333330003';

type EmployeeRow = {
  id: string;
  employeeId: string;
  gender: Gender;
  nationality: Nationality;
};

const EMPLOYEE_ROWS: Record<string, EmployeeRow> = {
  [EMP1]: {
    id: EMP1,
    employeeId: 'CC-1001',
    gender: Gender.MALE,
    nationality: Nationality.ETHIOPIAN,
  },
  [EMP2]: {
    id: EMP2,
    employeeId: 'CC-1002',
    gender: Gender.MALE,
    nationality: Nationality.ETHIOPIAN,
  },
  [EMP3]: {
    id: EMP3,
    employeeId: 'CC-1003',
    gender: Gender.MALE,
    nationality: Nationality.ETHIOPIAN,
  },
};

interface RecordingMocks {
  leaveService: {
    createApprovedFromAttendanceReview: ReturnType<typeof jest.fn>;
    previewAttendanceReviewBalanceImpact: ReturnType<typeof jest.fn>;
    cancelApprovedFromAttendanceReview: ReturnType<typeof jest.fn>;
    updateApprovedFromAttendanceReview: ReturnType<typeof jest.fn>;
  };
  workFromHomeService: {
    applyEmployeesFromAttendanceReview: ReturnType<typeof jest.fn>;
    removeEmployeeFromAttendanceReviewDay: ReturnType<typeof jest.fn>;
  };
  siteAssignmentService: {
    createApprovedFromAttendanceReview: ReturnType<typeof jest.fn>;
    cancelApprovedFromAttendanceReview: ReturnType<typeof jest.fn>;
  };
  attendanceService: {
    createApprovedFieldMovementFromAttendanceReview: ReturnType<typeof jest.fn>;
    cancelFieldMovementFromAttendanceReview: ReturnType<typeof jest.fn>;
    recalculateEmployeeMonth: ReturnType<typeof jest.fn>;
  };
  workScheduleService: {
    getDayKind: ReturnType<typeof jest.fn>;
  };
  dayCoverage: {
    findCovers: ReturnType<typeof jest.fn>;
  };
  onBehalfService: {
    recordOnBehalfCreate: ReturnType<typeof jest.fn>;
  };
  auditService: {
    create: ReturnType<typeof jest.fn>;
  };
  notificationService: {
    send: ReturnType<typeof jest.fn>;
  };
  prisma: {
    attendanceMonthlyApproval: { findUnique: ReturnType<typeof jest.fn> };
    user: { findMany: ReturnType<typeof jest.fn> };
    attendanceDailyLog: { findMany: ReturnType<typeof jest.fn> };
    leaveRequest: { findFirst: ReturnType<typeof jest.fn> };
    siteAssignment: { findFirst: ReturnType<typeof jest.fn> };
    workFromHomeDay: { findFirst: ReturnType<typeof jest.fn> };
    fieldMovementLog: { findFirst: ReturnType<typeof jest.fn> };
  };
}

function buildRecordingService(options?: {
  monthStatus?: AttendanceMonthStatus;
  fmLogsByKey?: Map<string, { id: string; dayStatus: string; flag: string }>;
}): { service: AttendanceReviewRecordingService; mocks: RecordingMocks } {
  const monthStatus = options?.monthStatus ?? AttendanceMonthStatus.REVIEWED;

  const leaveService = {
    createApprovedFromAttendanceReview: jest.fn(async () => ({
      leaveId: 'leave-1',
      requestNumber: 'LV-CC-0001',
      warnings: [],
    })),
    previewAttendanceReviewBalanceImpact: jest.fn(async () => ({
      balanceLeaveType: LeaveType.ANNUAL,
      affectsBalance: true,
      days: 1,
      years: [
        {
          year: 2026,
          remainingBefore: 10,
          requestedDays: 1,
          remainingAfter: 9,
        },
      ],
    })),
    cancelApprovedFromAttendanceReview: jest.fn(async () => {}),
    updateApprovedFromAttendanceReview: jest.fn(async () => ({
      leaveId: 'leave-1',
      requestNumber: 'LV-CC-0001',
      warnings: [],
    })),
  };

  const workFromHomeService = {
    applyEmployeesFromAttendanceReview: jest.fn(async (input: {
      employeeIds: string[];
      dates: Date[];
    }) => ({
      dayIds: input.dates.map((_date, index) => `wfh-day-${index + 1}`),
    })),
    removeEmployeeFromAttendanceReviewDay: jest.fn(async () => {}),
  };

  const siteAssignmentService = {
    createApprovedFromAttendanceReview: jest.fn(async () => ({
      id: 'site-1',
      requestNumber: 'SA-CC-0001',
    })),
    cancelApprovedFromAttendanceReview: jest.fn(async () => {}),
  };

  const attendanceService = {
    createApprovedFieldMovementFromAttendanceReview: jest.fn(async () => ({
      logId: 'fm-log-1',
      requestNumber: 'FM-CC-0001',
    })),
    cancelFieldMovementFromAttendanceReview: jest.fn(async () => {}),
    recalculateEmployeeMonth: jest.fn(async () => {}),
  };

  const workScheduleService = {
    getDayKind: jest.fn(async () => 'WORKING'),
  };

  const dayCoverage = {
    findCovers: jest.fn(async () => []),
  };

  const onBehalfService = {
    recordOnBehalfCreate: jest.fn(async () => {}),
  };

  const auditService = {
    create: jest.fn(async () => {}),
  };

  const notificationService = {
    send: jest.fn(async () => {}),
  };

  const fmLogsByKey =
    options?.fmLogsByKey ??
    new Map([
      [
        `${EMP1}:${DAY}`,
        {
          id: 'daily-log-fm-1',
          dayStatus: 'ABSENT',
          flag: 'MISSING_CLOCK_IN',
        },
      ],
    ]);

  const prisma = {
    attendanceMonthlyApproval: {
      findUnique: jest.fn(async () => ({ status: monthStatus })),
    },
    user: {
      findMany: jest.fn(async (args: unknown) => {
        const ids = (args as { where: { id: { in: string[] } } }).where.id.in;
        return ids
          .map((id) => EMPLOYEE_ROWS[id])
          .filter((row): row is EmployeeRow => row !== undefined);
      }),
    },
    attendanceDailyLog: {
      findMany: jest.fn(async () =>
        [...fmLogsByKey.entries()].map(([key, log]) => {
          const [employeeId, dateKey] = key.split(':');
          return {
            id: log.id,
            date: new Date(`${dateKey}T00:00:00.000Z`),
            dayStatus: log.dayStatus,
            flag: log.flag,
            record: {
              employeeId,
              companyId: COMPANY,
              month: MONTH,
              year: YEAR,
            },
          };
        }),
      ),
    },
    leaveRequest: { findFirst: jest.fn(async () => null) },
    siteAssignment: { findFirst: jest.fn(async () => null) },
    workFromHomeDay: { findFirst: jest.fn(async () => null) },
    fieldMovementLog: { findFirst: jest.fn(async () => null) },
  };

  const service = new AttendanceReviewRecordingService(
    prisma as never,
    leaveService as never,
    workFromHomeService as never,
    siteAssignmentService as never,
    attendanceService as never,
    workScheduleService as never,
    dayCoverage as never,
    onBehalfService as never,
    auditService as never,
    notificationService as never,
  );

  return {
    service,
    mocks: {
      leaveService,
      workFromHomeService,
      siteAssignmentService,
      attendanceService,
      workScheduleService,
      dayCoverage,
      onBehalfService,
      auditService,
      notificationService,
      prisma,
    },
  };
}

function baseCreateDto(
  type: AttendanceReviewRecordType,
): Record<string, unknown> {
  const common = {
    type,
    employeeIds: [EMP1],
    dates: [DAY],
    reason: REASON,
  };
  switch (type) {
    case 'LEAVE':
      return { ...common, leaveType: LeaveType.ANNUAL, dayPortion: 'FULL' };
    case 'WORK_FROM_HOME':
      return common;
    case 'SITE_ASSIGNMENT':
      return { ...common, siteName: 'Site Alpha' };
    case 'FIELD_MOVEMENT':
      return {
        ...common,
        fieldMovementReason: FieldMovementReason.FORGOT_CLOCK_IN,
        returnTime: '08:15',
        notes: 'Recorded during review',
      };
    default:
      return common;
  }
}

describe('AttendanceReviewRecordingService.record', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsPayrollMonthLocked.mockResolvedValue(false);
    mockMarkPayrollAttendanceSnapshotStale.mockResolvedValue(undefined);
  });

  const recordTypes: AttendanceReviewRecordType[] = [
    'LEAVE',
    'WORK_FROM_HOME',
    'SITE_ASSIGNMENT',
    'FIELD_MOVEMENT',
  ];

  it.each(recordTypes)(
    'records %s for one employee on one day with domain write, recalc, audit and notify',
    async (type) => {
      const { service, mocks } = buildRecordingService();

      const result = await service.record(
        MONTH,
        YEAR,
        baseCreateDto(type) as never,
        COMPANY,
        HR,
      );

      expect(result.success).toBe(true);
      expect(result.created).toHaveLength(1);
      expect(mocks.attendanceService.recalculateEmployeeMonth).toHaveBeenCalledWith(
        EMP1,
        COMPANY,
        MONTH,
        YEAR,
      );
      expect(mocks.auditService.create).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'ATTENDANCE_REVIEW_RECORD_CREATE' }),
      );
      expect(mocks.onBehalfService.recordOnBehalfCreate).toHaveBeenCalledTimes(
        1,
      );
      expect(mocks.notificationService.send).toHaveBeenCalledTimes(1);

      if (type === 'LEAVE') {
        expect(
          mocks.leaveService.createApprovedFromAttendanceReview,
        ).toHaveBeenCalledTimes(1);
      }
      if (type === 'WORK_FROM_HOME') {
        expect(
          mocks.workFromHomeService.applyEmployeesFromAttendanceReview,
        ).toHaveBeenCalledTimes(1);
      }
      if (type === 'SITE_ASSIGNMENT') {
        expect(
          mocks.siteAssignmentService.createApprovedFromAttendanceReview,
        ).toHaveBeenCalledTimes(1);
      }
      if (type === 'FIELD_MOVEMENT') {
        expect(
          mocks.attendanceService.createApprovedFieldMovementFromAttendanceReview,
        ).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('fails bulk record (3 employees × 3 days) when one day has coverage conflict', async () => {
    const dates = ['2026-08-04', '2026-08-05', '2026-08-06'];
    const { service, mocks } = buildRecordingService();
    mocks.dayCoverage.findCovers.mockImplementation(
      async (_companyId, employeeId) => {
        if (employeeId === EMP2) {
          return [
            {
              module: 'LEAVE',
              date: '2026-08-05',
              reference: 'LV-CC-9999',
            },
          ];
        }
        return [];
      },
    );

    const result = await service.record(
      MONTH,
      YEAR,
      {
        type: 'WORK_FROM_HOME',
        employeeIds: [EMP1, EMP2, EMP3],
        dates,
        reason: REASON,
      } as never,
      COMPANY,
      HR,
    );

    expect(result.success).toBe(false);
    expect(result.created).toEqual([]);
    expect(
      mocks.workFromHomeService.applyEmployeesFromAttendanceReview,
    ).not.toHaveBeenCalled();
    expect(
      mocks.leaveService.createApprovedFromAttendanceReview,
    ).not.toHaveBeenCalled();
    expect(
      result.failures.some(
        (failure) =>
          failure.employeeNumber === 'CC-1002' &&
          failure.date === '2026-08-05',
      ),
    ).toBe(true);
  });

  it('splits SITE_ASSIGNMENT non-contiguous dates into one create per range', async () => {
    const { service, mocks } = buildRecordingService();
    const dates = ['2026-08-04', '2026-08-06', '2026-08-08'];

    const result = await service.record(
      MONTH,
      YEAR,
      {
        type: 'SITE_ASSIGNMENT',
        employeeIds: [EMP1],
        dates,
        siteName: 'Site Beta',
        reason: REASON,
      } as never,
      COMPANY,
      HR,
    );

    expect(result.success).toBe(true);
    expect(
      mocks.siteAssignmentService.createApprovedFromAttendanceReview,
    ).toHaveBeenCalledTimes(3);
  });

  it('rejects FIELD_MOVEMENT when the day is present with no flag', async () => {
    const fmLogs = new Map([
      [
        `${EMP1}:${DAY}`,
        { id: 'daily-log-present', dayStatus: 'PRESENT', flag: 'NONE' },
      ],
    ]);
    const { service, mocks } = buildRecordingService({ fmLogsByKey: fmLogs });

    const result = await service.record(
      MONTH,
      YEAR,
      baseCreateDto('FIELD_MOVEMENT') as never,
      COMPANY,
      HR,
    );

    expect(result.success).toBe(false);
    expect(
      mocks.attendanceService.createApprovedFieldMovementFromAttendanceReview,
    ).not.toHaveBeenCalled();
    expect(result.failures[0]?.message).toContain('no absence or flag');
  });

  it('refuses recording when the attendance month is APPROVED', async () => {
    const { service } = buildRecordingService({
      monthStatus: AttendanceMonthStatus.APPROVED,
    });

    await expect(
      service.record(
        MONTH,
        YEAR,
        baseCreateDto('LEAVE') as never,
        COMPANY,
        HR,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('still records when payroll is locked and marks snapshot stale', async () => {
    mockIsPayrollMonthLocked.mockResolvedValue(true);
    const { service, mocks } = buildRecordingService();

    const result = await service.record(
      MONTH,
      YEAR,
      baseCreateDto('LEAVE') as never,
      COMPANY,
      HR,
    );

    expect(result.success).toBe(true);
    expect(result.payrollWarning).toBe(true);
    expect(mockMarkPayrollAttendanceSnapshotStale).toHaveBeenCalledWith(
      mocks.prisma,
      COMPANY,
      MONTH,
      YEAR,
    );
  });

  it('merges WFH employees that share the same dates into one apply call', async () => {
    const { service, mocks } = buildRecordingService();

    await service.record(
      MONTH,
      YEAR,
      {
        type: 'WORK_FROM_HOME',
        employeeIds: [EMP1, EMP2],
        dates: [DAY],
        reason: REASON,
      } as never,
      COMPANY,
      HR,
    );

    expect(
      mocks.workFromHomeService.applyEmployeesFromAttendanceReview,
    ).toHaveBeenCalledTimes(1);
    expect(
      mocks.workFromHomeService.applyEmployeesFromAttendanceReview,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        employeeIds: expect.arrayContaining([EMP1, EMP2]),
      }),
    );
  });
});

describe('AttendanceReviewRecordingService.remove', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsPayrollMonthLocked.mockResolvedValue(false);
  });

  it('cancels leave through the domain service (ledger reverse delegated)', async () => {
    const { service, mocks } = buildRecordingService();
    mocks.prisma.leaveRequest.findFirst.mockResolvedValue({
      employeeId: EMP1,
      requestNumber: 'LV-CC-0001',
      periods: [
        {
          startDate: new Date(`${DAY}T00:00:00.000Z`),
          endDate: new Date(`${DAY}T00:00:00.000Z`),
        },
      ],
    });

    await service.remove(
      {
        type: 'LEAVE',
        id: 'leave-cc-1',
        reason: 'Recorded in error',
      } as never,
      COMPANY,
      HR,
    );

    expect(
      mocks.leaveService.cancelApprovedFromAttendanceReview,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ leaveId: 'leave-cc-1', actorUserId: HR }),
    );
    expect(mocks.auditService.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ATTENDANCE_REVIEW_RECORD_REMOVE' }),
    );
  });
});