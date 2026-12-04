'use client';
import '@/components/modules/users/employees-v2.css';
import { accent } from '@/lib/theme/accent';

import './attendance-v2.css';

import { useMemo, useState } from 'react';
import {
  Alert,
  App,
  Avatar,
  Button,
  Checkbox,
  Dropdown,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import type { MenuProps } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  CalendarOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  DownOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  TeamOutlined,
  UnlockOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { ArrowLeft, FileWarning } from 'lucide-react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import AttendanceDailyLogsDrawer from '@/components/modules/hr/attendance/AttendanceDailyLogsDrawer';
import AttendanceMissingScheduleDrawer from '@/components/modules/hr/attendance/AttendanceMissingScheduleDrawer';
import AttendanceReviewRecordModal, {
  type ReviewRecordEmployee,
} from '@/components/modules/hr/attendance/AttendanceReviewRecordModal';
import {
  REVIEW_RECORD_TYPES,
  ReviewRecordTypeIcon,
} from '@/components/modules/hr/attendance/attendance-review-record-meta';
import AttendanceAttentionBar, {
  type AttendanceAttentionItem,
} from '@/components/modules/hr/attendance/AttendanceAttentionBar';
import AttendanceRecalcBanner from '@/components/modules/hr/attendance/AttendanceRecalcBanner';
import AttendanceScanReviewSection from '@/components/modules/hr/attendance/AttendanceScanReviewSection';
import DataTable from '@/components/ui/DataTable/DataTable';
import ErpNotice from '@/components/ui/ErpNotice/ErpNotice';
import TableEmptyState from '@/components/ui/TableEmptyState';
import {
  useCanEditAttendance,
  useCanViewAttendance,
} from '@/hooks/use-auth-capabilities';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import { useIsMdUp } from '@/hooks/useMediaQuery';
import {
  getAttendanceImportBatchDetails,
  resolveAttendanceImportMissing,
} from '@/lib/api/attendance.api';
import { ApiRequestError } from '@/lib/api/errors';
import type {
  AttendanceMonthStatus,
  AttendanceRecord,
  AttendanceReviewRecordType,
} from '@/lib/api/attendance.types';
import {
  useApproveAttendanceMonth,
  useActiveAttendanceRecalcJob,
  useAttendanceMonthlyApproval,
  useAttendanceRecordsAll,
  useMarkAttendanceMonthReviewed,
  useStartAttendanceMonthRecalculation,
  useUnlockAttendanceMonth,
} from '@/lib/query/attendance';
import { formatUserName } from '@/lib/utils/user-display';

const AVATAR_COLORS = [
  'var(--color-teal-400)',
  'var(--color-blue-400)',
  'var(--color-amber-400)',
  'var(--color-teal-600)',
  'var(--color-blue-800)',
  'var(--color-red-400)',
] as const;

const STATUS_COLORS: Record<AttendanceMonthStatus, string> = {
  PENDING_REVIEW: 'blue',
  REVIEWED: 'orange',
  APPROVED: 'green',
  UNLOCKED: 'gold',
};

const REVIEW_TABLE_ID = 'attendance-review-table';

type QuickFilterKey = 'absences' | 'flagged' | 'pendingFinal';

export interface AttendanceReviewPageContentProps {
  month: number;
  year: number;
}

function initialsOf(firstName: string, lastName: string): string {
  const a = firstName.trim().charAt(0);
  const b = lastName.trim().charAt(0);
  return `${a}${b}`.toUpperCase() || '?';
}

function avatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = seed.charCodeAt(i) + ((hash << 5) - hash);
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function formatNumber(value: number | string | null | undefined): string {
  if (value == null || value === '') {
    return '0';
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return '0';
  }
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

function toNumber(value: number | string | null | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * One-line detail for a settled month (who approved it, or why it was
 * unlocked). Open months need no line: the status tag already says it.
 */
function statusDetail(
  status: AttendanceMonthStatus | undefined,
  t: (key: string, values?: Record<string, string>) => string,
  meta: {
    approvedAt?: string | null;
    approverName?: string;
    unlockedAt?: string | null;
    unlockReason?: string | null;
  },
): string | null {
  switch (status) {
    case 'APPROVED':
      return t('pages.hr.attendance.review.banner.approved', {
        date: meta.approvedAt ? new Date(meta.approvedAt).toLocaleString() : '-',
        name: meta.approverName ?? '-',
      });
    case 'UNLOCKED':
      return t('pages.hr.attendance.review.banner.unlocked', {
        date: meta.unlockedAt ? new Date(meta.unlockedAt).toLocaleString() : '-',
        reason: meta.unlockReason ?? '-',
      });
    default:
      return null;
  }
}

/**
 * HR review and approval UI for one imported attendance month.
 */
export default function AttendanceReviewPageContent({
  month,
  year,
}: AttendanceReviewPageContentProps): React.ReactNode {
  const { t } = useEpcTranslation();
  const { message, modal } = App.useApp();
  const canViewAttendance = useCanViewAttendance();
  const canEditAttendance = useCanEditAttendance();
  const queryClient = useQueryClient();

  const [drawerEmployeeId, setDrawerEmployeeId] = useState<string | undefined>();
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);
  const [bulkType, setBulkType] = useState<AttendanceReviewRecordType | null>(
    null,
  );
  const [departmentFilter, setDepartmentFilter] = useState<
    string | undefined
  >();
  const [flagFilter, setFlagFilter] = useState<QuickFilterKey[]>([]);
  const [search, setSearch] = useState('');
  const [payrollAttention, setPayrollAttention] = useState(false);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockForm] = Form.useForm<{ unlockReason: string }>();
  const [missingNotes, setMissingNotes] = useState<Record<string, string>>({});
  const [missingResolvingId, setMissingResolvingId] = useState<string | null>(
    null,
  );
  const [missingScheduleTarget, setMissingScheduleTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [recalcJobId, setRecalcJobId] = useState<string | null>(null);

  const monthName = t(`hr.months.${month}`);
  const listQuery = useAttendanceRecordsAll({ month, year }, canViewAttendance);
  const approvalQuery = useAttendanceMonthlyApproval(
    month,
    year,
    canViewAttendance,
  );
  const markReviewed = useMarkAttendanceMonthReviewed();
  const approveMonth = useApproveAttendanceMonth();
  const unlockMonth = useUnlockAttendanceMonth();
  const startRecalc = useStartAttendanceMonthRecalculation();

  const records = useMemo(() => listQuery.data ?? [], [listQuery.data]);
  const approval = approvalQuery.data ?? null;
  const batchId = approval?.importBatchId;

  const batchDetailsQuery = useQuery({
    queryKey: ['attendance-import-batch-details', batchId],
    queryFn: () => getAttendanceImportBatchDetails(batchId as string),
    enabled: Boolean(canViewAttendance && batchId),
  });

  const missingRows = batchDetailsQuery.data?.missing ?? [];
  const unmatchedRows = batchDetailsQuery.data?.unmatched ?? [];
  const pendingMissing = missingRows.filter(
    (row) => row.resolution === 'PENDING' || row.resolution === 'NEEDS_ENROLMENT',
  );

  const firstTierPendingTotal = useMemo(
    () =>
      records.reduce(
        (sum, row) => sum + toNumber(row.firstTierPendingDays),
        0,
      ),
    [records],
  );

  const summary = useMemo(() => {
    const totalFlagged = records.reduce(
      (sum, row) => sum + toNumber(row.flaggedDays),
      0,
    );
    const totalResolved = records.reduce(
      (sum, row) => sum + toNumber(row.resolvedDays),
      0,
    );
    return {
      totalEmployees: records.length,
      totalAbsent: records.reduce(
        (sum, row) => sum + toNumber(row.absentDays),
        0,
      ),
      totalFlagged,
      totalResolved,
    };
  }, [records]);

  const activeRecalcJob = useActiveAttendanceRecalcJob(canViewAttendance).data
    ?.job;
  const recalcRunning =
    activeRecalcJob != null &&
    activeRecalcJob.status !== 'COMPLETED' &&
    activeRecalcJob.status !== 'FAILED'
      ? activeRecalcJob
      : null;

  const detailLine = statusDetail(approval?.status, t, {
    approvedAt: approval?.approvedAt,
    approverName: approval?.approver
      ? formatUserName(approval.approver)
      : undefined,
    unlockedAt: approval?.unlockedAt,
    unlockReason: approval?.unlockReason,
  });

  const monthOpen =
    approval != null &&
    ['PENDING_REVIEW', 'REVIEWED', 'UNLOCKED'].includes(approval.status);
  const canCorrect = monthOpen && canEditAttendance;
  /** Adding records on behalf needs attendance.edit and an open month. */
  const canAddRecords = canCorrect;

  const departmentOptions = useMemo(() => {
    const names = new Map<string, string>();
    for (const row of records) {
      if (row.employee.department) {
        names.set(row.employee.department.id, row.employee.department.name);
      }
    }
    return [...names.entries()]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [records]);

  const visibleRecords = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return records.filter((row) => {
      if (
        departmentFilter &&
        row.employee.department?.id !== departmentFilter
      ) {
        return false;
      }
      if (flagFilter.includes('absences') && toNumber(row.absentDays) <= 0) {
        return false;
      }
      if (flagFilter.includes('flagged') && toNumber(row.flaggedDays) <= 0) {
        return false;
      }
      if (
        flagFilter.includes('pendingFinal') &&
        toNumber(row.firstTierPendingDays) <= 0
      ) {
        return false;
      }
      if (needle) {
        const number = row.employee.employeeId?.toLowerCase() ?? '';
        const name = formatUserName(row.employee).toLowerCase();
        return number.includes(needle) || name.includes(needle);
      }
      return true;
    });
  }, [records, departmentFilter, flagFilter, search]);

  /** Ordered ids of the filtered rows, for the drawer's previous / next arrows. */
  const visibleEmployeeIds = useMemo(
    () => visibleRecords.map((row) => row.employeeId),
    [visibleRecords],
  );

  const hasActiveFilters =
    Boolean(departmentFilter) || flagFilter.length > 0 || search.trim() !== '';

  const selectedEmployees = useMemo<ReviewRecordEmployee[]>(
    () =>
      records
        .filter((row) => selectedKeys.includes(row.id))
        .map((row) => ({
          id: row.employeeId,
          employeeNumber: row.employee.employeeId?.trim() || '-',
          name: formatUserName(row.employee),
        })),
    [records, selectedKeys],
  );

  const importedAt = approval?.importBatch?.importedAt
    ? new Date(approval.importBatch.importedAt).toLocaleString()
    : '-';
  const fileName = approval?.importBatch?.fileName ?? '-';
  const totalRows =
    approval?.importBatch?.matchedRows ??
    approval?.importBatch?.totalRows ??
    records.length;

  const isMdUp = useIsMdUp();

  const columns: ColumnsType<AttendanceRecord> = useMemo(
    () => [
      {
        title: t('hr.table.employee'),
        key: 'employee',
        width: isMdUp ? 260 : 160,
        fixed: isMdUp ? 'left' : undefined,
        render: (_: unknown, row: AttendanceRecord) => {
          const name = formatUserName(row.employee);
          const erpId = row.employee.employeeId?.trim() || '-';
          return (
            <div className="flex items-center gap-2.5">
              <Avatar
                size={36}
                className="erp-users-avatar"
                style={{
                  background: avatarColor(row.employee.id),
                  flexShrink: 0,
                }}
              >
                {initialsOf(row.employee.firstName, row.employee.lastName)}
              </Avatar>
              <div className="min-w-0">
                <div className="erp-users-name">{name}</div>
                <div className="mt-0.5 flex items-center gap-1.5">
                  <span className="erp-users-id-chip">{erpId}</span>
                </div>
              </div>
            </div>
          );
        },
      },
      {
        title: t('pages.hr.attendance.columns.paidDays'),
        key: 'paidDays',
        width: 130,
        align: 'right',
        render: (_: unknown, row: AttendanceRecord) => (
          <span className="erp-att-num erp-att-num--teal">
            {formatNumber(row.paidDays ?? 0)}
          </span>
        ),
      },
      {
        title: t('pages.hr.attendance.columns.absentDays'),
        key: 'absentDays',
        width: 100,
        align: 'right',
        render: (_: unknown, row: AttendanceRecord) => {
          const absent = toNumber(row.absentDays);
          if (absent === 0) {
            return <span className="erp-att-dash">-</span>;
          }
          return (
            <span className="erp-att-num erp-att-num--danger">
              {formatNumber(absent)}
            </span>
          );
        },
      },
      {
        title: t('pages.hr.attendance.columns.leaveDays'),
        key: 'leaveDays',
        width: 110,
        align: 'right',
        render: (_: unknown, row: AttendanceRecord) => {
          const leave = toNumber(row.leaveDaysThisMonth);
          if (leave === 0) {
            return <span className="erp-att-dash">-</span>;
          }
          return <span className="erp-att-num">{formatNumber(leave)}</span>;
        },
      },
      {
        title: t('pages.hr.attendance.review.columns.flaggedDays'),
        key: 'flaggedDays',
        width: 220,
        render: (_: unknown, row: AttendanceRecord) => {
          const flagged = toNumber(row.flaggedDays);
          const resolved = toNumber(row.resolvedDays);
          const pendingFinal = toNumber(row.firstTierPendingDays);
          const tags: React.ReactNode[] = [];
          if (flagged === 0) {
            tags.push(
              <Tag key="none" color="success" className="m-0 rounded-full">
                {t('pages.hr.attendance.review.flagCell.none')}
              </Tag>,
            );
          } else if (resolved >= flagged) {
            tags.push(
              <Tag key="resolved" color="success" className="m-0 rounded-full">
                {t('pages.hr.attendance.review.flagCell.allResolved')}
              </Tag>,
            );
          } else {
            tags.push(
              <Tag key="flagged" color="warning" className="m-0 rounded-full">
                <WarningOutlined /> {formatNumber(flagged)}
              </Tag>,
            );
            if (resolved > 0) {
              tags.push(
                <span key="resolvedCount" className="erp-att-stat-hint">
                  {t('pages.hr.attendance.review.flagCell.resolved', {
                    count: resolved,
                  })}
                </span>,
              );
            }
          }
          if (pendingFinal > 0) {
            tags.push(
              <Tag key="pendingFinal" color="gold" className="m-0 rounded-full">
                {t('pages.hr.attendance.review.flagCell.pendingFinal', {
                  days: formatNumber(pendingFinal),
                })}
              </Tag>,
            );
          }
          return <div className="erp-att-flag-cell">{tags}</div>;
        },
      },
      {
        title: t('pages.hr.attendance.columns.scheduleCoverage'),
        key: 'scheduleCoverage',
        width: 200,
        render: (_: unknown, row: AttendanceRecord) => {
          const siteDays = row.siteDaysThisMonth ?? [];
          const wfhDays = toNumber(row.workFromHomeDaysThisMonth);
          const covered = row.matchMethod === 'COVERED';
          if (!covered && siteDays.length === 0 && wfhDays === 0) {
            return <span className="erp-att-dash">-</span>;
          }
          return (
            <div className="erp-att-coverage-cell">
              {covered ? (
                <span>
                  {t('pages.hr.attendance.importModal.matchMethodCovered')}
                </span>
              ) : null}
              {siteDays.map((entry) => (
                <span key={entry.siteName}>
                  {entry.siteName}: {formatNumber(entry.days)}d
                </span>
              ))}
              {wfhDays > 0 ? (
                <span>
                  {t('pages.hr.attendance.review.record.types.WORK_FROM_HOME')}:{' '}
                  {formatNumber(wfhDays)}d
                </span>
              ) : null}
            </div>
          );
        },
      },      {
        title: t('common.actions'),
        key: 'actions',
        width: isMdUp ? 72 : 80,
        align: 'center',
        fixed: isMdUp ? 'right' : undefined,
        render: (_: unknown, row: AttendanceRecord) => (
          <div className="erp-table-row-actions flex items-center justify-center">
            <Tooltip title={t('pages.hr.attendance.review.viewDailyLogs')}>
              <Button
                type="text"
                size="small"
                icon={<CalendarOutlined />}
                onClick={() => setDrawerEmployeeId(row.employeeId)}
                aria-label={t('pages.hr.attendance.review.viewDailyLogs')}
              />
            </Tooltip>
          </div>
        ),
      },
    ],
    [t, isMdUp],
  );

  // Keep scroll.x equal to the column total so fixed columns stay aligned.
  const scrollX = columns.reduce(
    (sum, column) => sum + (typeof column.width === 'number' ? column.width : 0),
    0,
  );

  /** Attention-bar shortcut: show only the matching rows and scroll to the table. */
  function applyQuickFilter(key: QuickFilterKey): void {
    setFlagFilter([key]);
    document
      .getElementById(REVIEW_TABLE_ID)
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function handleRecordsChanged(info: { payrollWarning: boolean }): void {
    setSelectedKeys([]);
    if (info.payrollWarning) {
      setPayrollAttention(true);
    }
  }

  const addRecordMenu: MenuProps = {
    items: REVIEW_RECORD_TYPES.map((type) => ({
      key: type,
      icon: <ReviewRecordTypeIcon type={type} />,
      label: t(`pages.hr.attendance.review.record.types.${type}`),
    })),
    onClick: ({ key }) => setBulkType(key as AttendanceReviewRecordType),
  };

  function handleMarkReviewed(): void {
    if (!approval) {
      return;
    }
    markReviewed.mutate(approval.id, {
      onSuccess: () => {
        message.success(t('pages.hr.attendance.review.markReviewedSuccess'));
      },
      onError: (error) => {
        message.error(
          error instanceof ApiRequestError
            ? error.message
            : t('pages.hr.attendance.review.actionFailed'),
        );
      },
    });
  }

  function handleApprove(): void {
    if (!approval) {
      return;
    }
    modal.confirm({
      title: t('pages.hr.attendance.review.approveTitle', {
        month: monthName,
        year: String(year),
      }),
      content: (
        <div className="flex flex-col gap-3">
          <p className="m-0">{t('pages.hr.attendance.review.approveBody')}</p>
          {firstTierPendingTotal > 0 ? (
            <Alert
              type="warning"
              showIcon
              message={t(
                'pages.hr.attendance.review.firstTierPendingApproveWarning',
                { days: formatNumber(firstTierPendingTotal) },
              )}
            />
          ) : null}
        </div>
      ),
      okText: t('pages.hr.attendance.review.approveConfirm'),
      cancelText: t('common.cancel'),
      onOk: () =>
        approveMonth.mutateAsync(approval.id).then(
          () => {
            message.success(t('pages.hr.attendance.review.approveSuccess'));
          },
          (error: unknown) => {
            message.error(
              error instanceof ApiRequestError
                ? error.message
                : t('pages.hr.attendance.review.actionFailed'),
            );
            return Promise.reject(error);
          },
        ),
    });
  }

  async function handleUnlockSubmit(): Promise<void> {
    if (!approval) {
      return;
    }
    const values = await unlockForm.validateFields();
    try {
      await unlockMonth.mutateAsync({
        monthlyApprovalId: approval.id,
        dto: { unlockReason: values.unlockReason },
      });
      message.success(t('pages.hr.attendance.review.unlockSuccess'));
      setUnlockOpen(false);
      unlockForm.resetFields();
    } catch (error) {
      message.error(
        error instanceof ApiRequestError
          ? error.message
          : t('pages.hr.attendance.review.actionFailed'),
      );
    }
  }

  async function handleRecalculate(): Promise<void> {
    if (approval?.status === 'APPROVED') {
      message.warning(t('pages.hr.attendance.review.recalculateLockedHint'));
      return;
    }
    try {
      const result = await startRecalc.mutateAsync({ month, year });
      setRecalcJobId(result.jobId);
      message.success(
        t('pages.hr.attendance.review.recalculateStarted', {
          month: monthName,
          year: String(year),
        }),
      );
    } catch (error) {
      message.error(
        error instanceof ApiRequestError
          ? error.message
          : t('pages.hr.attendance.review.actionFailed'),
      );
    }
  }

  if (!canViewAttendance) {
    return (
      <div className="erp-pro-list-page erp-users-page erp-employees-v2 erp-attendance-page erp-attendance-review-page erp-attendance-v2">
        <Alert
          type="error"
          showIcon
          title={t('pages.hr.attendance.review.hrOnly')}
        />
      </div>
    );
  }

  if (
    (listQuery.isLoading && !listQuery.data) ||
    (approvalQuery.isLoading && approvalQuery.data === undefined)
  ) {
    return (
      <div className="erp-pro-list-page erp-users-page erp-employees-v2 erp-attendance-page erp-attendance-review-page erp-attendance-v2">
        <div className="erp-att-loading">
          <Spin />
        </div>
      </div>
    );
  }

  const unresolvedFlagged = Math.max(
    0,
    summary.totalFlagged - summary.totalResolved,
  );

  const reviewStats = [
    {
      key: 'employees',
      label: t('pages.hr.attendance.review.stats.employees'),
      hint: t('pages.hr.attendance.review.stats.employeesHint'),
      value: String(summary.totalEmployees),
      chipBg: '#E6F1FB',
      chipFg: '#185FA5',
      icon: <TeamOutlined />,
    },
    {
      key: 'absent',
      label: t('pages.hr.attendance.review.stats.absentDays'),
      hint: t('pages.hr.attendance.review.stats.absentDaysHint'),
      value: formatNumber(summary.totalAbsent),
      chipBg: '#FCEBEB',
      chipFg: '#A32D2D',
      icon: <CalendarOutlined />,
    },
    {
      key: 'flagged',
      label: t('pages.hr.attendance.review.stats.flaggedDays'),
      hint: t('pages.hr.attendance.review.stats.flaggedDaysHint'),
      value: String(summary.totalFlagged),
      chipBg: '#FAEEDA',
      chipFg: '#BA7517',
      icon: <WarningOutlined />,
    },
    {
      key: 'pendingFinal',
      label: t('pages.hr.attendance.review.stats.pendingFinal'),
      hint: t('pages.hr.attendance.review.stats.pendingFinalHint'),
      value: formatNumber(firstTierPendingTotal),
      chipBg: accent.light,
      chipFg: accent.primary,
      icon: <ClockCircleOutlined />,
    },
  ];

  const attentionItems: AttendanceAttentionItem[] = [];
  if (unresolvedFlagged > 0) {
    attentionItems.push({
      key: 'flagged',
      label: t('pages.hr.attendance.review.attention.flagged', {
        count: formatNumber(unresolvedFlagged),
      }),
      onSelect: () => applyQuickFilter('flagged'),
    });
  }
  if (firstTierPendingTotal > 0) {
    attentionItems.push({
      key: 'pendingFinal',
      label: t('pages.hr.attendance.review.attention.pendingFinal', {
        days: formatNumber(firstTierPendingTotal),
      }),
      onSelect: () => applyQuickFilter('pendingFinal'),
    });
  }
  if (approval?.attendanceRecalcStale) {
    attentionItems.push({
      key: 'recalcStale',
      label: t('pages.hr.attendance.review.banner.recalcStale'),
      onSelect:
        approval.status === 'APPROVED' && canEditAttendance
          ? () => setUnlockOpen(true)
          : undefined,
    });
  }
  if (recalcRunning) {
    attentionItems.push({
      key: 'recalcRunning',
      label: t('pages.hr.policySettings.recalcBannerRunning', {
        completed: recalcRunning.completedMonths,
        total: recalcRunning.totalMonths,
        locked: recalcRunning.lockedMonths,
        error: '',
      }),
    });
  }

  const loadError =
    listQuery.isError || approvalQuery.isError
      ? listQuery.error instanceof ApiRequestError
        ? listQuery.error.message
        : approvalQuery.error instanceof ApiRequestError
          ? approvalQuery.error.message
          : t('pages.hr.attendance.loadFailed')
      : null;

  return (
    <div className="erp-pro-list-page erp-users-page erp-employees-v2 erp-attendance-page erp-attendance-review-page erp-attendance-v2">
      <section className="erp-att-review-hero erp-brand-hero">
        <div className="erp-att-review-hero-top">
          <div className="min-w-0">
            <Link href="/hr/attendance" className="erp-att-review-back">
              <ArrowLeft size={14} strokeWidth={2} aria-hidden />
              {t('hr.buttons.backToList')}
            </Link>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="erp-att-review-title">
                {t('pages.hr.attendance.review.reviewButton', {
                  month: monthName,
                  year: String(year),
                })}
              </h1>
              {approval ? (
                <Tag
                  className="erp-att-status-tag"
                  color={STATUS_COLORS[approval.status]}
                >
                  {t(`pages.hr.attendance.review.status.${approval.status}`)}
                </Tag>
              ) : null}
            </div>
            <p className="erp-att-review-meta break-words">
              {t('pages.hr.attendance.review.importMeta', {
                date: importedAt,
                file: fileName,
                count: String(totalRows),
              })}
            </p>
            {detailLine ? (
              <p className="erp-att-review-meta break-words">{detailLine}</p>
            ) : null}
          </div>
          <div className="erp-att-review-actions w-full md:w-auto">
            <Space wrap size={8} className="justify-end">
              {canEditAttendance ? (
                <Tooltip
                  title={
                    approval?.status === 'APPROVED'
                      ? t('pages.hr.attendance.review.recalculateLockedHint')
                      : t('pages.hr.attendance.review.recalculateHint')
                  }
                >
                  <Button
                    icon={<ReloadOutlined />}
                    loading={startRecalc.isPending || Boolean(recalcRunning)}
                    disabled={
                      !approval ||
                      approval.status === 'APPROVED' ||
                      Boolean(recalcRunning)
                    }
                    onClick={() => void handleRecalculate()}
                  >
                    {recalcRunning
                      ? t('pages.hr.attendance.review.recalculateRunning')
                      : t('pages.hr.attendance.review.recalculate')}
                  </Button>
                </Tooltip>
              ) : null}
              <Space.Compact
                block={!isMdUp}
                orientation={isMdUp ? 'horizontal' : 'vertical'}
              >
                {approval?.status === 'PENDING_REVIEW' ? (
                  <Button
                    icon={<EditOutlined />}
                    loading={markReviewed.isPending}
                    onClick={handleMarkReviewed}
                  >
                    {t('pages.hr.attendance.review.markReviewed')}
                  </Button>
                ) : null}
                {approval &&
                (approval.status === 'PENDING_REVIEW' ||
                  approval.status === 'REVIEWED') ? (
                  <Button
                    type="primary"
                    icon={<CheckCircleOutlined />}
                    loading={approveMonth.isPending}
                    onClick={handleApprove}
                  >
                    {t('pages.hr.attendance.review.approveMonth')}
                  </Button>
                ) : null}
                {approval?.status === 'APPROVED' ? (
                  <Button
                    icon={<UnlockOutlined />}
                    onClick={() => setUnlockOpen(true)}
                  >
                    {t('pages.hr.attendance.review.unlockMonth')}
                  </Button>
                ) : null}
              </Space.Compact>
            </Space>
          </div>
        </div>

        <div className="erp-users-stat-bar erp-att-review-hero-stats">
          {reviewStats.map((stat) => (
            <div
              key={stat.key}
              className="erp-users-stat erp-contract-stat erp-contract-stat--static"
            >
              <span
                className="erp-users-stat-chip"
                style={{ background: stat.chipBg, color: stat.chipFg }}
              >
                {stat.icon}
              </span>
              <div className="min-w-0 flex-1 text-left">
                <p className="erp-users-stat-label">{stat.label}</p>
                <p className="erp-users-stat-value">{stat.value}</p>
                <p className="erp-att-stat-hint">{stat.hint}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      {loadError ? <ErpNotice tone="error" title={loadError} /> : null}

      {!approval && !approvalQuery.isLoading ? (
        <ErpNotice
          tone="warning"
          title={t('pages.hr.attendance.review.noApproval')}
        />
      ) : null}

      <AttendanceAttentionBar
        items={attentionItems}
        label={t('pages.hr.attendance.review.attention.label')}
        dismissLabel={t('pages.hr.attendance.review.attention.dismiss')}
      />

      <AttendanceRecalcBanner jobId={recalcJobId} hideRunning />

      {approval?.status === 'APPROVED' && canEditAttendance ? (
        <ErpNotice
          tone="info"
          title={t('pages.hr.attendance.review.record.monthLocked')}
        />
      ) : null}

      {payrollAttention ? (
        <ErpNotice
          tone="warning"
          title={t('pages.hr.attendance.review.record.payrollWarningTitle')}
          description={t('pages.hr.attendance.review.record.payrollWarning')}
          closable
          closeLabel={t('pages.hr.attendance.review.attention.dismiss')}
          onClose={() => setPayrollAttention(false)}
        />
      ) : null}

      <div
        id={REVIEW_TABLE_ID}
        className="erp-pro-card erp-employees-list-card erp-att-review-card"
      >
        <div className="erp-pro-card-toolbar erp-users-toolbar">
          <div className="erp-users-toolbar-title flex min-w-0 items-center gap-2.5">
            <h3 className="erp-pro-card-toolbar-title">
              {t('pages.hr.attendance.listTitle')}
            </h3>
            <span className="erp-users-count-pill">
              {visibleRecords.length.toLocaleString()}
            </span>
          </div>
        </div>

        <div className="erp-users-filter-bar">
          <Input
            allowClear
            prefix={<SearchOutlined className="erp-users-search-icon" />}
            placeholder={t(
              'pages.hr.attendance.review.record.filters.searchPlaceholder',
            )}
            aria-label={t(
              'pages.hr.attendance.review.record.filters.searchPlaceholder',
            )}
            className="erp-users-search-input min-w-0"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            className="erp-users-filter-select"
            classNames={{ popup: { root: 'erp-att-select-dropdown' } }}
            placeholder={t(
              'pages.hr.attendance.review.record.filters.department',
            )}
            aria-label={t(
              'pages.hr.attendance.review.record.filters.department',
            )}
            value={departmentFilter}
            options={departmentOptions}
            onChange={(value: string | undefined) =>
              setDepartmentFilter(value)
            }
          />
          <Checkbox.Group
            className="erp-att-filter-checks"
            aria-label={t(
              'pages.hr.attendance.review.record.filters.quickFilters',
            )}
            value={flagFilter}
            onChange={(values) => setFlagFilter(values as QuickFilterKey[])}
            options={[
              {
                value: 'absences',
                label: t(
                  'pages.hr.attendance.review.record.filters.hasAbsences',
                ),
              },
              {
                value: 'flagged',
                label: t(
                  'pages.hr.attendance.review.record.filters.hasFlagged',
                ),
              },
              {
                value: 'pendingFinal',
                label: t(
                  'pages.hr.attendance.review.record.filters.pendingFinal',
                ),
              },
            ]}
          />
          {hasActiveFilters ? (
            <Button
              type="link"
              className="!px-1"
              onClick={() => {
                setSearch('');
                setDepartmentFilter(undefined);
                setFlagFilter([]);
              }}
            >
              {t('pages.hr.attendance.review.record.filters.clear')}
            </Button>
          ) : null}
        </div>

        <div className="erp-pro-table-card-body">
          <DataTable<AttendanceRecord>
            className="erp-data-table erp-pro-table erp-users-table"
            rowKey="id"
            columns={columns}
            dataSource={visibleRecords}
            loading={listQuery.isFetching}
            rowSelection={
              canAddRecords
                ? {
                    selectedRowKeys: selectedKeys,
                    onChange: (keys) => setSelectedKeys(keys),
                    columnWidth: 44,
                    fixed: isMdUp,
                  }
                : undefined
            }
            scroll={{ x: scrollX + (canAddRecords ? 44 : 0) }}
            locale={{
              emptyText: (
                <TableEmptyState
                  icon={<TeamOutlined />}
                  title={t('pages.hr.attendance.emptyTitle', {
                    month: monthName,
                    year,
                  })}
                  description={t('pages.hr.attendance.emptyDescription')}
                />
              ),
            }}
            pagination={{
              pageSize: 20,
              showSizeChanger: true,
            }}
          />
        </div>

        {canAddRecords && selectedEmployees.length > 0 ? (
          <div
            className="erp-att-selection-bar"
            role="toolbar"
            aria-label={t('pages.hr.attendance.review.selectionBar')}
          >
            <span
              className="erp-att-record-toolbar-count"
              role="status"
              aria-live="polite"
            >
              {t('pages.hr.attendance.review.record.selectedCount', {
                count: selectedEmployees.length,
              })}
            </span>
            <div className="erp-att-selection-bar-actions">
              <Button type="text" onClick={() => setSelectedKeys([])}>
                {t('pages.hr.attendance.review.record.clearSelection')}
              </Button>
              <Dropdown
                trigger={['click']}
                placement="topRight"
                rootClassName="erp-row-actions-menu"
                menu={addRecordMenu}
              >
                <Button type="primary" icon={<PlusOutlined />}>
                  {t('pages.hr.attendance.review.record.addRecordForSelected')}
                  <DownOutlined className="!text-[10px]" />
                </Button>
              </Dropdown>
            </div>
          </div>
        ) : null}
      </div>
      {pendingMissing.length > 0 || unmatchedRows.length > 0 ? (
        <section
          aria-labelledby="att-missing-file-title"
          className="erp-att-missing-card"
        >
          <div className="erp-att-missing-card-header">
            <span className="erp-att-missing-card-icon" aria-hidden>
              <FileWarning size={18} strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <h2
                id="att-missing-file-title"
                className="erp-att-missing-card-title"
              >
                {t('pages.hr.attendance.importModal.missingSection')}
                {pendingMissing.length > 0 ? (
                  <span className="erp-att-missing-card-count">
                    {t('pages.hr.attendance.importModal.missingPendingCount', {
                      count: pendingMissing.length,
                    })}
                  </span>
                ) : null}
              </h2>
              <p className="erp-att-missing-card-desc">
                {t('pages.hr.attendance.importModal.missingNote')}
              </p>
            </div>
          </div>

          {pendingMissing.length > 0 ? (
            <ul className="erp-att-missing-list">
              {pendingMissing.map((row) => {
                const coverageNote = row.note?.trim();
                const resolving = missingResolvingId === row.id;
                return (
                  <li key={row.id} className="erp-att-missing-row">
                    <div className="erp-att-missing-row-identity">
                      <div className="erp-att-missing-row-name">
                        {formatUserName(row.user)}
                      </div>
                      <div className="erp-att-missing-row-meta">
                        {row.user.employeeId ? (
                          <span className="erp-att-missing-code">
                            {row.user.employeeId}
                          </span>
                        ) : null}
                        <span
                          className={
                            coverageNote
                              ? 'erp-att-missing-coverage'
                              : 'erp-att-missing-coverage erp-att-missing-coverage--empty'
                          }
                        >
                          {coverageNote ||
                            t(
                              'pages.hr.attendance.importModal.missingNoCoverage',
                            )}
                        </span>
                      </div>
                    </div>
                    <div className="erp-att-missing-row-actions">
                      <Select
                        size="small"
                        className="erp-att-missing-resolve-select"
                        placeholder={t(
                          'pages.hr.attendance.importModal.missingActionNone',
                        )}
                        options={[
                          {
                            value: 'MARKED_EXEMPT',
                            label: t(
                              'pages.hr.attendance.importModal.missingActionExempt',
                            ),
                          },
                          {
                            value: 'MANUAL_PRESENT',
                            label: t(
                              'pages.hr.attendance.importModal.missingActionPresent',
                            ),
                          },
                          {
                            value: 'NEEDS_ENROLMENT',
                            label: t(
                              'pages.hr.attendance.importModal.missingActionEnrolment',
                            ),
                          },
                        ]}
                        loading={resolving}
                        disabled={resolving || !batchId}
                        onChange={(resolution) => {
                          void (async () => {
                            if (!batchId) {
                              return;
                            }
                            const note = missingNotes[row.id]?.trim() ?? '';
                            if (
                              resolution === 'MANUAL_PRESENT' &&
                              note.length < 3
                            ) {
                              message.error(
                                t(
                                  'pages.hr.attendance.importModal.missingPresentReasonRequired',
                                ),
                              );
                              return;
                            }
                            setMissingResolvingId(row.id);
                            try {
                              await resolveAttendanceImportMissing(
                                batchId,
                                row.id,
                                {
                                  resolution,
                                  ...(note ? { note } : {}),
                                },
                              );
                              message.success(
                                t(
                                  'pages.hr.attendance.importModal.missingResolved',
                                ),
                              );
                              await queryClient.invalidateQueries({
                                queryKey: [
                                  'attendance-import-batch-details',
                                  batchId,
                                ],
                              });
                              await listQuery.refetch();
                            } catch (error) {
                              message.error(
                                error instanceof ApiRequestError
                                  ? error.message
                                  : t(
                                      'pages.hr.attendance.importModal.missingResolveFailed',
                                    ),
                              );
                            } finally {
                              setMissingResolvingId(null);
                            }
                          })();
                        }}
                      />
                      <Input
                        size="small"
                        className="erp-att-missing-note-input"
                        placeholder={t(
                          'pages.hr.attendance.importModal.missingPresentReasonPlaceholder',
                        )}
                        value={missingNotes[row.id] ?? ''}
                        onChange={(event) => {
                          const note = event.target.value;
                          setMissingNotes((prev) => ({
                            ...prev,
                            [row.id]: note,
                          }));
                        }}
                      />
                      <Button
                        type="link"
                        size="small"
                        className="erp-att-missing-site-link"
                        onClick={() => {
                          setMissingScheduleTarget({
                            id: row.userId,
                            name: formatUserName(row.user),
                          });
                        }}
                      >
                        {t(
                          'pages.hr.attendance.importModal.submitSiteAssignment',
                        )}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}

          {unmatchedRows.length > 0 ? (
            <div className="erp-att-missing-unmatched">
              <div className="erp-att-missing-unmatched-header">
                <h3 className="erp-att-missing-unmatched-title">
                  {t('pages.hr.attendance.importModal.missingUnmatchedTitle')}
                  <span className="erp-att-missing-card-count">
                    {unmatchedRows.length}
                  </span>
                </h3>
                <p className="erp-att-missing-card-desc">
                  {t('pages.hr.attendance.importModal.missingUnmatchedHint')}
                </p>
              </div>
              <ul className="erp-att-missing-list erp-att-missing-list--compact">
                {unmatchedRows.map((row) => (
                  <li key={row.id} className="erp-att-missing-row">
                    <div className="erp-att-missing-row-identity">
                      <div className="erp-att-missing-row-name">
                        {row.attendanceName}
                      </div>
                      <div className="erp-att-missing-row-meta">
                        {row.attendanceId ? (
                          <span className="erp-att-missing-code">
                            {row.attendanceId}
                          </span>
                        ) : null}
                        {row.status ? (
                          <span className="erp-att-missing-coverage erp-att-missing-coverage--empty">
                            {row.status}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}

      <AttendanceScanReviewSection
        month={month}
        year={year}
        enabled={Boolean(canViewAttendance && approval)}
      />

      <AttendanceDailyLogsDrawer
        employeeId={drawerEmployeeId}
        month={month}
        year={year}
        canCorrect={canCorrect}
        canEditRecords={canEditAttendance}
        monthOpen={monthOpen}
        approvalStatus={approval?.status}
        onRecordsChanged={handleRecordsChanged}
        employeeIds={visibleEmployeeIds}
        onEmployeeChange={setDrawerEmployeeId}
        onClose={() => setDrawerEmployeeId(undefined)}
      />

      {bulkType ? (
        <AttendanceReviewRecordModal
          open
          recordType={bulkType}
          month={month}
          year={year}
          employees={selectedEmployees}
          onClose={() => setBulkType(null)}
          onDone={handleRecordsChanged}
        />
      ) : null}

      {missingScheduleTarget ? (
        <AttendanceMissingScheduleDrawer
          open
          employeeId={missingScheduleTarget.id}
          employeeName={missingScheduleTarget.name}
          month={month}
          year={year}
          onClose={() => setMissingScheduleTarget(null)}
          onSubmitted={() => {
            void batchDetailsQuery.refetch();
            void listQuery.refetch();
          }}
        />
      ) : null}

      <Modal
        rootClassName="erp-att-correct-modal"
        title={t('pages.hr.attendance.review.unlockTitle')}
        open={unlockOpen}
        onCancel={() => {
          setUnlockOpen(false);
          unlockForm.resetFields();
        }}
        onOk={() => void handleUnlockSubmit()}
        confirmLoading={unlockMonth.isPending}
        okText={t('pages.hr.attendance.review.unlockConfirm')}
        destroyOnHidden
      >
        <Form form={unlockForm} layout="vertical" className="mt-2">
          <Form.Item
            name="unlockReason"
            label={t('pages.hr.attendance.review.unlockReason')}
            rules={[
              {
                required: true,
                message: t('pages.hr.attendance.review.unlockReasonRequired'),
              },
              { min: 5 },
            ]}
          >
            <Input.TextArea rows={3} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
