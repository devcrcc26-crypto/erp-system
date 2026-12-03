import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { AttendanceMonthStatus } from '@prisma/client';
import { AttendanceService } from './attendance.service';

const COMPANY = 'company-cc';
const HR = 'hr-cc-1';
const EMPLOYEE = 'user-cc-1001';
const DAILY_LOG_ID = 'daily-log-1';
const RECORD_ID = 'record-1';
const MONTH = 8;
const YEAR = 2026;

function buildAttendanceForCorrectDailyLog(): {
  service: AttendanceService;
  recalculateAttendanceRecord: ReturnType<typeof jest.fn>;
  recalculateDailyLogFlag: ReturnType<typeof jest.fn>;
} {
  const approval = { status: AttendanceMonthStatus.REVIEWED };
  const dailyLog = {
    id: DAILY_LOG_ID,
    attendanceRecordId: RECORD_ID,
    clockInLocal: '08:00',
    clockOutLocal: '17:00',
    correctedClockInLocal: null,
    correctedClockOutLocal: null,
    record: {
      companyId: COMPANY,
      employeeId: EMPLOYEE,
      month: MONTH,
      year: YEAR,
      importBatch: { monthlyApproval: approval },
    },
  };

  const prisma = {
    attendanceDailyLog: {
      findFirst: jest.fn(async () => dailyLog),
      update: jest.fn(async (args: unknown) => {
        const data = (args as { data: Record<string, unknown> }).data;
        return { ...dailyLog, ...data };
      }),
      count: jest.fn(async () => 0),
    },
    attendanceDailyLogCorrection: {
      create: jest.fn(async () => ({ id: 'corr-1' })),
    },
    attendanceRecord: {
      update: jest.fn(async () => ({ id: RECORD_ID })),
    },
  };

  const service = new AttendanceService(
    prisma as never,
    {} as never,
    {} as never,
    { hasPermission: jest.fn(async () => false) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { register: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    { create: jest.fn(async () => {}) } as never,
  );

  const recalculateAttendanceRecord = jest.fn(async () => {});
  const recalculateDailyLogFlag = jest.fn(async () => {});

  Object.assign(service, {
    recalculateAttendanceRecord,
    recalculateDailyLogFlag,
  });

  return { service, recalculateAttendanceRecord, recalculateDailyLogFlag };
}

describe('AttendanceService.correctDailyLog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('recalculates the daily flag and attendance record after a correction', async () => {
    const { service, recalculateAttendanceRecord, recalculateDailyLogFlag } =
      buildAttendanceForCorrectDailyLog();

    await service.correctDailyLog(
      {
        dailyLogId: DAILY_LOG_ID,
        correctedClockInLocal: '08:30',
        correctionNote: 'Scanner misread',
      } as never,
      COMPANY,
      HR,
    );

    expect(recalculateDailyLogFlag).toHaveBeenCalledTimes(1);
    expect(recalculateAttendanceRecord).toHaveBeenCalledWith(
      EMPLOYEE,
      COMPANY,
      MONTH,
      YEAR,
    );
  });
});