'use client';

import '@/components/modules/users/employees-v2.css';
import './attendance-v2.css';

import { useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Grid,
  Input,
  InputNumber,
  Select,
  Spin,
  Tabs,
  Tag,
  Tooltip,
} from 'antd';
import {
  CalendarOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  LockOutlined,
  ReloadOutlined,
  SearchOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { useRouter } from 'next/navigation';
import AttendanceAttentionBar, {
  type AttendanceAttentionItem,
} from '@/components/modules/hr/attendance/AttendanceAttentionBar';
import AttendanceAwaitingEnrolment from '@/components/modules/hr/attendance/AttendanceAwaitingEnrolment';
import AttendanceDailyLogsDrawer from '@/components/modules/hr/attendance/AttendanceDailyLogsDrawer';
import AttendanceImportModal from '@/components/modules/hr/attendance/AttendanceImportModal';
import AttendanceRecalcBanner from '@/components/modules/hr/attendance/AttendanceRecalcBanner';
import AttendanceStatBar from '@/components/modules/hr/attendance/AttendanceStatBar';
import AttendanceTable from '@/components/modules/hr/attendance/AttendanceTable';
import HrListActions from '@/components/modules/hr/import-export/HrListActions';
import { useCanViewHr, useCanViewTeam } from '@/hooks/use-auth-capabilities';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import { ApiRequestError } from '@/lib/api/errors';
import type {
  AttendanceMonthStatus,
  AttendanceRecord,
} from '@/lib/api/attendance.types';
import {
  useAttendanceMonthlyApproval,
  useAttendanceRecordsAll,
  useAwaitingEnrolment,
} from '@/lib/query/attendance';
import { filterAttendanceRecords } from '@/lib/utils/attendance-list-filter';

const STATUS_COLORS: Record<AttendanceMonthStatus, string> = {
  PENDING_REVIEW: 'blue',
  REVIEWED: 'orange',
  APPROVED: 'green',
  UNLOCKED: 'gold',
};

type AttendanceTab = 'overview' | 'imports' | 'scanReview';

/**
 * HR attendance list - Employees / leave v2 chrome.
 */
export default function AttendanceListPageContent(): React.ReactNode {
  const { t } = useEpcTranslation();
  const canViewHr = useCanViewHr();
  // Supervisors see their team's records (backend-scoped); HR-only tools stay HR-only.
  const canViewTeam = useCanViewTeam();
  const router = useRouter();
  const screens = Grid.useBreakpoint();
  const isCompact = screens.md === false;

  const now = useMemo(() => new Date(), []);
  const currentMonth = now.getMonth() + 1;
  const currentYear = now.getFullYear();

  const [month, setMonth] = useState(currentMonth);
  const [year, setYear] = useState(currentYear);
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [drawerEmployeeId, setDrawerEmployeeId] = useState<string | undefined>();
  const [activeTab, setActiveTab] = useState<AttendanceTab>('overview');

  const listQuery = useAttendanceRecordsAll({ month, year }, true);
  const approvalQuery = useAttendanceMonthlyApproval(month, year, canViewHr);
  // Same query as the awaiting-enrolment list, so the count costs no extra request.
  const awaitingQuery = useAwaitingEnrolment(canViewHr);
  const allRows = listQuery.data ?? [];
  const approval = approvalQuery.data ?? null;
  const awaitingCount = canViewHr ? (awaitingQuery.data?.length ?? 0) : 0;

  const filtered = useMemo(
    () =>
      filterAttendanceRecords(allRows, {
        search: appliedSearch,
      }),
    [allRows, appliedSearch],
  );

  /** Ordered ids of the filtered rows, for the drawer's previous / next arrows. */
  const filteredEmployeeIds = useMemo(
    () => filtered.map((row) => row.employeeId),
    [filtered],
  );

  const monthOptions = useMemo(
    () =>
      Array.from({ length: 12 }, (_, i) => ({
        value: i + 1,
        label: t(`hr.months.${i + 1}`),
      })),
    [t],
  );

  const monthName = t(`hr.months.${month}`);
  const pageTitle = canViewTeam
    ? t('pages.hr.attendance.listTitle')
    : t('pages.hr.attendance.myListTitle');

  const hasSearch = Boolean(appliedSearch.trim());
  const hasFilters =
    hasSearch || month !== currentMonth || year !== currentYear;

  const reviewPath = `/hr/attendance/review/${month}/${year}`;
  const visibleTab: AttendanceTab = canViewHr ? activeTab : 'overview';

  function resetPage(): void {
    setPage(1);
  }

  function handleResetFilters(): void {
    setMonth(currentMonth);
    setYear(currentYear);
    setSearch('');
    setAppliedSearch('');
    resetPage();
  }

  function handleMonthChange(value: number | null): void {
    if (value == null) {
      return;
    }
    setMonth(value);
    resetPage();
  }

  function handleYearChange(value: number | null): void {
    if (value == null) {
      return;
    }
    setYear(value);
    resetPage();
  }

  function handlePaginationChange(
    nextPage: number,
    nextPageSize: number,
  ): void {
    if (nextPageSize !== limit) {
      setLimit(nextPageSize);
      setPage(1);
      return;
    }
    setPage(nextPage);
  }

  function openDailyLogsDrawer(record: AttendanceRecord): void {
    setDrawerEmployeeId(record.employeeId);
  }

  if (listQuery.isLoading && !listQuery.data) {
    return (
      <div className="erp-pro-list-page erp-users-page erp-attendance-page erp-employees-v2 erp-attendance-v2">
        <div className="erp-att-loading">
          <Spin />
        </div>
      </div>
    );
  }

  const emptyState = (
    <div className="erp-att-empty">
      <span className="erp-att-empty-icon" aria-hidden>
        <CalendarOutlined />
      </span>
      <p className="erp-att-empty-title">
        {t('pages.hr.attendance.emptyTitle', { month: monthName, year })}
      </p>
      <p className="erp-att-empty-text">
        {t('pages.hr.attendance.emptyDescription')}
      </p>
      {canViewHr ? (
        <Button
          type="primary"
          icon={<UploadOutlined />}
          onClick={() => setImportModalOpen(true)}
          data-shot="attendance-import"
        >
          {t('pages.hr.attendance.import')}
        </Button>
      ) : null}
    </div>
  );

  // Needs-attention items: computed from data this page already loaded.
  const attentionItems: AttendanceAttentionItem[] = [];
  const attentionKey = 'pages.hr.attendance.attention';
  if (canViewHr && !listQuery.isError) {
    if (approval?.status === 'PENDING_REVIEW') {
      attentionItems.push({
        key: 'pendingReview',
        label: t(`${attentionKey}.pendingReview`, { month: monthName, year }),
        onSelect: () => router.push(reviewPath),
      });
    }
    if (approval?.status === 'UNLOCKED') {
      attentionItems.push({
        key: 'unlocked',
        label: t(`${attentionKey}.unlocked`, { month: monthName, year }),
        onSelect: () => router.push(reviewPath),
      });
    }
    if (approval?.attendanceRecalcStale) {
      attentionItems.push({
        key: 'recalcStale',
        label: t(`${attentionKey}.recalcStale`),
        onSelect: () => router.push(reviewPath),
      });
    }
    if (!listQuery.isFetching && allRows.length === 0) {
      attentionItems.push({
        key: 'noImport',
        label: t(`${attentionKey}.noImport`, { month: monthName, year }),
        onSelect: () => setActiveTab('imports'),
      });
    }
    if (awaitingCount > 0) {
      attentionItems.push({
        key: 'awaitingEnrolment',
        label: t(`${attentionKey}.awaitingEnrolment`, { count: awaitingCount }),
        onSelect: () => setActiveTab('imports'),
      });
    }
  }
  const flaggedTotal = allRows.reduce(
    (sum, row) => sum + Number(row.flaggedDays ?? 0),
    0,
  );
  if (!listQuery.isError && flaggedTotal > 0) {
    attentionItems.push({
      key: 'flagged',
      label: t(`${attentionKey}.flagged`, { days: flaggedTotal.toLocaleString() }),
      onSelect: () => setActiveTab('overview'),
    });
  }

  const overviewContent = (
    <div className="erp-pro-card erp-employees-list-card">
      <div className="erp-pro-card-toolbar erp-users-toolbar">
        <div className="erp-users-toolbar-title flex min-w-0 flex-wrap items-center gap-3">
          <span aria-hidden className="erp-employees-card-icon">
            <CalendarOutlined />
          </span>
          <h3 className="erp-pro-card-toolbar-title">{pageTitle}</h3>
          {canViewHr && approval ? (
            <Tag
              className="erp-att-status-tag"
              color={STATUS_COLORS[approval.status]}
              icon={
                approval.status === 'APPROVED' ? <LockOutlined /> : undefined
              }
            >
              {t(`pages.hr.attendance.review.status.${approval.status}`)}
            </Tag>
          ) : null}
        </div>
        <div className="erp-users-toolbar-actions flex flex-wrap items-center gap-2">
          <Tooltip title={t('common.refresh')}>
            <Button
              type="text"
              icon={<ReloadOutlined />}
              loading={listQuery.isFetching && !listQuery.isLoading}
              onClick={() => void listQuery.refetch()}
              aria-label={t('common.refresh')}
            />
          </Tooltip>
        </div>
      </div>

      {canViewTeam || hasFilters ? (
        <div className="erp-users-filter-bar">
          {canViewTeam ? (
            <Input
              allowClear
              prefix={<SearchOutlined className="erp-users-search-icon" />}
              placeholder={t('pages.hr.attendance.filters.search')}
              className="erp-users-search-input min-w-0"
              value={search}
              onChange={(event) => {
                const value = event.target.value;
                setSearch(value);
                setAppliedSearch(value.trim());
                resetPage();
              }}
              onPressEnter={() => {
                setAppliedSearch(search.trim());
                resetPage();
              }}
              onClear={() => {
                setSearch('');
                setAppliedSearch('');
                resetPage();
              }}
              aria-label={t('pages.hr.attendance.filters.search')}
            />
          ) : null}
          <span className="erp-users-filter-spacer" aria-hidden />
          {hasFilters ? (
            <Button type="link" onClick={handleResetFilters} className="!px-1">
              {t('common.reset')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="erp-pro-table-card-body">
        <AttendanceTable
          records={filtered}
          loading={listQuery.isFetching}
          onViewDailyLogs={canViewTeam ? openDailyLogsDrawer : undefined}
          pagination={{
            current: page,
            pageSize: limit,
            total: filtered.length,
            onChange: handlePaginationChange,
          }}
          emptyText={
            hasSearch && filtered.length === 0 ? (
              <div className="erp-att-empty">
                <p className="erp-att-empty-title">
                  {t('pages.hr.attendance.emptyFiltered')}
                </p>
                <Button type="link" onClick={handleResetFilters}>
                  {t('common.reset')}
                </Button>
              </div>
            ) : (
              emptyState
            )
          }
        />
      </div>
    </div>
  );

  const batch = approval?.importBatch ?? null;
  const importer = batch?.importer ?? null;
  const importsContent = (
    <div className="erp-att-tab-stack">
      <section
        className="erp-pro-card erp-att-panel"
        aria-labelledby="erp-att-imports-title"
      >
        <div className="erp-att-panel-head">
          <div className="min-w-0">
            <h3 id="erp-att-imports-title" className="erp-att-panel-title">
              {t('pages.hr.attendance.importsTab.title')}
            </h3>
            <p className="erp-att-panel-desc">
              {t('pages.hr.attendance.importsTab.description', {
                month: monthName,
                year,
              })}
            </p>
          </div>
          <Button
            type="primary"
            icon={<UploadOutlined />}
            onClick={() => setImportModalOpen(true)}
          >
            {t('pages.hr.attendance.import')}
          </Button>
        </div>
        {batch ? (
          <dl className="erp-att-panel-meta">
            <div>
              <dt>{t('pages.hr.attendance.importsTab.file')}</dt>
              <dd>{batch.fileName}</dd>
            </div>
            <div>
              <dt>{t('pages.hr.attendance.importsTab.importedAt')}</dt>
              <dd>{dayjs(batch.importedAt).format('YYYY-MM-DD HH:mm')}</dd>
            </div>
            {importer ? (
              <div>
                <dt>{t('pages.hr.attendance.importsTab.importedBy')}</dt>
                <dd>{`${importer.firstName} ${importer.lastName}`.trim()}</dd>
              </div>
            ) : null}
            <div>
              <dt>{t('pages.hr.attendance.importsTab.rows')}</dt>
              <dd className="erp-att-num">
                {`${batch.matchedRows.toLocaleString()} / ${batch.totalRows.toLocaleString()}`}
              </dd>
            </div>
            {batch.rejectedRows != null ? (
              <div>
                <dt>{t('pages.hr.attendance.importsTab.rejected')}</dt>
                <dd className="erp-att-num">
                  {batch.rejectedRows.toLocaleString()}
                </dd>
              </div>
            ) : null}
          </dl>
        ) : (
          <p className="erp-att-panel-desc">
            {t('pages.hr.attendance.importsTab.none')}
          </p>
        )}
      </section>
      <AttendanceAwaitingEnrolment />
    </div>
  );

  const scanReviewContent = (
    <section
      className="erp-pro-card erp-att-panel erp-att-note"
      aria-labelledby="erp-att-scan-title"
    >
      <span className="erp-att-note-icon" aria-hidden>
        <ClockCircleOutlined />
      </span>
      <div className="min-w-0 flex-1">
        <h3 id="erp-att-scan-title" className="erp-att-panel-title">
          {t('pages.hr.attendance.scanReviewTab.title')}
        </h3>
        <p className="erp-att-panel-desc">
          {t('pages.hr.attendance.scanReviewTab.description', {
            month: monthName,
            year,
          })}
        </p>
      </div>
      <Button
        icon={<CheckCircleOutlined />}
        onClick={() => router.push(reviewPath)}
      >
        {t('pages.hr.attendance.scanReviewTab.open', {
          month: monthName,
          year,
        })}
      </Button>
    </section>
  );

  const importsTabLabel = (
    <span className="erp-att-tab-label">
      {t('pages.hr.attendance.tabs.imports')}
      {awaitingCount > 0 ? (
        <span className="erp-att-tab-count">{awaitingCount}</span>
      ) : null}
    </span>
  );

  return (
    <div className="erp-pro-list-page erp-users-page erp-attendance-page erp-employees-v2 erp-attendance-v2">
      {listQuery.isError ? (
        <Alert
          type="error"
          showIcon
          className="mb-0"
          title={
            listQuery.error instanceof ApiRequestError
              ? listQuery.error.message
              : t('pages.hr.attendance.loadFailed')
          }
        />
      ) : null}

      <AttendanceRecalcBanner enabled={canViewHr} />

      <section
        className="erp-employees-hero"
        aria-labelledby="erp-attendance-hero-title"
      >
        <div className="erp-employees-hero-top">
          <h2
            id="erp-attendance-hero-title"
            className="erp-employees-hero-title"
          >
            {t('pages.hr.listHeroTitle', {
              title: pageTitle,
              count: filtered.length.toLocaleString(),
            })}
          </h2>
          <div className="erp-employees-hero-actions">
            <div
              className="erp-att-period"
              role="group"
              aria-label={t('pages.hr.attendance.period.label')}
            >
              <Select
                value={month}
                options={monthOptions}
                onChange={handleMonthChange}
                className="erp-att-period-month"
                classNames={{ popup: { root: 'erp-att-select-dropdown' } }}
                placeholder={t('pages.hr.attendance.filters.month')}
                aria-label={t('pages.hr.attendance.filters.month')}
              />
              <InputNumber
                value={year}
                min={2020}
                max={2030}
                onChange={handleYearChange}
                className="erp-att-period-year"
                aria-label={t('pages.hr.attendance.filters.year')}
              />
            </div>
            {canViewHr ? (
              <HrListActions
                compact={isCompact}
                extra={
                  <Button
                    icon={<CheckCircleOutlined />}
                    onClick={() => router.push(reviewPath)}
                  >
                    {t('pages.hr.attendance.review.reviewButton', {
                      month: monthName,
                      year: String(year),
                    })}
                  </Button>
                }
                extraMenuItems={[
                  {
                    key: 'review',
                    icon: <CheckCircleOutlined />,
                    label: t('pages.hr.attendance.review.reviewButton', {
                      month: monthName,
                      year: String(year),
                    }),
                    onClick: () => router.push(reviewPath),
                  },
                ]}
                primary={{
                  label: t('pages.hr.attendance.import'),
                  icon: <UploadOutlined />,
                  onClick: () => setImportModalOpen(true),
                  dataShot: 'attendance-import',
                }}
              />
            ) : null}
          </div>
        </div>
        <AttendanceStatBar
          className="erp-employees-hero-stats"
          records={filtered}
          totalEmployees={filtered.length}
          loading={listQuery.isFetching && !listQuery.data}
          importsPending={canViewHr ? awaitingCount : null}
        />
      </section>

      <AttendanceAttentionBar
        items={attentionItems}
        label={t('pages.hr.attendance.attention.label')}
        dismissLabel={t('pages.hr.attendance.attention.dismiss')}
      />

      {canViewHr ? (
        <Tabs
          className="erp-att-tabs"
          activeKey={visibleTab}
          onChange={(key) => setActiveTab(key as AttendanceTab)}
          items={[
            {
              key: 'overview',
              label: t('pages.hr.attendance.tabs.overview'),
              children: overviewContent,
            },
            {
              key: 'imports',
              label: importsTabLabel,
              children: importsContent,
            },
            {
              key: 'scanReview',
              label: t('pages.hr.attendance.tabs.scanReview'),
              children: scanReviewContent,
            },
          ]}
        />
      ) : (
        overviewContent
      )}

      {canViewHr ? (
        <AttendanceImportModal
          open={importModalOpen}
          onClose={() => setImportModalOpen(false)}
          onSuccess={() => {
            setImportModalOpen(false);
            void listQuery.refetch();
            void approvalQuery.refetch();
          }}
        />
      ) : null}

      {canViewTeam ? (
        <AttendanceDailyLogsDrawer
          employeeId={drawerEmployeeId}
          month={month}
          year={year}
          canCorrect={false}
          canEditRecords={false}
          monthOpen={false}
          employeeIds={filteredEmployeeIds}
          onEmployeeChange={setDrawerEmployeeId}
          onClose={() => setDrawerEmployeeId(undefined)}
        />
      ) : null}
    </div>
  );
}
