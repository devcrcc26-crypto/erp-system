import {
  CalendarOutlined,
  EnvironmentOutlined,
  HomeOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import type { AttendanceReviewRecordType } from '@/lib/api/attendance.types';

/** Record types HR can add from the attendance review, in menu order. */
export const REVIEW_RECORD_TYPES: readonly AttendanceReviewRecordType[] = [
  'LEAVE',
  'FIELD_MOVEMENT',
  'WORK_FROM_HOME',
  'SITE_ASSIGNMENT',
] as const;

const TYPE_ICONS: Record<AttendanceReviewRecordType, React.ReactNode> = {
  LEAVE: <CalendarOutlined />,
  FIELD_MOVEMENT: <SwapOutlined />,
  WORK_FROM_HOME: <HomeOutlined />,
  SITE_ASSIGNMENT: <EnvironmentOutlined />,
};

/**
 * Coloured type icon. Colour lives in attendance-v2.css
 * (`.erp-att-rec-icon--TYPE`); the toolbar and chrome stay neutral.
 */
export function ReviewRecordTypeIcon({
  type,
  title,
}: {
  type: AttendanceReviewRecordType;
  title?: string;
}): React.ReactNode {
  return (
    <span
      className={`erp-att-rec-icon erp-att-rec-icon--${type}`}
      title={title}
      aria-hidden={title ? undefined : true}
    >
      {TYPE_ICONS[type]}
    </span>
  );
}

/** YYYY-MM-DD from an ISO timestamp or date string (no timezone shift). */
export function toDateKey(value: string): string {
  return value.slice(0, 10);
}
