import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProfileAttendanceDay,
  ProfileAttendanceMonth,
  ProfileAttendanceMonthDays,
} from '@/lib/api/attendance.types';
import EmployeeAttendanceProfileSection from './EmployeeAttendanceProfileSection';
import { ProfileAttendanceDayList } from './ProfileAttendanceDays';

// Tooltips observe their size; jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverStub);

const EMPLOYEE = 'employee-1';

const yearState: {
  data: { employeeId: string; year: number; months: ProfileAttendanceMonth[] };
} = { data: { employeeId: EMPLOYEE, year: 2026, months: [] } };
const monthState: { data: ProfileAttendanceMonthDays | undefined } = {
  data: undefined,
};

vi.mock('@/lib/query/attendance', () => ({
  useProfileAttendanceYear: () => ({
    data: yearState.data,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useProfileAttendanceMonth: () => ({
    data: monthState.data,
    isLoading: false,
    isError: false,
  }),
  useMyFlaggedDays: () => ({ data: undefined, refetch: vi.fn() }),
}));

vi.mock('@/hooks/use-profile-contract-period', () => ({
  useProfileContractPeriod: () => ({
    selected: null,
    periods: [],
    isLoading: false,
    setSelectedId: vi.fn(),
  }),
}));

vi.mock('@/components/modules/profile/FieldMovementForm', () => ({
  default: () => null,
}));

function day(overrides: Partial<ProfileAttendanceDay> = {}): ProfileAttendanceDay {
  return {
    id: 'day-1',
    date: '2026-11-03',
    dayStatus: 'PRESENT',
    isWeekend: false,
    isHoliday: false,
    holidayName: null,
    isHalfDay: false,
    clockInLocal: '08:00',
    clockOutLocal: '17:30',
    correctedClockInLocal: null,
    correctedClockOutLocal: null,
    recordedHours: 8.5,
    isLate: false,
    lateMinutes: 0,
    flag: 'NONE',
    flagResolved: false,
    isLastExportDay: false,
    siteAssignmentName: null,
    leaveType: null,
    coverageState: null,
    ...overrides,
  };
}

function month(overrides: Partial<ProfileAttendanceMonth> = {}): ProfileAttendanceMonth {
  return {
    month: 11,
    year: 2026,
    processed: true,
    leaveDays: 0,
    absentDays: 0,
    lateDays: 0,
    unresolvedFlagDays: 0,
    ...overrides,
  };
}

/** Labels payroll owns; none may appear on the profile's attendance tab. */
const PAYROLL_WORDING =
  /days attended|present days|paid days|payable hours|deduction|ded\./i;

describe('ProfileAttendanceDayList', () => {
  it('shows "On site" for a site assignment day with no scans', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({
            dayStatus: 'ON_SITE',
            clockInLocal: null,
            clockOutLocal: null,
            recordedHours: null,
            siteAssignmentName: 'Bole Tower',
          }),
        ]}
      />,
    );
    const row = screen.getByRole('listitem');
    expect(within(row).getByText('On site')).toBeInTheDocument();
    expect(within(row).getByText('Bole Tower')).toBeInTheDocument();
    // Nobody is expected at the clock on site: no missing-scan issue.
    expect(within(row).queryByText(/missing clock/i)).not.toBeInTheDocument();
  });

  it('shows "Leave" with its type for an approved leave day', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({
            dayStatus: 'LEAVE',
            clockInLocal: null,
            clockOutLocal: null,
            leaveType: 'ANNUAL',
          }),
        ]}
      />,
    );
    const row = screen.getByRole('listitem');
    expect(within(row).getByText('Leave')).toBeInTheDocument();
    expect(within(row).getByText('Annual leave')).toBeInTheDocument();
  });

  it('shows a corrected clock-out with the marker and the original in a tooltip', async () => {
    const user = userEvent.setup();
    render(
      <ProfileAttendanceDayList
        days={[day({ clockOutLocal: '16:10', correctedClockOutLocal: '17:30' })]}
      />,
    );
    const row = screen.getByRole('listitem');
    expect(within(row).getByText('17:30')).toBeInTheDocument();
    expect(within(row).queryByText('16:10')).not.toBeInTheDocument();

    const marker = within(row).getByRole('img', { name: 'Corrected clock time' });
    await user.hover(marker);
    await waitFor(() =>
      expect(screen.getByText('Corrected from 16:10')).toBeInTheDocument(),
    );
  });

  it('shows issues only when there is one, as a note under the status', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({ id: 'clean' }),
          day({
            id: 'missing-out',
            date: '2026-11-04',
            clockOutLocal: null,
            flag: 'MISSING_CLOCK_OUT',
            flagResolutions: [
              {
                flag: 'MISSING_CLOCK_OUT',
                state: 'UNEXPLAINED',
                reasonCode: null,
                requestNumber: null,
                approvalRequestId: null,
                fieldMovementLogId: null,
              },
            ],
          }),
        ]}
      />,
    );
    const [clean, missingOut] = screen.getAllByRole('listitem');
    expect(within(clean!).queryByText(/missing|early|scanned/i)).not.toBeInTheDocument();
    expect(within(missingOut!).getByText('Missing clock-out')).toBeInTheDocument();
  });

  it('EXPLAINED_APPROVED: grey note with reason and request number', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({
            clockOutLocal: null,
            flag: 'MISSING_CLOCK_OUT',
            flagResolutions: [
              {
                flag: 'MISSING_CLOCK_OUT',
                state: 'EXPLAINED_APPROVED',
                reasonCode: 'FORGOT_CLOCK_OUT',
                requestNumber: 'FM-0042',
                approvalRequestId: 'ar-1',
                fieldMovementLogId: 'fm-1',
              },
            ],
          }),
        ]}
      />,
    );
    const row = screen.getByRole('listitem');
    expect(
      within(row).getByText(/Missing clock-out · Explained: Forgot to clock out/),
    ).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'FM-0042' })).toHaveAttribute(
      'href',
      '/approvals/ar-1',
    );
    expect(within(row).queryByRole('img', { hidden: true })).not.toBeInTheDocument();
  });

  it('FIRST_TIER_APPROVED: grey supervisor pending-HR note', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({
            clockOutLocal: null,
            flag: 'MISSING_CLOCK_OUT',
            flagResolutions: [
              {
                flag: 'MISSING_CLOCK_OUT',
                state: 'FIRST_TIER_APPROVED',
                reasonCode: 'FORGOT_CLOCK_OUT',
                requestNumber: 'FM-0001',
                approvalRequestId: 'ar-1',
                fieldMovementLogId: 'fm-1',
              },
            ],
          }),
        ]}
      />,
    );
    expect(
      screen.getByText(
        'Missing clock-out · Explanation approved by supervisor – pending HR',
      ),
    ).toBeInTheDocument();
  });

  it('PENDING: amber explanation-pending note', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({
            clockOutLocal: null,
            flag: 'MISSING_CLOCK_OUT',
            flagResolutions: [
              {
                flag: 'MISSING_CLOCK_OUT',
                state: 'PENDING',
                reasonCode: 'FORGOT_CLOCK_OUT',
                requestNumber: 'FM-0001',
                approvalRequestId: 'ar-1',
                fieldMovementLogId: 'fm-1',
              },
            ],
          }),
        ]}
      />,
    );
    expect(
      screen.getByText('Missing clock-out · Explanation pending approval'),
    ).toBeInTheDocument();
  });

  it('UNEXPLAINED: amber flag label with warning icon', () => {
    const { container } = render(
      <ProfileAttendanceDayList
        days={[
          day({
            clockOutLocal: null,
            flag: 'MISSING_CLOCK_OUT',
            flagResolutions: [
              {
                flag: 'MISSING_CLOCK_OUT',
                state: 'UNEXPLAINED',
                reasonCode: null,
                requestNumber: null,
                approvalRequestId: null,
                fieldMovementLogId: null,
              },
            ],
          }),
        ]}
      />,
    );
    expect(screen.getByText('Missing clock-out')).toBeInTheDocument();
    expect(container.querySelector('.erp-att-flag-res--amber svg')).not.toBeNull();
  });

  it('POLICY_NOT_COUNTED: grey not-counted note', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({
            dayStatus: 'PRESENT',
            clockOutLocal: null,
            flag: 'MISSING_CLOCK_OUT',
            flagResolutions: [
              {
                flag: 'MISSING_CLOCK_OUT',
                state: 'POLICY_NOT_COUNTED',
                reasonCode: null,
                requestNumber: null,
                approvalRequestId: null,
                fieldMovementLogId: null,
              },
            ],
          }),
        ]}
      />,
    );
    expect(
      screen.getByText('Missing clock-out · Not counted under current policy'),
    ).toBeInTheDocument();
  });

  it('two flags: grey explained note and amber unexplained note', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({
            clockInLocal: null,
            clockOutLocal: '15:00',
            flag: 'EARLY_LEAVE',
            flagResolutions: [
              {
                flag: 'MISSING_CLOCK_IN',
                state: 'EXPLAINED_APPROVED',
                reasonCode: 'FORGOT_CLOCK_IN',
                requestNumber: 'FM-0099',
                approvalRequestId: 'ar-9',
                fieldMovementLogId: 'fm-9',
              },
              {
                flag: 'EARLY_LEAVE',
                state: 'UNEXPLAINED',
                reasonCode: null,
                requestNumber: null,
                approvalRequestId: null,
                fieldMovementLogId: null,
              },
            ],
          }),
        ]}
      />,
    );
    const row = screen.getByRole('listitem');
    expect(
      within(row).getByText(/Missing clock-in · Explained: Forgot to clock in/),
    ).toBeInTheDocument();
    expect(within(row).getByText('Early departure')).toBeInTheDocument();
    expect(row.querySelector('.erp-att-flag-res--grey')).not.toBeNull();
    expect(row.querySelector('.erp-att-flag-res--amber')).not.toBeNull();
  });

  it('mutes day off and holiday rows and keeps absent rows unshaded', () => {
    render(
      <ProfileAttendanceDayList
        days={[
          day({ id: 'off', dayStatus: 'DAY_OFF', isWeekend: true, clockInLocal: null, clockOutLocal: null }),
          day({
            id: 'holiday',
            date: '2026-11-05',
            dayStatus: 'HOLIDAY',
            isHoliday: true,
            holidayName: 'Adwa Victory Day',
            clockInLocal: null,
            clockOutLocal: null,
          }),
          day({ id: 'absent', date: '2026-11-06', dayStatus: 'ABSENT', clockInLocal: null, clockOutLocal: null }),
        ]}
      />,
    );
    const [off, holiday, absent] = screen.getAllByRole('listitem');
    expect(off).toHaveClass('erp-profile-att-day--muted');
    expect(holiday).toHaveClass('erp-profile-att-day--muted');
    expect(within(holiday!).getByText('Adwa Victory Day')).toBeInTheDocument();
    expect(absent).not.toHaveClass('erp-profile-att-day--muted');
    expect(absent!.className).not.toMatch(/absent/);
    expect(within(absent!).getByText('Absent')).toBeInTheDocument();
    // Schedule shows as grey text under the date, never on days off.
    expect(within(absent!).getByText('Working day')).toBeInTheDocument();
    expect(within(off!).queryByText('Working day')).not.toBeInTheDocument();
  });
});

describe('EmployeeAttendanceProfileSection', () => {
  beforeEach(() => {
    monthState.data = undefined;
  });

  it('counts an absent day as 1 and a half-absent day as 0.5', () => {
    yearState.data.months = [
      month({ month: 10, absentDays: 1 }),
      month({ month: 11, absentDays: 0.5, lateDays: 2 }),
    ];
    render(<EmployeeAttendanceProfileSection employeeId={EMPLOYEE} isOwnProfile />);

    const absentCard = screen.getAllByText('Absent days')[0]!.closest('article')!;
    expect(within(absentCard).getByText('1.5')).toBeInTheDocument();
    const lateCard = screen.getAllByText('Late days')[0]!.closest('article')!;
    expect(within(lateCard).getByText('2')).toBeInTheDocument();
  });

  it('shows only Month, Leave days, Absent days and Late days columns', () => {
    yearState.data.months = [month()];
    render(<EmployeeAttendanceProfileSection employeeId={EMPLOYEE} isOwnProfile />);

    const headers = screen
      .getAllByRole('columnheader')
      .map((cell) => cell.textContent?.trim())
      .filter(Boolean);
    expect(headers).toEqual(['Month', 'Leave days', 'Absent days', 'Late days']);
  });

  it('says the month is not processed instead of showing raw scans', async () => {
    const user = userEvent.setup();
    yearState.data.months = [month({ processed: false })];
    monthState.data = { month: 11, year: 2026, processed: false, days: [] };
    render(<EmployeeAttendanceProfileSection employeeId={EMPLOYEE} isOwnProfile />);

    await user.click(screen.getByText('November'));
    expect(
      await screen.findByText("Attendance for this month hasn't been processed yet"),
    ).toBeInTheDocument();
  });

  it('never shows days attended, present / paid days, payable hours or deductions', async () => {
    const user = userEvent.setup();
    yearState.data.months = [month({ absentDays: 1, leaveDays: 1, lateDays: 1 })];
    monthState.data = {
      month: 11,
      year: 2026,
      processed: true,
      days: [
        day({ dayStatus: 'ABSENT', clockInLocal: null, clockOutLocal: null }),
        day({ id: 'late', date: '2026-11-04', isLate: true, lateMinutes: 12 }),
      ],
    };
    const { container } = render(
      <EmployeeAttendanceProfileSection employeeId={EMPLOYEE} isOwnProfile={false} />,
    );
    await user.click(screen.getByText('November'));
    await screen.findByText('12 min');

    expect(container.textContent).not.toMatch(PAYROLL_WORDING);
  });
});
