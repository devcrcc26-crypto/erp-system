import { describe, expect, it } from 'vitest';
import {
  resolveDayFlags,
  type DayDisplaySource,
} from '@/components/modules/hr/attendance/attendance-day-display';

function log(overrides: Partial<DayDisplaySource> = {}): DayDisplaySource {
  return {
    dayStatus: 'HALF_ABSENT',
    flag: 'MISSING_CLOCK_OUT',
    flagResolved: false,
    isWeekend: false,
    isHoliday: false,
    clockInLocal: '08:00',
    clockOutLocal: null,
    correctedClockInLocal: null,
    correctedClockOutLocal: null,
    isLastExportDay: false,
    fieldMovementEntries: [],
    ...overrides,
  };
}

describe('resolveDayFlags', () => {
  it('hides missing clocks when a field-movement explanation is submitted', () => {
    expect(
      resolveDayFlags(
        log({
          fieldMovementEntries: [
            {
              id: 'e1',
              reason: 'FORGOT_CLOCK_OUT',
              status: 'SUBMITTED',
              log: { id: 'fm-1', status: 'SUBMITTED', requestNumber: 'FM-1' },
            },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('hides missing clocks on site / WFH / leave even with a stale stored flag', () => {
    expect(
      resolveDayFlags(
        log({
          dayStatus: 'ON_SITE',
          flag: 'MISSING_CLOCK_OUT',
          clockInLocal: null,
          clockOutLocal: null,
        }),
      ),
    ).toEqual([]);
    expect(
      resolveDayFlags(
        log({
          dayStatus: 'WORK_FROM_HOME',
          flag: 'MISSING_CLOCK_IN',
          clockInLocal: null,
          clockOutLocal: null,
        }),
      ),
    ).toEqual([]);
  });

  it('hides missing clocks when coveredByAttendanceRecord even if dayStatus is PRESENT', () => {
    expect(
      resolveDayFlags(log({ dayStatus: 'PRESENT', flag: 'MISSING_CLOCK_OUT' }), {
        coveredByAttendanceRecord: true,
      }),
    ).toEqual([]);
  });

  it('still shows unexplained missing clock-out', () => {
    expect(resolveDayFlags(log())).toEqual([
      { flag: 'MISSING_CLOCK_OUT', resolved: false },
    ]);
  });
});
