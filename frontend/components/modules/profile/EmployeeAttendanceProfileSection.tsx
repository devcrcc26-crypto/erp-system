'use client';

import { useMemo, useState } from 'react';
import { Button, Select, Skeleton } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { CalendarDays } from 'lucide-react';
import DataTable from '@/components/ui/DataTable/DataTable';
import FieldMovementForm from '@/components/modules/profile/FieldMovementForm';
import ProfileAttendanceMonthDays from '@/components/modules/profile/ProfileAttendanceDays';
import ProfileContractPeriodSelect from '@/components/modules/profile/ProfileContractPeriodSelect';
import {
  ProfileEmptyState,
  ProfileNotice,
  ProfileSection,
  ProfileStatCard,
} from '@/components/modules/profile/profile-display';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import { useProfileContractPeriod } from '@/hooks/use-profile-contract-period';
import type {
  FlaggedDay,
  ProfileAttendanceMonth,
} from '@/lib/api/attendance.types';
import {
  useMyFlaggedDays,
  useProfileAttendanceYear,
} from '@/lib/query/attendance';
import {
  calendarYearsInContractPeriod,
  monthOverlapsContractPeriod,
  type ProfileContractPeriod,
} from '@/lib/utils/contract-period';

const P = 'pages.hr.attendance.profile';

export interface EmployeeAttendanceProfileSectionProps {
  employeeId: string;
  /** True on My Profile: shows the "needs explanation" notice and form. */
  isOwnProfile: boolean;
  /** Reserved for future tenant-scoped UI; company is resolved from the JWT. */
  companyId?: string;
  /** Optional month from notification deep-link (`?month=`); opened on load. */
  initialMonth?: number;
  /** Optional year from notification deep-link (`?year=`). */
  initialYear?: number;
  contractPeriod?: ProfileContractPeriod | null;
  contractPeriods?: ProfileContractPeriod[];
  contractPeriodLoading?: boolean;
  onContractPeriodChange?: (contractId: string) => void;
  hidePeriodControl?: boolean;
}

/** Day counts: whole numbers as-is, halves as "1.5". */
export function formatDayCount(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

/**
 * Attendance tab: absent and late days for the selected period, and a monthly
 * breakdown whose rows open the stored day-by-day statuses. Payroll pays on a
 * 30-day basis, so no attendance-day total, payable hours or deduction is
 * shown here; those would contradict the payslip.
 */
export default function EmployeeAttendanceProfileSection({
  employeeId,
  isOwnProfile,
  initialMonth,
  initialYear,
  contractPeriod: contractPeriodProp,
  contractPeriods: contractPeriodsProp,
  contractPeriodLoading: contractPeriodLoadingProp,
  onContractPeriodChange,
  hidePeriodControl = false,
}: EmployeeAttendanceProfileSectionProps): React.ReactNode {
  const { t } = useEpcTranslation();
  const currentYear = new Date().getFullYear();
  const validInitialMonth =
    initialMonth && initialMonth >= 1 && initialMonth <= 12
      ? initialMonth
      : null;
  const [pickedYear, setYear] = useState(initialYear ?? currentYear);
  const [expandedKeys, setExpandedKeys] = useState<readonly React.Key[]>(
    validInitialMonth ? [validInitialMonth] : [],
  );
  const [showFieldMovementForm, setShowFieldMovementForm] = useState(false);

  const localPeriod = useProfileContractPeriod({
    mode: isOwnProfile ? 'self' : 'employee',
    employeeId,
    enabled: Boolean(employeeId) && contractPeriodProp === undefined,
  });
  const selectedPeriod =
    contractPeriodProp !== undefined
      ? contractPeriodProp
      : localPeriod.selected;
  const periodOptions = contractPeriodsProp ?? localPeriod.periods;
  const periodsLoading = contractPeriodLoadingProp ?? localPeriod.isLoading;

  const yearsInPeriod = useMemo(
    () =>
      selectedPeriod
        ? calendarYearsInContractPeriod(selectedPeriod)
        : [currentYear],
    [selectedPeriod, currentYear],
  );

  // A year outside the selected contract period falls back to the current
  // year (or the period's last year).
  const year =
    yearsInPeriod.length === 0 || yearsInPeriod.includes(pickedYear)
      ? pickedYear
      : yearsInPeriod.includes(currentYear)
        ? currentYear
        : yearsInPeriod[yearsInPeriod.length - 1]!;

  const query = useProfileAttendanceYear(employeeId, year, Boolean(employeeId));
  const loading = query.isLoading || periodsLoading;

  const months = useMemo((): ProfileAttendanceMonth[] => {
    const rows = query.data?.months ?? [];
    const filtered =
      selectedPeriod != null
        ? rows.filter((row) =>
            monthOverlapsContractPeriod(year, row.month, selectedPeriod),
          )
        : rows;
    return [...filtered].sort((a, b) => a.month - b.month);
  }, [query.data?.months, selectedPeriod, year]);

  const totals = useMemo(
    () =>
      months.reduce(
        (sum, row) => ({
          absentDays: sum.absentDays + row.absentDays,
          lateDays: sum.lateDays + row.lateDays,
        }),
        { absentDays: 0, lateDays: 0 },
      ),
    [months],
  );

  // Notice month: the deep-linked month, else the latest month with flagged
  // days still waiting for an explanation.
  const bannerMonth = useMemo((): number | null => {
    if (!isOwnProfile) {
      return null;
    }
    if (validInitialMonth != null) {
      return validInitialMonth;
    }
    const latestFlagged = [...months]
      .filter((row) => row.unresolvedFlagDays > 0)
      .sort((a, b) => b.month - a.month)[0];
    return latestFlagged?.month ?? null;
  }, [isOwnProfile, validInitialMonth, months]);

  const flaggedQuery = useMyFlaggedDays(
    bannerMonth ?? 0,
    year,
    isOwnProfile && bannerMonth != null,
  );
  const flaggedDays: FlaggedDay[] = flaggedQuery.data?.flaggedDays ?? [];

  const columns: ColumnsType<ProfileAttendanceMonth> = useMemo(() => {
    const count = (
      key: 'leaveDays' | 'absentDays' | 'lateDays',
      title: string,
    ): ColumnsType<ProfileAttendanceMonth>[number] => ({
      title,
      key,
      align: 'right',
      render: (_: unknown, row: ProfileAttendanceMonth) => (
        <span className="erp-users-cell-strong tabular-nums">
          {row.processed ? formatDayCount(row[key]) : '-'}
        </span>
      ),
    });
    return [
      {
        title: t('hr.table.month'),
        key: 'month',
        render: (_: unknown, row: ProfileAttendanceMonth) => (
          <span className="erp-users-cell-strong">
            {t(`hr.months.${row.month}`)}
          </span>
        ),
      },
      count('leaveDays', t(`${P}.leaveDays`)),
      count('absentDays', t(`${P}.absentDays`)),
      count('lateDays', t(`${P}.lateDays`)),
    ];
  }, [t]);

  if (!employeeId) {
    return null;
  }

  const periodControl = (
    <div className="flex flex-wrap items-center gap-3">
      {hidePeriodControl ? null : (
        <ProfileContractPeriodSelect
          periods={periodOptions}
          value={selectedPeriod?.id ?? null}
          loading={periodsLoading}
          onChange={(id) => {
            if (onContractPeriodChange) {
              onContractPeriodChange(id);
            } else {
              localPeriod.setSelectedId(id);
            }
          }}
        />
      )}
      {yearsInPeriod.length > 1 ? (
        <div className="erp-leave-year-control">
          <span className="erp-leave-year-label">{t('hr.table.year')}</span>
          <Select
            size="small"
            className="min-w-[96px]"
            value={year}
            aria-label={t('hr.table.year')}
            options={yearsInPeriod.map((value) => ({
              value,
              label: String(value),
            }))}
            onChange={(value: number) => {
              setYear(value);
              setExpandedKeys([]);
            }}
          />
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="erp-leave-profile erp-attendance-profile">
      {isOwnProfile && flaggedDays.length > 0 && bannerMonth != null ? (
        <ProfileNotice
          tone="warning"
          title={t(`${P}.flaggedTitle`, {
            count: flaggedDays.length,
            month: t(`hr.months.${bannerMonth}`),
            year,
          })}
          description={t(`${P}.flaggedDescription`)}
          action={
            <Button
              size="small"
              data-shot="profile-field-movement"
              onClick={() => {
                setShowFieldMovementForm(true);
                void flaggedQuery.refetch();
              }}
            >
              {t(`${P}.flaggedAction`)}
            </Button>
          }
        />
      ) : null}

      <ProfileSection
        title={t('pages.hr.attendance.profileYearTitle')}
        extra={periodControl}
      >
        {query.isError ? (
          <ProfileNotice
            tone="error"
            title={t('pages.hr.attendance.profileLoadError')}
          />
        ) : loading ? (
          <div className="erp-leave-balance-grid erp-profile-stat-grid">
            {Array.from({ length: 2 }).map((_, index) => (
              <article key={index} className="erp-leave-balance-card">
                <Skeleton.Input active block style={{ height: 72 }} />
              </article>
            ))}
          </div>
        ) : months.length === 0 ? (
          <ProfileEmptyState
            icon={<CalendarDays size={22} strokeWidth={1.6} />}
            message={t('pages.hr.attendance.profileEmptyTitle', { year })}
            description={t('pages.hr.attendance.profileEmptyHint')}
          />
        ) : (
          <div className="erp-leave-balance-grid erp-profile-stat-grid">
            <ProfileStatCard
              label={t(`${P}.absentDays`)}
              value={formatDayCount(totals.absentDays)}
              hint={t(`${P}.absentDaysHint`)}
              tone={totals.absentDays > 0 ? 'danger' : 'neutral'}
            />
            <ProfileStatCard
              label={t(`${P}.lateDays`)}
              value={formatDayCount(totals.lateDays)}
              hint={t(`${P}.lateDaysHint`)}
              tone={totals.lateDays > 0 ? 'warning' : 'neutral'}
            />
          </div>
        )}
      </ProfileSection>

      {!query.isError && (loading || months.length > 0) ? (
        <ProfileSection
          title={t('pages.hr.attendance.profileMonthlyTitle')}
          bodyClassName="erp-employee-section-body--flush"
        >
          {loading ? (
            <div className="flex flex-col gap-2 p-4">
              <Skeleton.Input active block style={{ height: 36 }} />
              <Skeleton.Input active block style={{ height: 36 }} />
              <Skeleton.Input active block style={{ height: 36 }} />
            </div>
          ) : (
            // Fits the card (no sideways scroll) so an opened month's day
            // rows get the full width and stack on phones.
            <DataTable<ProfileAttendanceMonth>
              rowKey="month"
              size="small"
              className="erp-pro-table erp-users-table erp-profile-att-months"
              pagination={false}
              columns={columns}
              dataSource={months}
              scroll={false}
              expandable={{
                expandedRowKeys: expandedKeys,
                onExpandedRowsChange: setExpandedKeys,
                expandRowByClick: true,
                expandedRowClassName: () => 'erp-profile-att-expanded',
                expandedRowRender: (row) => (
                  <ProfileAttendanceMonthDays
                    employeeId={employeeId}
                    month={row.month}
                    year={row.year}
                  />
                ),
              }}
            />
          )}
        </ProfileSection>
      ) : null}

      {isOwnProfile && bannerMonth != null ? (
        <FieldMovementForm
          open={showFieldMovementForm}
          onClose={() => setShowFieldMovementForm(false)}
          onSuccess={() => {
            void flaggedQuery.refetch();
            void query.refetch();
          }}
          employeeId={employeeId}
          month={bannerMonth}
          year={year}
          flaggedDays={flaggedDays}
        />
      ) : null}
    </div>
  );
}
