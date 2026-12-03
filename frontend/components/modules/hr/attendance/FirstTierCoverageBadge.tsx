'use client';

import { Tag, Tooltip } from 'antd';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import type { AttendanceDailyLog } from '@/lib/api/attendance.types';

export interface FirstTierCoverageBadgeProps {
  log: Pick<
    AttendanceDailyLog,
    'coverageState' | 'coverageNote'
  >;
}

/**
 * Neutral badge for days covered by a supervisor-approved request still pending HR.
 */
export default function FirstTierCoverageBadge({
  log,
}: FirstTierCoverageBadgeProps): React.ReactNode {
  const { t } = useEpcTranslation();

  if (log.coverageState !== 'FIRST_TIER_APPROVED') {
    return null;
  }

  const badge = (
    <Tag bordered className="!m-0 !rounded-full !text-[11px] !font-normal">
      {t('pages.hr.attendance.dailyDrawer.firstTierBadge')}
    </Tag>
  );

  const note = log.coverageNote;
  if (note?.requestNumber || note?.approverRole) {
    return (
      <Tooltip
        title={t('pages.hr.attendance.dailyDrawer.firstTierTooltip', {
          requestNumber: note.requestNumber ?? '—',
          role: note.approverRole ?? '—',
        })}
      >
        {badge}
      </Tooltip>
    );
  }

  return badge;
}