'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import type { AttendanceRecalcJob } from '@/lib/api/attendance.types';
import {
  attendanceKeys,
  useActiveAttendanceRecalcJob,
  useAttendanceRecalcJob,
} from '@/lib/query/attendance';

const P = 'pages.hr.policySettings';

export interface AttendanceRecalcBannerProps {
  /**
   * Track this job to its end (shows a final message that can be dismissed).
   * When omitted, only a currently running job is shown.
   */
  jobId?: string | null;
  /** Skip all requests (e.g. the viewer cannot see attendance). */
  enabled?: boolean;
  /**
   * Render nothing while the job is still running (a parent shows progress,
   * e.g. in the attention bar). The finished message and data refresh still work.
   */
  hideRunning?: boolean;
}

function isFinished(job: AttendanceRecalcJob): boolean {
  return job.status === 'COMPLETED' || job.status === 'FAILED';
}

/**
 * Neutral progress banner for the background attendance recalculation that a
 * policy change starts. Refreshes attendance and payroll data when it finishes.
 */
export default function AttendanceRecalcBanner({
  jobId = null,
  enabled = true,
  hideRunning = false,
}: AttendanceRecalcBannerProps): React.ReactNode {
  const { t } = useEpcTranslation();
  const queryClient = useQueryClient();
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const tracked = useAttendanceRecalcJob(enabled ? jobId : null);
  const active = useActiveAttendanceRecalcJob(enabled && !jobId);

  const job: AttendanceRecalcJob | null = jobId
    ? (tracked.data ?? null)
    : (active.data?.job ?? null);

  const finishedId = job && isFinished(job) ? job.id : null;
  const refreshedFor = useRef<string | null>(null);
  useEffect(() => {
    if (finishedId && refreshedFor.current !== finishedId) {
      refreshedFor.current = finishedId;
      void queryClient.invalidateQueries({ queryKey: attendanceKeys.all });
      void queryClient.invalidateQueries({ queryKey: attendanceKeys.recalcJobActive() });
      void queryClient.invalidateQueries({ queryKey: ['payroll'] });
      void queryClient.invalidateQueries({
        queryKey: ['attendance-import-batch-details'],
      });
    }
  }, [finishedId, queryClient]);

  if (
    !enabled ||
    !job ||
    dismissedId === job.id ||
    (hideRunning && !isFinished(job))
  ) {
    return null;
  }

  const vars = {
    completed: job.completedMonths,
    total: job.totalMonths,
    locked: job.lockedMonths,
    error: job.error ?? '',
  };
  const finished = isFinished(job);
  const message =
    job.status === 'FAILED'
      ? t(`${P}.recalcBannerFailed`, vars)
      : job.status === 'COMPLETED'
        ? t(`${P}.recalcBannerCompleted`, vars)
        : t(`${P}.recalcBannerRunning`, vars);

  return (
    <Alert
      type={job.status === 'FAILED' ? 'warning' : 'info'}
      showIcon
      role="status"
      aria-live="polite"
      title={message}
      closable={finished ? { onClose: () => setDismissedId(job.id) } : false}
    />
  );
}
