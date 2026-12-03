'use client';

import './attendance-v2.css';

import { useMemo, useState } from 'react';
import {
  Alert,
  App,
  Avatar,
  Button,
  Checkbox,
  Collapse,
  Drawer,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Spin,
  Tag,
  TimePicker,
  Tooltip,
} from 'antd';
import type { MenuProps } from 'antd';
import {
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  EyeOutlined,
  LeftOutlined,
  MoreOutlined,
  PlusOutlined,
  RightOutlined,
} from '@ant-design/icons';
import {
  CheckCircle2,
  LogIn,
  LogOut,
  Pencil,
  TimerOff,
} from 'lucide-react';
import dayjs, { type Dayjs } from 'dayjs';
import AttendanceReviewRecordModal from '@/components/modules/hr/attendance/AttendanceReviewRecordModal';
import FirstTierCoverageBadge from '@/components/modules/hr/attendance/FirstTierCoverageBadge';
import {
  REVIEW_RECORD_TYPES,
  ReviewRecordTypeIcon,
  toDateKey,
} from '@/components/modules/hr/attendance/attendance-review-record-meta';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import { ApiRequestError, toApiRequestError } from '@/lib/api/errors';
import type {
  AttendanceDailyLog,
  AttendanceDayFlag,
  AttendanceMonthStatus,
  AttendanceReviewCoverageItem,
  AttendanceReviewRecordType,
} from '@/lib/api/attendance.types';
import { detailDrawerStyles } from '@/lib/theme/layout';
import {
  useCorrectAttendanceDailyLog,
  useEmployeeAttendanceDailyLogs,
  useRemoveAttendanceReviewRecord,
} from '@/lib/query/attendance';
import { formatUserName } from '@/lib/utils/user-display';

const REASON_MIN_LENGTH = 5;
const RECORD_PREFIX = 'pages.hr.attendance.review.record';
const DRAWER_PREFIX = 'pages.hr.attendance.dailyDrawer';
/** Wide enough for one day row without horizontal scroll (phones go full width via CSS). */
/** Wide enough for date · status · clocks · flags · deduction · records without header clash. */
const DAILY_DRAWER_WIDTH = 980;

export interface AttendanceDailyLogsDrawerProps {
  employeeId: string | undefined;
  month: number;
  year: number;
  /** Clock times can be corrected (month open and attendance.edit). */
  canCorrect: boolean;
  /** attendance.edit: may add / edit / remove records on behalf. */
  canEditRecords: boolean;
  /** The month is still open for changes (not approved / locked). */
  monthOpen: boolean;
  /** Approval status, used for the "unlock the month" message. */
  approvalStatus?: AttendanceMonthStatus;
  /**
   * Ordered employee ids of the list the drawer was opened from. Together with
   * `onEmployeeChange` it enables the previous / next employee arrows.
   */
  employeeIds?: string[];
  /** Called with the neighbouring employee id when an arrow is used. */
  onEmployeeChange?: (employeeId: string) => void;
  /** Called after a record was added, edited or removed. */
  onRecordsChanged?: (info: { payrollWarning: boolean }) => void;
  onClose: () => void;
}

interface RecordSelection {
  employeeId: string | undefined;
  ids: string[];
}

interface AddTarget {
  type: AttendanceReviewRecordType;
  dates: string[];
}

type DayStatus = NonNullable<AttendanceDailyLog['dayStatus']>;
type DayFlag = Exclude<AttendanceDayFlag, 'NONE'>;

const AVATAR_COLORS = [
  'var(--color-teal-400)',
  'var(--color-blue-400)',
  'var(--color-amber-400)',
  'var(--color-teal-600)',
  'var(--color-blue-800)',
  'var(--color-red-400)',
] as const;

const STATUS_CONFIG: Record<DayStatus, { color: string; labelKey: string }> = {
  PRESENT: { color: 'success', labelKey: 'PRESENT' },
  ABSENT: { color: 'error', labelKey: 'ABSENT' },
  HALF_ABSENT: { color: 'warning', labelKey: 'HALF_ABSENT' },
  SUNDAY: { color: 'default', labelKey: 'DAY_OFF' },
  DAY_OFF: { color: 'default', labelKey: 'DAY_OFF' },
  WORKED_ON_DAY_OFF: { color: 'cyan', labelKey: 'WORKED_ON_DAY_OFF' },
  HOLIDAY: { color: 'processing', labelKey: 'HOLIDAY' },
  WORK_FROM_HOME: { color: 'cyan', labelKey: 'WORK_FROM_HOME' },
  ON_SITE: { color: 'geekblue', labelKey: 'ON_SITE' },
  LEAVE: { color: 'purple', labelKey: 'LEAVE' },
  UNPAID_LEAVE: { color: 'error', labelKey: 'UNPAID_LEAVE' },
  FIELD_MOVEMENT_PENDING: {
    color: 'orange',
    labelKey: 'FIELD_MOVEMENT_PENDING',
  },
  ENROLMENT_GRACE: { color: 'blue', labelKey: 'ENROLMENT_GRACE' },
  NOT_EMPLOYED: { color: 'default', labelKey: 'NOT_EMPLOYED' },
  INACTIVE: { color: 'orange', labelKey: 'INACTIVE' },
};

/** Days where nobody is expected at the clock, so missing punches are not flagged. */
const NO_PUNCH_EXPECTED = new Set<DayStatus>([
  'NOT_EMPLOYED',
  'INACTIVE',
  'SUNDAY',
  'DAY_OFF',
  'WORKED_ON_DAY_OFF',
  'HOLIDAY',
  'LEAVE',
  'UNPAID_LEAVE',
  'WORK_FROM_HOME',
  'ON_SITE',
  'ENROLMENT_GRACE',
]);

/** Statuses rendered muted: nobody is expected to work. */
const MUTED_STATUSES = new Set<DayStatus>([
  'SUNDAY',
  'DAY_OFF',
  'HOLIDAY',
  'NOT_EMPLOYED',
  'INACTIVE',
]);

const FLAG_CONFIG: Record<
  DayFlag,
  { labelKey: string; className: string; icon: React.ReactNode }
> = {
  MISSING_CLOCK_IN: {
    labelKey: `${DRAWER_PREFIX}.flagMissingClockIn`,
    className: 'bg-red-50 text-red-700 ring-red-200',
    icon: <LogIn size={12} strokeWidth={2.25} />,
  },
  MISSING_CLOCK_OUT: {
    labelKey: `${DRAWER_PREFIX}.flagMissingClockOut`,
    className: 'bg-amber-50 text-amber-800 ring-amber-200',
    icon: <LogOut size={12} strokeWidth={2.25} />,
  },
  EARLY_LEAVE: {
    labelKey: `${DRAWER_PREFIX}.flagEarlyLeave`,
    className: 'bg-orange-50 text-orange-800 ring-orange-200',
    icon: <TimerOff size={12} strokeWidth={2.25} />,
  },
  ON_LEAVE_BUT_SCANNED: {
    labelKey: `${DRAWER_PREFIX}.flagOnLeaveButScanned`,
    className: 'bg-violet-50 text-violet-800 ring-violet-200',
    icon: <LogIn size={12} strokeWidth={2.25} />,
  },
  SCAN_AFTER_SEPARATION: {
    labelKey: `${DRAWER_PREFIX}.flagScanAfterSeparation`,
    className: 'bg-slate-100 text-slate-700 ring-slate-300',
    icon: <LogIn size={12} strokeWidth={2.25} />,
  },
};

const FLAG_KEYS = Object.keys(FLAG_CONFIG) as DayFlag[];

/** One entry per distinct status label (SUNDAY and DAY_OFF share a label). */
const LEGEND_STATUSES: Array<{ status: DayStatus; color: string; labelKey: string }> =
  (() => {
    const seen = new Set<string>();
    const entries: Array<{ status: DayStatus; color: string; labelKey: string }> = [];
    for (const status of Object.keys(STATUS_CONFIG) as DayStatus[]) {
      const config = STATUS_CONFIG[status];
      if (!seen.has(config.labelKey)) {
        seen.add(config.labelKey);
        entries.push({ status, color: config.color, labelKey: config.labelKey });
      }
    }
    return entries;
  })();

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

function resolveDayStatus(log: AttendanceDailyLog): DayStatus {
  return log.dayStatus ?? 'PRESENT';
}

/**
 * Flags shown for a day: the stored review flag (which carries the resolved
 * state) plus any missing clock-in / clock-out on a day the employee was
 * expected at the clock, judged from the effective (corrected) times. The
 * stored flag holds one value, so a day missing both punches shows both here.
 */
function resolveDayFlags(
  log: AttendanceDailyLog,
): Array<{ flag: DayFlag; resolved: boolean }> {
  const stored = log.flag === 'NONE' ? null : log.flag;
  const expected =
    !log.isWeekend &&
    !log.isHoliday &&
    !NO_PUNCH_EXPECTED.has(resolveDayStatus(log));
  const clockIn = log.correctedClockInLocal ?? log.clockInLocal;
  const clockOut = log.correctedClockOutLocal ?? log.clockOutLocal;
  const flags: Array<{ flag: DayFlag; resolved: boolean }> = [];
  const push = (flag: DayFlag): void => {
    flags.push({ flag, resolved: stored === flag && log.flagResolved });
  };

  if (stored === 'MISSING_CLOCK_IN' || (expected && !clockIn)) {
    push('MISSING_CLOCK_IN');
  }
  if (
    stored === 'MISSING_CLOCK_OUT' ||
    (expected && !clockOut && !log.isLastExportDay)
  ) {
    push('MISSING_CLOCK_OUT');
  }
  if (stored === 'EARLY_LEAVE') {
    push('EARLY_LEAVE');
  }
  if (stored === 'ON_LEAVE_BUT_SCANNED') {
    push('ON_LEAVE_BUT_SCANNED');
  }
  if (stored === 'SCAN_AFTER_SEPARATION') {
    push('SCAN_AFTER_SEPARATION');
  }
  return flags;
}

/** Weekend / holiday / day-off days are rendered muted; absences get a quiet edge. */
function rowToneClass(log: AttendanceDailyLog): string {
  const status = resolveDayStatus(log);
  if (log.isHoliday || log.isWeekend || MUTED_STATUSES.has(status)) {
    return 'erp-att-day--muted';
  }
  if (status === 'ABSENT') {
    return 'erp-att-day--absent';
  }
  return '';
}

function parseTimeValue(value: string | null | undefined): Dayjs | undefined {
  if (!value || !/^\d{2}:\d{2}$/.test(value)) {
    return undefined;
  }
  const [hoursText, minutesText] = value.split(':');
  const hours = Number(hoursText);
  const minutes = Number(minutesText);
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return undefined;
  }
  return dayjs().hour(hours).minute(minutes).second(0).millisecond(0);
}

function formatTimeValue(value: Dayjs | null | undefined): string | undefined {
  if (!value || !value.isValid()) {
    return undefined;
  }
  return value.format('HH:mm');
}

/**
 * Effective clock time. A corrected time carries a small pencil marker whose
 * tooltip shows the original scan.
 */
function ClockCell({
  original,
  corrected,
}: {
  original: string | null | undefined;
  corrected: string | null | undefined;
}): React.ReactNode {
  const { t } = useEpcTranslation();
  const value = corrected || original;
  if (!value) {
    return <span className="erp-att-dash">-</span>;
  }
  return (
    <span className="erp-att-clock">
      <span className={corrected ? 'erp-att-clock-value--corrected' : undefined}>
        {value}
      </span>
      {corrected ? (
        <Tooltip
          title={
            original
              ? t(`${DRAWER_PREFIX}.correctedFrom`, { time: original })
              : t(`${DRAWER_PREFIX}.correctedMarker`)
          }
        >
          <span
            tabIndex={0}
            role="img"
            aria-label={t(`${DRAWER_PREFIX}.correctedMarker`)}
            className="erp-att-corrected"
          >
            <Pencil size={10} strokeWidth={2.5} aria-hidden />
          </span>
        </Tooltip>
      ) : null}
    </span>
  );
}

/** Icon-only flag with a tooltip carrying the label and any submitted explanation. */
function FlagIcon({
  flag,
  resolved,
  explanation,
}: {
  flag: DayFlag;
  resolved: boolean;
  explanation: string;
}): React.ReactNode {
  const { t } = useEpcTranslation();
  const config = FLAG_CONFIG[flag];
  const label = t(config.labelKey);
  const text = resolved
    ? t(`${DRAWER_PREFIX}.flagResolved`, { flag: label })
    : label;
  return (
    <Tooltip
      title={
        <div className="flex flex-col gap-0.5">
          <span>{text}</span>
          <span className="opacity-80">{explanation}</span>
        </div>
      }
    >
      <span
        tabIndex={0}
        role="img"
        aria-label={`${text}. ${explanation}`}
        className={`erp-att-flag-icon ring-1 ring-inset ${
          resolved ? 'bg-emerald-50 text-emerald-800 ring-emerald-200' : config.className
        }`}
      >
        {resolved ? <CheckCircle2 size={12} strokeWidth={2.25} /> : config.icon}
      </span>
    </Tooltip>
  );
}

/** Controlled modal for correcting the clock times of one day. */
function CorrectModalBody({
  log,
  onClose,
  onSaved,
}: {
  log: AttendanceDailyLog;
  onClose: () => void;
  onSaved: () => void;
}): React.ReactNode {
  const { t } = useEpcTranslation();
  const { message } = App.useApp();
  const [form] = Form.useForm<{
    correctedClockInLocal?: Dayjs | null;
    correctedClockOutLocal?: Dayjs | null;
    correctionNote: string;
  }>();
  const correctMutation = useCorrectAttendanceDailyLog();

  async function handleSave(): Promise<void> {
    const values = await form.validateFields();
    try {
      await correctMutation.mutateAsync({
        dailyLogId: log.id,
        correctedClockInLocal: formatTimeValue(values.correctedClockInLocal),
        correctedClockOutLocal: formatTimeValue(values.correctedClockOutLocal),
        correctionNote: values.correctionNote,
      });
      message.success(t('pages.hr.attendance.review.correctSuccess'));
      onClose();
      onSaved();
    } catch (error) {
      message.error(
        error instanceof ApiRequestError
          ? error.message
          : t('pages.hr.attendance.review.actionFailed'),
      );
    }
  }

  return (
    <Modal
      rootClassName="erp-att-correct-modal erp-att-form-modal"
      title={t('pages.hr.attendance.review.correctTitle')}
      open
      onCancel={onClose}
      destroyOnHidden
      centered
      width={480}
      footer={
        <div className="erp-att-drawer-footer">
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            type="primary"
            loading={correctMutation.isPending}
            onClick={() => void handleSave()}
          >
            {t('pages.hr.attendance.review.saveCorrection')}
          </Button>
        </div>
      }
    >
      <div className="erp-att-modal-banner">
        <span className="erp-att-modal-banner-label">
          {dayjs(log.date).format('dddd')}
        </span>
        <strong>{dayjs(log.date).format('D MMMM YYYY')}</strong>
        <span className="erp-att-modal-banner-meta">
          {[log.clockInLocal, log.clockOutLocal].filter(Boolean).join(' – ') ||
            '—'}
        </span>
      </div>
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        className="erp-att-form"
        initialValues={{
          correctedClockInLocal: parseTimeValue(
            log.correctedClockInLocal ?? log.clockInLocal,
          ),
          correctedClockOutLocal: parseTimeValue(
            log.correctedClockOutLocal ?? log.clockOutLocal,
          ),
          correctionNote: '',
        }}
      >
        <div className="erp-att-form-grid">
          <Form.Item
            name="correctedClockInLocal"
            label={t('pages.hr.attendance.review.correctedClockIn')}
          >
            <TimePicker
              className="w-full"
              format="HH:mm"
              needConfirm={false}
              showNow={false}
              placeholder="HH:mm"
              getPopupContainer={(node) => node.parentElement ?? document.body}
            />
          </Form.Item>
          <Form.Item
            name="correctedClockOutLocal"
            label={t('pages.hr.attendance.review.correctedClockOut')}
          >
            <TimePicker
              className="w-full"
              format="HH:mm"
              needConfirm={false}
              showNow={false}
              placeholder="HH:mm"
              getPopupContainer={(node) => node.parentElement ?? document.body}
            />
          </Form.Item>
        </div>
        <Form.Item
          name="correctionNote"
          label={t('pages.hr.attendance.review.correctionNote')}
          rules={[
            {
              required: true,
              message: t('pages.hr.attendance.review.correctionNoteRequired'),
            },
            {
              min: 10,
              message: t(`${DRAWER_PREFIX}.correctionNoteMin`),
            },
          ]}
        >
          <Input.TextArea rows={3} placeholder={t(`${DRAWER_PREFIX}.correctionNoteMin`)} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

/** Days HR can record against: working days of an employed person. */
function isRecordableDay(log: AttendanceDailyLog): boolean {
  if (log.isHoliday || log.isWeekend) {
    return false;
  }
  const status = resolveDayStatus(log);
  return (
    status !== 'SUNDAY' &&
    status !== 'DAY_OFF' &&
    status !== 'HOLIDAY' &&
    status !== 'NOT_EMPLOYED' &&
    status !== 'INACTIVE'
  );
}

/** Record types implied by the day status (shown when no review record is known). */
function derivedRecordTypes(
  log: AttendanceDailyLog,
): AttendanceReviewRecordType[] {
  const status = resolveDayStatus(log);
  const types: AttendanceReviewRecordType[] = [];
  if (status === 'LEAVE' || status === 'UNPAID_LEAVE') {
    types.push('LEAVE');
  }
  if (status === 'WORK_FROM_HOME') {
    types.push('WORK_FROM_HOME');
  }
  if (status === 'ON_SITE') {
    types.push('SITE_ASSIGNMENT');
  }
  if (
    status === 'FIELD_MOVEMENT_PENDING' ||
    log.fieldMovementEntries?.some((entry) => entry.log?.status === 'APPROVED')
  ) {
    types.push('FIELD_MOVEMENT');
  }
  return types;
}

/** "Add record" dropdown items (Leave / Field movement / WFH / Site). */
function addRecordMenu(
  t: (key: string) => string,
  onPick: (type: AttendanceReviewRecordType) => void,
): MenuProps {
  return {
    items: REVIEW_RECORD_TYPES.map((type) => ({
      key: type,
      icon: <ReviewRecordTypeIcon type={type} />,
      label: t(`${RECORD_PREFIX}.types.${type}`),
    })),
    onClick: ({ key }) => onPick(key as AttendanceReviewRecordType),
  };
}

const ACTIONS_MENU_ROOT = 'erp-row-actions-menu';

/**
 * Type icons for the records covering a day. Review records open their
 * details; types only implied by the day status are shown read-only.
 */
function RecordIcons({
  items,
  derived,
  onOpen,
}: {
  items: AttendanceReviewCoverageItem[];
  derived: AttendanceReviewRecordType[];
  onOpen: (item: AttendanceReviewCoverageItem) => void;
}): React.ReactNode {
  const { t } = useEpcTranslation();
  const covered = new Set(items.map((item) => item.type));
  const implied = derived.filter((type) => !covered.has(type));
  if (items.length === 0 && implied.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {items.map((item) => (
        <Tooltip key={`${item.type}-${item.recordId}`} title={item.label}>
          <button
            type="button"
            className="erp-att-rec-icon-btn"
            aria-label={t(`${RECORD_PREFIX}.openRecord`, { label: item.label })}
            onClick={() => onOpen(item)}
          >
            <ReviewRecordTypeIcon type={item.type} />
          </button>
        </Tooltip>
      ))}
      {implied.map((type) => (
        <Tooltip key={type} title={t(`${RECORD_PREFIX}.impliedByStatus`, {
          type: t(`${RECORD_PREFIX}.types.${type}`),
        })}
        >
          <span
            className="erp-att-rec-icon-static"
            tabIndex={0}
            role="img"
            aria-label={t(`${RECORD_PREFIX}.types.${type}`)}
          >
            <ReviewRecordTypeIcon type={type} />
          </span>
        </Tooltip>
      ))}
    </div>
  );
}

/**
 * Details of a record HR created from the review, with Edit / Remove.
 * Remove asks for a reason of at least five characters.
 */
function CoverageDetailModal({
  item,
  canManage,
  onClose,
  onEdit,
  onRemoved,
}: {
  item: AttendanceReviewCoverageItem;
  canManage: boolean;
  onClose: () => void;
  onEdit: () => void;
  onRemoved: (info: { payrollWarning: boolean }) => void;
}): React.ReactNode {
  const { t } = useEpcTranslation();
  const { message, modal } = App.useApp();
  const removeMutation = useRemoveAttendanceReviewRecord();
  const [removing, setRemoving] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const reasonValid = reason.trim().length >= REASON_MIN_LENGTH;
  const { details } = item;

  const lines: Array<{ key: string; label: string; value: string }> = [];
  const addLine = (key: string, value: string | null | undefined): void => {
    if (value && value.trim()) {
      lines.push({
        key,
        label: t(`${RECORD_PREFIX}.detail.${key}`),
        value,
      });
    }
  };
  addLine(
    'dates',
    item.recordTo === item.recordFrom
      ? dayjs(item.recordFrom).format('D MMM YYYY')
      : `${dayjs(item.recordFrom).format('D MMM')} – ${dayjs(item.recordTo).format('D MMM YYYY')}`,
  );
  addLine('reference', item.requestNumber);
  if (details.leaveType) {
    addLine(
      'leaveType',
      `${t(`${RECORD_PREFIX}.leaveTypes.${details.leaveType}`)} · ${t(`${RECORD_PREFIX}.portions.${details.dayPortion ?? 'FULL'}`)}`,
    );
  }
  if (details.fieldMovementReason) {
    addLine(
      'fmReason',
      t(`${RECORD_PREFIX}.fmReasons.${details.fieldMovementReason}`),
    );
  }
  addLine('destination', details.destination);
  addLine(
    'times',
    [details.departureTime, details.returnTime].filter(Boolean).join(' – '),
  );
  addLine('site', details.siteName);
  addLine('project', details.projectName);
  addLine('reason', details.reason);

  async function handleRemove(): Promise<void> {
    setError(null);
    try {
      const result = await removeMutation.mutateAsync({
        type: item.type,
        id: item.recordId,
        body: {
          type: item.type,
          id: item.recordId,
          employeeId: item.employeeId,
          reason: reason.trim(),
        },
      });
      message.success(t(`${RECORD_PREFIX}.removeSuccess`));
      onClose();
      onRemoved({ payrollWarning: result.payrollWarning });
      if (result.payrollWarning) {
        modal.warning({
          title: t(`${RECORD_PREFIX}.payrollWarningTitle`),
          content: t(`${RECORD_PREFIX}.payrollWarning`),
        });
      }
    } catch (caught: unknown) {
      setError(toApiRequestError(caught).message);
    }
  }

  return (
    <Modal
      rootClassName="erp-att-correct-modal erp-att-form-modal erp-att-record-modal"
      title={
        <span className="erp-att-modal-title">
          <span className={`erp-att-modal-type erp-att-modal-type--${item.type}`}>
            <ReviewRecordTypeIcon type={item.type} />
          </span>
          <span className="erp-att-modal-title-text">
            <span className="erp-att-modal-title-main">{item.label}</span>
            <span className="erp-att-modal-title-sub">
              {t(`${RECORD_PREFIX}.types.${item.type}`)}
            </span>
          </span>
        </span>
      }
      open
      onCancel={onClose}
      centered
      width={520}
      footer={
        <div className="erp-att-drawer-footer">
          {canManage && removing ? (
            <Button onClick={() => setRemoving(false)}>{t('common.cancel')}</Button>
          ) : (
            <Button onClick={onClose}>{t('common.close')}</Button>
          )}
          {canManage && !removing ? (
            <>
              <Button icon={<EditOutlined />} onClick={onEdit}>
                {t(`${RECORD_PREFIX}.edit`)}
              </Button>
              <Button
                danger
                icon={<DeleteOutlined />}
                onClick={() => setRemoving(true)}
              >
                {t(`${RECORD_PREFIX}.remove`)}
              </Button>
            </>
          ) : null}
          {canManage && removing ? (
            <Button
              danger
              type="primary"
              icon={<DeleteOutlined />}
              disabled={!reasonValid}
              loading={removeMutation.isPending}
              onClick={() => void handleRemove()}
            >
              {t(`${RECORD_PREFIX}.removeConfirm`)}
            </Button>
          ) : null}
        </div>
      }
    >
      <dl className="erp-att-record-detail">
        {lines.map((line) => (
          <div key={line.key} className="erp-att-record-detail-row">
            <dt>{line.label}</dt>
            <dd>{line.value}</dd>
          </div>
        ))}
      </dl>
      {removing ? (
        <div className="erp-att-modal-danger-panel">
          <label
            htmlFor="erp-att-record-remove-reason"
            className="erp-att-record-meta-label"
          >
            {t(`${RECORD_PREFIX}.removeReason`)}
          </label>
          <Input.TextArea
            id="erp-att-record-remove-reason"
            rows={3}
            maxLength={1000}
            value={reason}
            placeholder={t(`${RECORD_PREFIX}.reasonPlaceholder`)}
            onChange={(event) => setReason(event.target.value)}
            status={reason.length > 0 && !reasonValid ? 'error' : undefined}
            aria-invalid={reason.length > 0 && !reasonValid}
          />
          {reason.length > 0 && !reasonValid ? (
            <p className="erp-att-field-error" role="alert">
              {t(`${RECORD_PREFIX}.reasonMin`)}
            </p>
          ) : null}
        </div>
      ) : null}
      {error ? <Alert type="error" showIcon className="mt-3" title={error} /> : null}
    </Modal>
  );
}

/** Collapsible key to the status badges, flag icons and record icons. */
function DailyLegend(): React.ReactNode {
  const { t } = useEpcTranslation();
  return (
    <Collapse
      size="small"
      className="erp-att-dd-legend"
      items={[
        {
          key: 'legend',
          label: t(`${DRAWER_PREFIX}.legendTitle`),
          children: (
            <div className="erp-att-dd-legend-body">
              <section>
                <h4>{t(`${DRAWER_PREFIX}.legendStatus`)}</h4>
                <div className="erp-att-dd-legend-items">
                  {LEGEND_STATUSES.map((entry) => (
                    <Tag
                      key={entry.status}
                      color={entry.color}
                      className="!m-0 !rounded-full !px-2"
                    >
                      {t(
                        `pages.hr.attendance.review.dayStatus.${entry.labelKey}`,
                      )}
                    </Tag>
                  ))}
                </div>
              </section>
              <section>
                <h4>{t(`${DRAWER_PREFIX}.legendFlags`)}</h4>
                <div className="erp-att-dd-legend-items">
                  {FLAG_KEYS.map((flag) => (
                    <span key={flag} className="erp-att-dd-legend-item">
                      <span
                        aria-hidden
                        className={`erp-att-flag-icon ring-1 ring-inset ${FLAG_CONFIG[flag].className}`}
                      >
                        {FLAG_CONFIG[flag].icon}
                      </span>
                      {t(FLAG_CONFIG[flag].labelKey)}
                    </span>
                  ))}
                  <span className="erp-att-dd-legend-item">
                    <span
                      aria-hidden
                      className="erp-att-flag-icon bg-emerald-50 text-emerald-800 ring-1 ring-inset ring-emerald-200"
                    >
                      <CheckCircle2 size={12} strokeWidth={2.25} />
                    </span>
                    {t(`${DRAWER_PREFIX}.legendResolved`)}
                  </span>
                </div>
              </section>
              <section>
                <h4>{t(`${DRAWER_PREFIX}.legendRecords`)}</h4>
                <div className="erp-att-dd-legend-items">
                  {REVIEW_RECORD_TYPES.map((type) => (
                    <span key={type} className="erp-att-dd-legend-item">
                      <ReviewRecordTypeIcon type={type} />
                      {t(`${RECORD_PREFIX}.types.${type}`)}
                    </span>
                  ))}
                  <span className="erp-att-dd-legend-item">
                    <span aria-hidden className="erp-att-corrected">
                      <Pencil size={10} strokeWidth={2.5} />
                    </span>
                    {t(`${DRAWER_PREFIX}.legendCorrected`)}
                  </span>
                </div>
              </section>
            </div>
          ),
        },
      ]}
    />
  );
}

interface DayRowProps {
  row: AttendanceDailyLog;
  index: number;
  selectable: boolean;
  recordable: boolean;
  selected: boolean;
  coverage: AttendanceReviewCoverageItem[];
  canCorrectRow: boolean;
  canAddRow: boolean;
  onToggle: (index: number, checked: boolean, shift: boolean) => void;
  onCorrect: (log: AttendanceDailyLog) => void;
  onAdd: (type: AttendanceReviewRecordType, log: AttendanceDailyLog) => void;
  onOpenRecord: (item: AttendanceReviewCoverageItem) => void;
}

/** One compact day row: date, status, clock in / out, flags, deduction, records, actions. */
function DayRow({
  row,
  index,
  selectable,
  recordable,
  selected,
  coverage,
  canCorrectRow,
  canAddRow,
  onToggle,
  onCorrect,
  onAdd,
  onOpenRecord,
}: DayRowProps): React.ReactNode {
  const { t } = useEpcTranslation();
  const d = dayjs(row.date);
  const status = resolveDayStatus(row);
  const config = STATUS_CONFIG[status];
  const clockInEffective = row.correctedClockInLocal ?? row.clockInLocal;
  const deduction = row.dayDeduction ?? 0;
  const flags = resolveDayFlags(row);
  const dateLabel = d.format('D MMM');

  const explanationEntry = row.fieldMovementEntries?.find(
    (entry) =>
      entry.log?.status === 'SUBMITTED' ||
      entry.log?.status === 'IN_REVIEW' ||
      entry.log?.status === 'APPROVED',
  );
  const explanation = explanationEntry
    ? t(`${DRAWER_PREFIX}.explained`, { reason: explanationEntry.reason })
    : t(`${DRAWER_PREFIX}.noExplanation`);

  const notes: string[] = [];
  if (row.holidayName) {
    notes.push(row.holidayName);
  }
  if (status === 'ON_SITE' && row.siteAssignmentName && clockInEffective) {
    notes.push(row.siteAssignmentName);
  }
  if (status === 'HALF_ABSENT') {
    const leaveCover = coverage.find((item) => item.type === 'LEAVE');
    if (leaveCover) {
      notes.push(leaveCover.label);
    } else {
      notes.push(t(`${DRAWER_PREFIX}.noFieldMovement`));
    }
  }
  if (row.earlyDepartureBand === 'PENDING_APPROVAL') {
    notes.push(t('pages.hr.attendance.review.earlyDeparturePending'));
  }
  if (
    Number(row.earlyDepartureWouldDeduct ?? 0) > 0 &&
    Number(row.dayDeduction ?? 0) === 0
  ) {
    notes.push(
      t('pages.hr.attendance.review.wouldDeduct', {
        days: Number(row.earlyDepartureWouldDeduct),
      }),
    );
  }
  const noteText = notes.join(' · ');

  const statusLabel =
    status === 'ON_SITE' && clockInEffective
      ? t('pages.hr.attendance.review.dayStatus.onSiteScannedIn', {
          time: clockInEffective,
        })
      : status === 'ON_SITE' && row.siteAssignmentName
        ? t('pages.hr.attendance.review.dayStatus.onSiteAt', {
            siteName: row.siteAssignmentName,
          })
        : t(`pages.hr.attendance.review.dayStatus.${config.labelKey}`);

  const viewItems: MenuProps['items'] =
    coverage.length === 1
      ? [
          {
            key: 'view:0',
            icon: <EyeOutlined />,
            label: t(`${DRAWER_PREFIX}.actionViewRecord`),
          },
        ]
      : [
          {
            key: 'view',
            icon: <EyeOutlined />,
            label: t(`${DRAWER_PREFIX}.actionViewRecord`),
            disabled: coverage.length === 0,
            popupClassName: ACTIONS_MENU_ROOT,
            children:
              coverage.length > 0
                ? coverage.map((item, itemIndex) => ({
                    key: `view:${itemIndex}`,
                    icon: <ReviewRecordTypeIcon type={item.type} />,
                    label: item.label,
                  }))
                : undefined,
          },
        ];

  const menu: MenuProps = {
    items: [
      {
        key: 'correct',
        icon: <EditOutlined />,
        label: t(`${DRAWER_PREFIX}.actionCorrect`),
        disabled: !canCorrectRow,
      },
      {
        key: 'add',
        icon: <PlusOutlined />,
        label: t(`${RECORD_PREFIX}.addRecord`),
        disabled: !canAddRow,
        popupClassName: ACTIONS_MENU_ROOT,
        children: REVIEW_RECORD_TYPES.map((type) => ({
          key: `add:${type}`,
          icon: <ReviewRecordTypeIcon type={type} />,
          label: t(`${RECORD_PREFIX}.types.${type}`),
        })),
      },
      { type: 'divider' },
      ...(viewItems ?? []),
    ],
    onClick: ({ key }) => {
      if (key === 'correct') {
        onCorrect(row);
        return;
      }
      if (key.startsWith('add:')) {
        onAdd(key.slice('add:'.length) as AttendanceReviewRecordType, row);
        return;
      }
      if (key.startsWith('view:')) {
        const item = coverage[Number(key.slice('view:'.length))];
        if (item) {
          onOpenRecord(item);
        }
      }
    },
  };

  const hasAnyAction = canCorrectRow || canAddRow || coverage.length > 0;

  return (
    <li
      className={`erp-att-day ${rowToneClass(row)} ${selected ? 'erp-att-day--selected' : ''}`}
    >
      <div className="erp-att-day-cell erp-att-day-chk">
        {selectable && recordable ? (
          <Checkbox
            aria-label={t(`${RECORD_PREFIX}.selectDay`, { date: dateLabel })}
            checked={selected}
            onChange={(event) => {
              const native: unknown = event.nativeEvent;
              onToggle(
                index,
                event.target.checked,
                native instanceof MouseEvent && native.shiftKey,
              );
            }}
          />
        ) : null}
      </div>

      <div className="erp-att-day-cell erp-att-day-date">
        <span className="erp-att-day-weekday">{d.format('ddd')}</span>
        <span className="erp-att-day-daynum">{dateLabel}</span>
      </div>

      <div className="erp-att-day-cell erp-att-day-status">
        <Tag color={config.color} className="erp-att-status-badge !m-0 !rounded-full !px-2">
          {statusLabel}
        </Tag>
        {noteText ? (
          <Tooltip title={noteText}>
            <span className="erp-att-day-note" tabIndex={0}>
              {noteText}
            </span>
          </Tooltip>
        ) : null}
        <FirstTierCoverageBadge log={row} />
      </div>

      <div className="erp-att-day-cell erp-att-day-in">
        <span className="erp-att-day-mlabel">
          {t(`${DRAWER_PREFIX}.colIn`)}
        </span>
        <ClockCell
          original={row.clockInLocal}
          corrected={row.correctedClockInLocal}
        />
      </div>

      <div className="erp-att-day-cell erp-att-day-out">
        <span className="erp-att-day-mlabel">
          {t(`${DRAWER_PREFIX}.colOut`)}
        </span>
        <ClockCell
          original={row.clockOutLocal}
          corrected={row.correctedClockOutLocal}
        />
      </div>

      <div className="erp-att-day-cell erp-att-day-flags">
        {flags.length === 0 ? (
          <span className="erp-att-dash">-</span>
        ) : (
          flags.map(({ flag, resolved }) => (
            <FlagIcon
              key={flag}
              flag={flag}
              resolved={resolved}
              explanation={explanation}
            />
          ))
        )}
      </div>

      <div className="erp-att-day-cell erp-att-day-ded">
        <span className="erp-att-day-mlabel">
          {t('pages.hr.attendance.daily.deduction')}
        </span>
        <span
          className={`erp-att-num ${
            deduction > 0 ? 'erp-att-num--danger' : 'erp-att-num--muted'
          }`}
        >
          {deduction > 0 ? deduction : '-'}
        </span>
      </div>

      <div className="erp-att-day-cell erp-att-day-rec">
        <RecordIcons
          items={coverage}
          derived={derivedRecordTypes(row)}
          onOpen={onOpenRecord}
        />
      </div>

      <div className="erp-att-day-cell erp-att-day-act">
        <Dropdown
          trigger={['click']}
          menu={menu}
          disabled={!hasAnyAction}
          placement="bottomRight"
          rootClassName={ACTIONS_MENU_ROOT}
        >
          <Button
            type="text"
            size="small"
            className="erp-att-day-more"
            icon={<MoreOutlined />}
            disabled={!hasAnyAction}
            aria-label={t(`${DRAWER_PREFIX}.rowActions`, { date: dateLabel })}
          />
        </Dropdown>
      </div>
    </li>
  );
}

/**
 * Day-by-day attendance drawer for one employee in the review month.
 */
export default function AttendanceDailyLogsDrawer({
  employeeId,
  month,
  year,
  canCorrect,
  canEditRecords,
  monthOpen,
  approvalStatus,
  employeeIds,
  onEmployeeChange,
  onRecordsChanged,
  onClose,
}: AttendanceDailyLogsDrawerProps): React.ReactNode {
  const { t } = useEpcTranslation();
  const open = Boolean(employeeId);
  const query = useEmployeeAttendanceDailyLogs(
    employeeId,
    month,
    year,
    open,
  );
  const canAdd = canEditRecords && monthOpen;

  const [selection, setSelection] = useState<RecordSelection>({
    employeeId: undefined,
    ids: [],
  });
  const [lastChecked, setLastChecked] = useState<number | null>(null);
  const [addTarget, setAddTarget] = useState<AddTarget | null>(null);
  const [correctTarget, setCorrectTarget] =
    useState<AttendanceDailyLog | null>(null);
  const [detailItem, setDetailItem] =
    useState<AttendanceReviewCoverageItem | null>(null);
  const [editItem, setEditItem] =
    useState<AttendanceReviewCoverageItem | null>(null);

  const logs = query.data?.dailyLogs ?? [];
  const selectedIds = selection.employeeId === employeeId ? selection.ids : [];
  const coverageByLog = useMemo(() => {
    const map = new Map<string, AttendanceReviewCoverageItem[]>();
    for (const item of query.data?.reviewCoverage ?? []) {
      const list = map.get(item.dailyLogId) ?? [];
      list.push(item);
      map.set(item.dailyLogId, list);
    }
    return map;
  }, [query.data?.reviewCoverage]);

  const employee = query.data?.employee;
  const employeeName = employee ? formatUserName(employee) : '';
  const employeeCode = employee?.employeeId?.trim() || '-';
  const periodLabel = t(`${DRAWER_PREFIX}.period`, {
    month: t(`hr.months.${month}`),
    year,
  });

  const navIds = employeeIds ?? [];
  const navIndex = employeeId ? navIds.indexOf(employeeId) : -1;
  const canNavigate =
    Boolean(onEmployeeChange) && navIds.length > 1 && navIndex >= 0;

  function goToEmployee(offset: number): void {
    const next = navIds[navIndex + offset];
    if (next && onEmployeeChange) {
      onEmployeeChange(next);
    }
  }

  const absentDays = Number(query.data?.absentDays ?? 0);
  const flaggedDays = Number(query.data?.flaggedDays ?? 0);
  const resolvedDays = Number(query.data?.resolvedDays ?? 0);
  const summary = [
    {
      key: 'paid',
      label: t(`${DRAWER_PREFIX}.statPaid`),
      value: Number(query.data?.paidDays ?? query.data?.presentDays ?? 0),
      tone: 'erp-att-dd-sum--ok',
      hint: undefined as string | undefined,
    },
    {
      key: 'absent',
      label: t(`${DRAWER_PREFIX}.statAbsent`),
      value: absentDays,
      tone: absentDays > 0 ? 'erp-att-dd-sum--danger' : '',
      hint: undefined,
    },
    {
      key: 'leave',
      label: t(`${DRAWER_PREFIX}.statLeave`),
      value: Number(query.data?.leaveDaysThisMonth ?? 0),
      tone: '',
      hint: undefined,
    },
    {
      key: 'flags',
      label: t(`${DRAWER_PREFIX}.statFlagged`),
      value: flaggedDays,
      tone: flaggedDays > 0 ? 'erp-att-dd-sum--warn' : '',
      hint: t(`${DRAWER_PREFIX}.resolvedCount`, { count: resolvedDays }),
    },
  ];

  const recordableIds = logs
    .filter((log) => isRecordableDay(log))
    .map((log) => log.id);
  const allSelected =
    recordableIds.length > 0 &&
    recordableIds.every((id) => selectedIds.includes(id));

  function updateSelection(ids: string[]): void {
    setSelection({ employeeId, ids });
  }

  /** Toggles one row; with shift held, the whole range since the last click. */
  function toggleRow(index: number, checked: boolean, shift: boolean): void {
    const row = logs[index];
    if (!row) {
      return;
    }
    let rangeIds = [row.id];
    if (shift && lastChecked !== null) {
      const from = Math.min(lastChecked, index);
      const to = Math.max(lastChecked, index);
      rangeIds = logs
        .slice(from, to + 1)
        .filter((log) => isRecordableDay(log))
        .map((log) => log.id);
    }
    updateSelection(
      checked
        ? [...new Set([...selectedIds, ...rangeIds])]
        : selectedIds.filter((id) => !rangeIds.includes(id)),
    );
    setLastChecked(index);
  }

  function datesOfIds(ids: string[]): string[] {
    return logs
      .filter((log) => ids.includes(log.id))
      .map((log) => toDateKey(log.date))
      .sort();
  }

  function handleRecordsChanged(info: { payrollWarning: boolean }): void {
    updateSelection([]);
    setLastChecked(null);
    onRecordsChanged?.(info);
  }

  const drawerTitle = employee ? (
    <div className="erp-att-dd-head">
      <Avatar
        size={40}
        className="shrink-0 !rounded-xl !text-sm !font-semibold"
        style={{ background: avatarColor(employee.id) }}
      >
        {initialsOf(employee.firstName, employee.lastName)}
      </Avatar>
      <div className="erp-att-dd-head-main">
        <div className="erp-att-dd-name">{employeeName}</div>
        <div className="erp-att-dd-meta">
          <span
            className="erp-att-dd-chip"
            title={t(`${DRAWER_PREFIX}.employeeNumber`)}
          >
            {employeeCode}
          </span>
          <span>{periodLabel}</span>
          {canNavigate ? (
            <span className="erp-att-dd-position">
              {t(`${DRAWER_PREFIX}.employeePosition`, {
                current: navIndex + 1,
                total: navIds.length,
              })}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  ) : (
    t('pages.hr.attendance.review.dailyLogsTitle')
  );

  const summaryBar =
    employee && summary.length > 0 ? (
      <dl className="erp-att-dd-summary" aria-label={periodLabel}>
        {summary.map((stat) => (
          <div key={stat.key} className={`erp-att-dd-sum ${stat.tone}`}>
            <dt>{stat.label}</dt>
            <dd>
              {stat.hint ? (
                <Tooltip title={stat.hint}>
                  <span tabIndex={0}>{stat.value}</span>
                </Tooltip>
              ) : (
                stat.value
              )}
            </dd>
          </div>
        ))}
      </dl>
    ) : null;

  return (
    <>
      <Drawer
        rootClassName="erp-att-daily-drawer erp-responsive-drawer"
        closable
        title={drawerTitle}
        extra={
          canNavigate ? (
            <div className="erp-att-dd-nav" role="group">
              <Tooltip title={t(`${DRAWER_PREFIX}.prevEmployee`)}>
                <Button
                  type="text"
                  icon={<LeftOutlined />}
                  disabled={navIndex <= 0}
                  aria-label={t(`${DRAWER_PREFIX}.prevEmployee`)}
                  onClick={() => goToEmployee(-1)}
                />
              </Tooltip>
              <Tooltip title={t(`${DRAWER_PREFIX}.nextEmployee`)}>
                <Button
                  type="text"
                  icon={<RightOutlined />}
                  disabled={navIndex >= navIds.length - 1}
                  aria-label={t(`${DRAWER_PREFIX}.nextEmployee`)}
                  onClick={() => goToEmployee(1)}
                />
              </Tooltip>
            </div>
          ) : undefined
        }
        open={open}
        onClose={onClose}
        size={DAILY_DRAWER_WIDTH}
        styles={{
          body: {
            ...detailDrawerStyles.body,
            padding: '16px 20px 24px',
          },
          footer: detailDrawerStyles.footer,
          section: detailDrawerStyles.section,
          // Do not spread detailDrawerStyles.header — it locks height: 52.
          // Bottom space lives on .erp-att-dd-head (inner title), not the shell.
          header: {
            height: 'auto',
            minHeight: 72,
            padding: '16px 20px',
            marginBottom: 12,
            overflow: 'visible',
            alignItems: 'center',
            borderBottom: detailDrawerStyles.header?.borderBottom,
          },
        }}
        destroyOnHidden
      >
        {query.isLoading && !query.data ? (
          <div className="flex justify-center p-12">
            <Spin />
          </div>
        ) : (
          <div className="erp-att-dd-body">
            {summaryBar}
            <DailyLegend />

            {canEditRecords && !monthOpen ? (
              <Alert
                type="info"
                showIcon
                title={t(
                  approvalStatus === 'APPROVED'
                    ? `${RECORD_PREFIX}.monthLocked`
                    : `${RECORD_PREFIX}.monthNotOpen`,
                )}
              />
            ) : null}

            {canAdd && selectedIds.length > 0 ? (
              <div className="erp-att-record-toolbar" role="toolbar">
                <span className="erp-att-record-toolbar-count">
                  {t(`${RECORD_PREFIX}.selectedCount`, {
                    count: selectedIds.length,
                  })}
                </span>
                <Dropdown
                  trigger={['click']}
                  rootClassName={ACTIONS_MENU_ROOT}
                  menu={addRecordMenu(t, (type) =>
                    setAddTarget({ type, dates: datesOfIds(selectedIds) }),
                  )}
                >
                  <Button type="default" icon={<PlusOutlined />}>
                    {t(`${RECORD_PREFIX}.addRecord`)}
                    <DownOutlined className="!text-[10px]" />
                  </Button>
                </Dropdown>
                <Button
                  type="text"
                  onClick={() => {
                    updateSelection([]);
                    setLastChecked(null);
                  }}
                >
                  {t(`${RECORD_PREFIX}.clearSelection`)}
                </Button>
              </div>
            ) : null}

            <div
              className={`erp-att-dd-card ${canAdd ? 'is-selectable' : ''} ${
                query.isFetching ? 'is-fetching' : ''
              }`}
              aria-busy={query.isFetching}
            >
              {logs.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} className="py-8" />
              ) : (
                <>
                  {canAdd ? (
                    <div className="erp-att-dd-selectall">
                      <Checkbox
                        aria-label={t(`${RECORD_PREFIX}.selectAll`)}
                        checked={allSelected}
                        indeterminate={selectedIds.length > 0 && !allSelected}
                        disabled={recordableIds.length === 0}
                        onChange={(event) => {
                          updateSelection(
                            event.target.checked ? recordableIds : [],
                          );
                          setLastChecked(null);
                        }}
                      >
                        {t(`${RECORD_PREFIX}.selectAll`)}
                      </Checkbox>
                    </div>
                  ) : null}
                  {/* Column labels stay outside the scroll pane so rows cannot
                      paint through a sticky gap above the header. */}
                  <div className="erp-att-day erp-att-day--head" aria-hidden>
                    <div className="erp-att-day-cell erp-att-day-chk" />
                    <div className="erp-att-day-cell erp-att-day-date">
                      {t('pages.hr.attendance.daily.date')}
                    </div>
                    <div className="erp-att-day-cell erp-att-day-status">
                      {t('pages.hr.attendance.daily.status')}
                    </div>
                    <div className="erp-att-day-cell erp-att-day-in">
                      {t(`${DRAWER_PREFIX}.colIn`)}
                    </div>
                    <div className="erp-att-day-cell erp-att-day-out">
                      {t(`${DRAWER_PREFIX}.colOut`)}
                    </div>
                    <div className="erp-att-day-cell erp-att-day-flags">
                      {t(`${DRAWER_PREFIX}.colFlags`)}
                    </div>
                    <div
                      className="erp-att-day-cell erp-att-day-ded"
                      title={t('pages.hr.attendance.daily.deduction')}
                    >
                      {t(`${DRAWER_PREFIX}.colDeduction`)}
                    </div>
                    <div className="erp-att-day-cell erp-att-day-rec">
                      {t(`${DRAWER_PREFIX}.colRecords`)}
                    </div>
                    <div className="erp-att-day-cell erp-att-day-act" />
                  </div>
                  <div className="erp-att-dd-list-scroll">
                    <ul className="erp-att-dd-list">
                      {logs.map((row, index) => (
                        <DayRow
                          key={row.id}
                          row={row}
                          index={index}
                          selectable={canAdd}
                          recordable={isRecordableDay(row)}
                          selected={selectedIds.includes(row.id)}
                          coverage={coverageByLog.get(row.id) ?? []}
                          canCorrectRow={
                            canCorrect && !row.isWeekend && !row.isHoliday
                          }
                          canAddRow={canAdd && isRecordableDay(row)}
                          onToggle={toggleRow}
                          onCorrect={setCorrectTarget}
                          onAdd={(type, log) =>
                            setAddTarget({ type, dates: [toDateKey(log.date)] })
                          }
                          onOpenRecord={setDetailItem}
                        />
                      ))}
                    </ul>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </Drawer>

      {correctTarget ? (
        <CorrectModalBody
          log={correctTarget}
          onClose={() => setCorrectTarget(null)}
          onSaved={() => {
            void query.refetch();
          }}
        />
      ) : null}

      {employee && addTarget ? (
        <AttendanceReviewRecordModal
          open
          recordType={addTarget.type}
          month={month}
          year={year}
          employees={[
            {
              id: employee.id,
              employeeNumber: employeeCode,
              name: employeeName,
            },
          ]}
          dates={addTarget.dates}
          dayLogs={logs}
          onClose={() => setAddTarget(null)}
          onDone={handleRecordsChanged}
        />
      ) : null}

      {detailItem ? (
        <CoverageDetailModal
          item={detailItem}
          canManage={canAdd && detailItem.editable !== false}
          onClose={() => setDetailItem(null)}
          onEdit={() => {
            setEditItem(detailItem);
            setDetailItem(null);
          }}
          onRemoved={handleRecordsChanged}
        />
      ) : null}

      {employee && editItem ? (
        <AttendanceReviewRecordModal
          open
          recordType={editItem.type}
          month={month}
          year={year}
          employees={[
            {
              id: employee.id,
              employeeNumber: employeeCode,
              name: employeeName,
            },
          ]}
          editing={editItem}
          onClose={() => setEditItem(null)}
          onDone={handleRecordsChanged}
        />
      ) : null}
    </>
  );
}
