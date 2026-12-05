'use client';

import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { DRAWER_PREFIX, FLAG_CONFIG } from '@/components/modules/hr/attendance/attendance-day-display';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import type { AttendanceFlagResolution } from '@/lib/api/attendance.types';

const FM_REASON_PREFIX = 'pages.hr.attendance.review.record.fmReasons';

export interface FlagResolutionNotesProps {
  resolutions: ReadonlyArray<AttendanceFlagResolution> | undefined;
  /** When true, request numbers link to the approval request. */
  canOpenRequest?: boolean;
  className?: string;
}

/**
 * Inline notes under day status for each punch / early-leave flag.
 * Grey = explained / first-tier / policy; amber = pending / unexplained.
 * Wording comes from the backend resolution state — nothing is recalculated here.
 */
export default function FlagResolutionNotes({
  resolutions,
  canOpenRequest = false,
  className,
}: FlagResolutionNotesProps): React.ReactNode {
  const { t } = useEpcTranslation();
  // Covered / policy-not-counted missing clocks are omitted by the API; skip
  // POLICY_NOT_COUNTED if an older payload still includes it.
  const visible = (resolutions ?? []).filter(
    (item) => item.state !== 'POLICY_NOT_COUNTED',
  );
  if (visible.length === 0) {
    return null;
  }

  return (
    <>
      {visible.map((item) => {
        const flagLabel = t(FLAG_CONFIG[item.flag].labelKey);
        const reasonLabel = item.reasonCode
          ? t(`${FM_REASON_PREFIX}.${item.reasonCode}`)
          : '';
        const requestLink =
          canOpenRequest && item.approvalRequestId && item.requestNumber ? (
            <Link
              href={`/approvals/${item.approvalRequestId}`}
              className="erp-att-flag-res-link"
            >
              {item.requestNumber}
            </Link>
          ) : item.requestNumber ? (
            <span>{item.requestNumber}</span>
          ) : null;

        let tone: 'grey' | 'amber' = 'amber';
        let showIcon = false;
        let body: React.ReactNode = flagLabel;

        switch (item.state) {
          case 'EXPLAINED_APPROVED':
            tone = 'grey';
            body = (
              <>
                {t(`${DRAWER_PREFIX}.flagExplainedApproved`, {
                  flag: flagLabel,
                  reason: reasonLabel,
                })}
                {requestLink ? (
                  <>
                    {' ('}
                    {requestLink}
                    {')'}
                  </>
                ) : null}
              </>
            );
            break;
          case 'FIRST_TIER_APPROVED':
            tone = 'grey';
            body = t(`${DRAWER_PREFIX}.flagExplainedFirstTier`, {
              flag: flagLabel,
            });
            break;
          case 'PENDING':
            tone = 'amber';
            body = t(`${DRAWER_PREFIX}.flagExplanationPending`, {
              flag: flagLabel,
            });
            break;
          case 'UNEXPLAINED':
          default:
            tone = 'amber';
            showIcon = true;
            body = flagLabel;
            break;
        }

        return (
          <span
            key={item.flag}
            className={`erp-att-flag-res erp-att-flag-res--${tone}${
              className ? ` ${className}` : ''
            }`}
          >
            {showIcon ? (
              <AlertTriangle size={12} strokeWidth={2.25} aria-hidden />
            ) : null}
            <span>{body}</span>
          </span>
        );
      })}
    </>
  );
}
