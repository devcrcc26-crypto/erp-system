'use client';

import { useMemo } from 'react';
import {
  CloseCircleOutlined,
  FlagOutlined,
  PercentageOutlined,
  TeamOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { Skeleton } from 'antd';
import type { AttendanceRecord } from '@/lib/api/attendance.types';
import { useEpcTranslation } from '@/hooks/use-epc-translation';

const STAT_ACCENT = {
  blue: { bg: '#E6F1FB', fg: '#185FA5' },
  green: { bg: '#EAF3DE', fg: '#639922' },
  red: { bg: '#FCEBEB', fg: '#D32F2F' },
  amber: { bg: '#FAEEDA', fg: '#BA7517' },
  slate: { bg: '#EEF2F6', fg: '#4B5563' },
} as const;

type StatAccent = keyof typeof STAT_ACCENT;

export interface AttendanceStatBarProps {
  records: AttendanceRecord[];
  totalEmployees?: number;
  loading: boolean;
  /** Extra classes for the bar (e.g. `erp-employees-hero-stats` on the brand banner). */
  className?: string;
  /**
   * Optional fifth tile: employees awaiting enrolment / import follow-up.
   * Pass only when the parent already loaded the count (no new request).
   */
  importsPending?: number | null;
}

function AttendanceStat({
  label,
  value,
  subLabel,
  accent,
  icon,
}: {
  label: string;
  value: string;
  subLabel: string;
  accent: StatAccent;
  icon: React.ReactNode;
}): React.ReactNode {
  const tint = STAT_ACCENT[accent];
  return (
    <div className="erp-users-stat erp-contract-stat erp-contract-stat--static">
      <span
        className="erp-users-stat-chip"
        style={{ background: tint.bg, color: tint.fg }}
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1 text-left">
        <p className="erp-users-stat-label">{label}</p>
        <p className="erp-users-stat-value">{value}</p>
        <p className="erp-att-stat-hint">{subLabel}</p>
      </div>
    </div>
  );
}

/**
 * Summary chips for the loaded attendance period:
 * employees with records, present rate, absences, flagged days, and optional
 * imports pending. Everything is computed from data the page already loaded.
 */
export default function AttendanceStatBar({
  records,
  totalEmployees,
  loading,
  className = '',
  importsPending = null,
}: AttendanceStatBarProps): React.ReactNode {
  const { t } = useEpcTranslation();
  const barClassName = `erp-users-stat-bar ${className}`.trim();
  const showImports = importsPending != null;

  const stats = useMemo(() => {
    const sum = (pick: (row: AttendanceRecord) => number | undefined): number =>
      records.reduce((total, row) => total + Number(pick(row) ?? 0), 0);
    const totalPresent = sum((row) => row.presentDays);
    const totalScheduled = sum((row) => row.scheduledDays);
    return {
      employees: totalEmployees ?? records.length,
      totalPresent,
      totalScheduled,
      presentRate:
        totalScheduled > 0
          ? Math.min(100, Math.round((totalPresent / totalScheduled) * 100))
          : null,
      totalAbsent: sum((row) => row.absentDays),
      totalFlagged: sum((row) => row.flaggedDays),
      totalResolved: sum((row) => row.resolvedDays),
    };
  }, [records, totalEmployees]);

  const tileCount = showImports ? 5 : 4;

  if (loading) {
    return (
      <div className={barClassName}>
        {Array.from({ length: tileCount }, (_, index) => (
          <div key={index} className="erp-users-stat">
            <Skeleton.Avatar active size={40} shape="square" />
            <div className="min-w-0 flex-1">
              <Skeleton.Input active size="small" style={{ width: 80 }} />
              <Skeleton.Input
                active
                size="small"
                style={{ width: 48, marginTop: 4 }}
              />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className={barClassName}>
      <AttendanceStat
        label={t('pages.hr.attendance.stats.employees')}
        value={stats.employees.toLocaleString()}
        subLabel={t('pages.hr.attendance.stats.employeesHint')}
        accent="blue"
        icon={<TeamOutlined />}
      />
      <AttendanceStat
        label={t('pages.hr.attendance.stats.presentRate')}
        value={stats.presentRate == null ? '-' : `${stats.presentRate}%`}
        subLabel={t('pages.hr.attendance.stats.presentRateHint', {
          days: stats.totalPresent.toLocaleString(),
          scheduled: stats.totalScheduled.toLocaleString(),
        })}
        accent="green"
        icon={<PercentageOutlined />}
      />
      <AttendanceStat
        label={t('pages.hr.attendance.stats.totalAbsent')}
        value={stats.totalAbsent.toLocaleString()}
        subLabel={t('pages.hr.attendance.stats.totalAbsentHint')}
        accent="red"
        icon={<CloseCircleOutlined />}
      />
      <AttendanceStat
        label={t('pages.hr.attendance.stats.flaggedDays')}
        value={stats.totalFlagged.toLocaleString()}
        subLabel={t('pages.hr.attendance.stats.flaggedDaysHint', {
          resolved: stats.totalResolved.toLocaleString(),
        })}
        accent="amber"
        icon={<FlagOutlined />}
      />
      {showImports ? (
        <AttendanceStat
          label={t('pages.hr.attendance.stats.importsPending')}
          value={Number(importsPending).toLocaleString()}
          subLabel={t('pages.hr.attendance.stats.importsPendingHint')}
          accent="slate"
          icon={<UploadOutlined />}
        />
      ) : null}
    </div>
  );
}
