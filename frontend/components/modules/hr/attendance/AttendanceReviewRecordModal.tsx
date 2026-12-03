'use client';

import './attendance-v2.css';

import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Checkbox,
  DatePicker,
  Form,
  Input,
  Modal,
  Select,
  Spin,
  Tag,
  TimePicker,
  Tooltip,
} from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import {
  ReviewRecordTypeIcon,
  toDateKey,
} from '@/components/modules/hr/attendance/attendance-review-record-meta';
import FileUploadInput from '@/components/ui/FileUploadInput/FileUploadInput';
import { useEpcTranslation } from '@/hooks/use-epc-translation';
import type {
  AttendanceDailyLog,
  AttendanceReviewCoverageItem,
  AttendanceReviewDayPortion,
  AttendanceReviewFailure,
  AttendanceReviewPreviewResult,
  AttendanceReviewRecordsBody,
  AttendanceReviewRecordType,
  FieldMovementReason,
} from '@/lib/api/attendance.types';
import { toApiRequestError } from '@/lib/api/errors';
import type { LeaveType } from '@/lib/api/leave.types';
import {
  useCreateAttendanceReviewRecords,
  usePreviewAttendanceReviewRecords,
  useUpdateAttendanceReviewRecord,
} from '@/lib/query/attendance';

const PREVIEW_DEBOUNCE_MS = 500;
const MIN_REASON_LENGTH = 5;
const MAX_LISTED_ITEMS = 5;
/** Sent to the dry-run when HR has not typed a reason yet (nothing is written). */
const PREVIEW_PLACEHOLDER_REASON = 'Balance preview';
const TIME_FORMAT = 'HH:mm';

const LEAVE_TYPES: readonly LeaveType[] = [
  'ANNUAL',
  'SICK',
  'UNPAID',
  'MATERNITY',
  'PATERNITY',
  'EMERGENCY',
  'COMPASSIONATE',
  'STUDY',
  'EXAM',
] as const;

const DAY_PORTIONS: readonly AttendanceReviewDayPortion[] = [
  'FULL',
  'MORNING',
  'AFTERNOON',
] as const;

const FIELD_MOVEMENT_REASONS: readonly FieldMovementReason[] = [
  'FIELD_VISIT',
  'EARLY_LEAVE',
  'FORGOT_CLOCK_IN',
  'FORGOT_CLOCK_OUT',
] as const;

type IneligibleKey = 'noLog' | 'grace' | 'noIssue';

/** One employee shown (and sent) by the modal. */
export interface ReviewRecordEmployee {
  id: string;
  employeeNumber: string;
  name: string;
}

export interface AttendanceReviewRecordModalProps {
  open: boolean;
  recordType: AttendanceReviewRecordType;
  month: number;
  year: number;
  employees: ReviewRecordEmployee[];
  /**
   * Drawer mode: the exact days to record (YYYY-MM-DD). Omit to ask for a
   * date range inside the month (grid mode).
   */
  dates?: string[];
  /** Daily logs of the single employee; used to grey out field movement days. */
  dayLogs?: AttendanceDailyLog[];
  /** Edit mode: the existing record being changed. */
  editing?: AttendanceReviewCoverageItem;
  onClose: () => void;
  /** Called after a successful save (the queries are already invalidated). */
  onDone: (result: { payrollWarning: boolean }) => void;
}

interface FormValues {
  reason: string;
  leaveType?: LeaveType;
  dayPortion?: AttendanceReviewDayPortion;
  fieldMovementReason?: FieldMovementReason;
  destination?: string;
  departureTime?: Dayjs | null;
  returnTime?: Dayjs | null;
  notes?: string;
  siteName?: string;
  projectName?: string;
  range?: [Dayjs, Dayjs] | null;
}

type CommonBody = Omit<AttendanceReviewRecordsBody, 'employeeIds'>;

/**
 * Why a day cannot take a field movement (null = it can). Mirrors the
 * server rule: the day must be absent / half absent or carry a flag.
 */
export function fieldMovementIneligibleKey(
  log: AttendanceDailyLog | undefined,
): IneligibleKey | null {
  if (!log) {
    return 'noLog';
  }
  if (log.dayStatus === 'ENROLMENT_GRACE') {
    return 'grace';
  }
  const absent = log.dayStatus === 'ABSENT' || log.dayStatus === 'HALF_ABSENT';
  if (!absent && log.flag === 'NONE') {
    return 'noIssue';
  }
  return null;
}

/** Which field movement inputs apply to a reason code. */
function fieldMovementFields(reason: FieldMovementReason | undefined): {
  destination: boolean;
  departure: boolean;
  returnTime: boolean;
  departureLabelKey: string;
  returnLabelKey: string;
} {
  switch (reason) {
    case 'FIELD_VISIT':
      return {
        destination: true,
        departure: true,
        returnTime: true,
        departureLabelKey: 'fmTimeOut',
        returnLabelKey: 'fmReturnTime',
      };
    case 'EARLY_LEAVE':
      return {
        destination: false,
        departure: true,
        returnTime: false,
        departureLabelKey: 'fmLeftAt',
        returnLabelKey: 'fmReturnTime',
      };
    case 'FORGOT_CLOCK_IN':
      return {
        destination: false,
        departure: false,
        returnTime: true,
        departureLabelKey: 'fmClockOut',
        returnLabelKey: 'fmClockIn',
      };
    case 'FORGOT_CLOCK_OUT':
      return {
        destination: false,
        departure: true,
        returnTime: false,
        departureLabelKey: 'fmClockOut',
        returnLabelKey: 'fmClockIn',
      };
    default:
      return {
        destination: false,
        departure: false,
        returnTime: false,
        departureLabelKey: 'fmTimeOut',
        returnLabelKey: 'fmReturnTime',
      };
  }
}

function isFailure(value: unknown): value is AttendanceReviewFailure {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.employeeNumber === 'string' &&
    typeof candidate.date === 'string' &&
    typeof candidate.message === 'string'
  );
}

function failuresFromDetails(details: unknown): AttendanceReviewFailure[] {
  return Array.isArray(details) ? details.filter(isFailure) : [];
}

function parseTime(value: string | null | undefined): Dayjs | null {
  if (!value || !/^\d{2}:\d{2}$/.test(value)) {
    return null;
  }
  const parsed = dayjs(`2000-01-01T${value}:00`);
  return parsed.isValid() ? parsed : null;
}

function formatTime(value: Dayjs | null | undefined): string | undefined {
  return value && value.isValid() ? value.format(TIME_FORMAT) : undefined;
}

/** Days in [from, to] that are not Sundays (client estimate of working days). */
function countWorkingDays(from: Dayjs, to: Dayjs): number {
  let count = 0;
  for (
    let cursor = from.startOf('day');
    !cursor.isAfter(to, 'day');
    cursor = cursor.add(1, 'day')
  ) {
    if (cursor.day() !== 0) {
      count += 1;
    }
  }
  return count;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * Create / edit leave, field movement, work from home and site assignment on
 * behalf of employees from the attendance review.
 *
 * Mount it on demand (`{target ? <AttendanceReviewRecordModal open ... /> : null}`):
 * form and preview state start fresh on every mount.
 */
export default function AttendanceReviewRecordModal({
  open,
  recordType,
  month,
  year,
  employees,
  dates,
  dayLogs,
  editing,
  onClose,
  onDone,
}: AttendanceReviewRecordModalProps): React.ReactNode {
  const { t } = useEpcTranslation();
  const { message, modal } = App.useApp();
  const [form] = Form.useForm<FormValues>();
  const prefix = 'pages.hr.attendance.review.record';
  const isEdit = Boolean(editing);
  const isRangeMode = dates === undefined && !isEdit;

  const createMutation = useCreateAttendanceReviewRecords(month, year);
  const updateMutation = useUpdateAttendanceReviewRecord();
  const { mutateAsync: runPreview } = usePreviewAttendanceReviewRecords(
    month,
    year,
  );

  const [fmSelected, setFmSelected] = useState<string[]>(() =>
    (dates ?? []).filter(
      (date) =>
        fieldMovementIneligibleKey(
          (dayLogs ?? []).find((log) => toDateKey(log.date) === date),
        ) === null,
    ),
  );
  const [failures, setFailures] = useState<AttendanceReviewFailure[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveWarnings, setSaveWarnings] = useState<string[]>([]);
  const [attachmentFiles, setAttachmentFiles] = useState<File[]>([]);
  const [previewState, setPreviewState] = useState<{
    key: string;
    result: AttendanceReviewPreviewResult | null;
    error: string | null;
  }>({ key: '', result: null, error: null });

  const values = Form.useWatch([], form);
  const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
  const monthStart = useMemo(
    () => dayjs(`${monthPrefix}-01`),
    [monthPrefix],
  );
  const monthEnd = useMemo(() => monthStart.endOf('month'), [monthStart]);

  useEffect(() => {
    if (open) {
      setAttachmentFiles([]);
    }
  }, [open]);

  const logByDate = useMemo(() => {
    const map = new Map<string, AttendanceDailyLog>();
    for (const log of dayLogs ?? []) {
      map.set(toDateKey(log.date), log);
    }
    return map;
  }, [dayLogs]);

  const fmDays = useMemo(
    () =>
      (dates ?? []).map((date) => ({
        date,
        ineligible: fieldMovementIneligibleKey(logByDate.get(date)),
      })),
    [dates, logByDate],
  );

  const editable = useMemo(() => {
    if (!editing) {
      return true;
    }
    const inMonth = (key: string): boolean => key.startsWith(monthPrefix);
    return (
      inMonth(editing.recordFrom) &&
      inMonth(editing.recordTo) &&
      editing.recordDates.every(inMonth)
    );
  }, [editing, monthPrefix]);

  // Read once: callers mount this modal on demand, so each open is fresh.
  const [initialValues] = useState<FormValues>(() => {
    const details = editing?.details;
    return {
      reason: details?.reason ?? '',
      leaveType: details?.leaveType,
      dayPortion: details?.dayPortion ?? 'FULL',
      fieldMovementReason: details?.fieldMovementReason,
      destination: details?.destination ?? undefined,
      departureTime: parseTime(details?.departureTime),
      returnTime: parseTime(details?.returnTime),
      notes: details?.notes ?? undefined,
      siteName: details?.siteName,
      projectName: details?.projectName ?? undefined,
      range: null,
    };
  });

  const leaveLabel = (type: string): string =>
    t(`${prefix}.leaveTypes.${type}`);

  /** Resolves the request days; null while the user has not chosen any. */
  const resolveDays = (): Pick<
    CommonBody,
    'dates' | 'dateFrom' | 'dateTo'
  > | null => {
    if (editing) {
      return recordType === 'FIELD_MOVEMENT' || recordType === 'WORK_FROM_HOME'
        ? { dates: editing.recordDates }
        : { dateFrom: editing.recordFrom, dateTo: editing.recordTo };
    }
    if (dates) {
      const chosen = recordType === 'FIELD_MOVEMENT' ? fmSelected : dates;
      return chosen.length > 0 ? { dates: chosen } : null;
    }
    const range = values?.range;
    if (!range || !range[0] || !range[1]) {
      return null;
    }
    return {
      dateFrom: range[0].format('YYYY-MM-DD'),
      dateTo: range[1].format('YYYY-MM-DD'),
    };
  };

  /** Request body without employees; null while required fields are missing. */
  const buildCommon = (reasonOverride?: string): CommonBody | null => {
    const days = resolveDays();
    if (!days) {
      return null;
    }
    const reason = (values?.reason ?? '').trim();
    const finalReason =
      reason.length >= MIN_REASON_LENGTH ? reason : (reasonOverride ?? reason);
    const base: CommonBody = { type: recordType, reason: finalReason, ...days };

    switch (recordType) {
      case 'LEAVE':
        if (!values?.leaveType) {
          return null;
        }
        return {
          ...base,
          leaveType: values.leaveType,
          dayPortion: values.dayPortion ?? 'FULL',
        };
      case 'FIELD_MOVEMENT': {
        const reasonCode = values?.fieldMovementReason;
        if (!reasonCode) {
          return null;
        }
        const fields = fieldMovementFields(reasonCode);
        const destination = values?.destination?.trim() ?? '';
        const departureTime = formatTime(values?.departureTime);
        const returnTime = formatTime(values?.returnTime);
        if (fields.destination && destination.length < 3) {
          return null;
        }
        if (fields.departure && !departureTime) {
          return null;
        }
        if (reasonCode === 'FORGOT_CLOCK_IN' && !returnTime) {
          return null;
        }
        const notes = values?.notes?.trim();
        return {
          ...base,
          fieldMovementReason: reasonCode,
          ...(fields.destination ? { destination } : {}),
          ...(fields.departure && departureTime ? { departureTime } : {}),
          ...(fields.returnTime && returnTime ? { returnTime } : {}),
          ...(notes ? { notes } : {}),
        };
      }
      case 'SITE_ASSIGNMENT': {
        const siteName = values?.siteName?.trim() ?? '';
        if (!siteName) {
          return null;
        }
        const projectName = values?.projectName?.trim();
        return {
          ...base,
          siteName,
          ...(projectName ? { projectName } : {}),
        };
      }
      case 'WORK_FROM_HOME':
        return base;
    }
  };

  const employeeIds = employees.map((employee) => employee.id);
  const previewBody: AttendanceReviewRecordsBody | null = (() => {
    if (!open || isEdit) {
      return null;
    }
    const common = buildCommon(PREVIEW_PLACEHOLDER_REASON);
    return common ? { ...common, employeeIds } : null;
  })();
  const previewKey = previewBody ? JSON.stringify(previewBody) : '';

  // Auto dry-run: failures + leave balance impact before anything is saved.
  // The result is stored with the request it answers, so a result for an old
  // request is never shown for the current one.
  useEffect(() => {
    if (!previewKey) {
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      // previewKey is the JSON of a validated request body (see above).
      const body = JSON.parse(previewKey) as AttendanceReviewRecordsBody;
      runPreview(body)
        .then((result) => {
          if (!cancelled) {
            setPreviewState({ key: previewKey, result, error: null });
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            setPreviewState({
              key: previewKey,
              result: null,
              error: toApiRequestError(error).message,
            });
          }
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [previewKey, runPreview]);

  const previewReady = previewKey !== '' && previewState.key === previewKey;
  const preview = previewReady ? previewState.result : null;
  const previewError = previewReady ? previewState.error : null;
  const previewLoading = previewKey !== '' && !previewReady;

  // Summary: employees x working days = total days.
  const summary = useMemo(() => {
    let dayCount: number | null = null;
    if (dates) {
      dayCount = recordType === 'FIELD_MOVEMENT' ? fmSelected.length : dates.length;
    } else if (values?.range?.[0] && values.range[1]) {
      dayCount = countWorkingDays(values.range[0], values.range[1]);
    }
    if (dayCount === null || isEdit) {
      return null;
    }
    const factor =
      recordType === 'LEAVE' && (values?.dayPortion ?? 'FULL') !== 'FULL'
        ? 0.5
        : 1;
    return {
      employees: employees.length,
      days: dayCount,
      total: employees.length * dayCount * factor,
    };
  }, [dates, employees.length, fmSelected.length, isEdit, recordType, values]);

  const submitting = createMutation.isPending || updateMutation.isPending;

  async function handleOk(): Promise<void> {
    try {
      await form.validateFields();
    } catch {
      return;
    }
    const common = buildCommon();
    if (!common) {
      setSaveError(t(`${prefix}.incomplete`));
      return;
    }
    setSaveError(null);
    setFailures([]);
    setSaveWarnings([]);

    try {
      if (editing) {
        const result = await updateMutation.mutateAsync({
          type: recordType,
          id: editing.recordId,
          body: {
            ...common,
            id: editing.recordId,
            employeeId: editing.employeeId,
          },
        });
        message.success(t(`${prefix}.updateSuccess`));
        finish(result.payrollWarning, result.warnings);
        return;
      }

      const result = await createMutation.mutateAsync({
        body: { ...common, employeeIds },
        files:
          recordType === 'LEAVE' && attachmentFiles.length > 0
            ? attachmentFiles
            : undefined,
      });
      if (!result.success) {
        setFailures(result.failures);
        setSaveWarnings(result.warnings);
        return;
      }
      message.success(
        t(`${prefix}.createSuccess`, { count: result.created.length }),
      );
      finish(result.payrollWarning, result.warnings);
    } catch (error: unknown) {
      const apiError = toApiRequestError(error);
      setFailures(failuresFromDetails(apiError.details));
      setSaveError(apiError.message);
    }
  }

  function finish(payrollWarning: boolean, warnings: string[]): void {
    onClose();
    onDone({ payrollWarning });
    if (payrollWarning || warnings.length > 0) {
      modal.warning({
        title: t(`${prefix}.payrollWarningTitle`),
        content: (
          <div className="flex flex-col gap-1.5">
            {payrollWarning ? <p className="m-0">{t(`${prefix}.payrollWarning`)}</p> : null}
            {warnings.map((warning) => (
              <p key={warning} className="m-0 text-[13px]">
                {warning}
              </p>
            ))}
          </div>
        ),
      });
    }
  }

  const failureLine = (failure: AttendanceReviewFailure): string =>
    t(`${prefix}.failureLine`, {
      employee: failure.employeeNumber,
      date: dayjs(failure.date).format('D MMM'),
      message: failure.message,
    });

  const typeLabel = t(`${prefix}.types.${recordType}`);
  const fmReason = values?.fieldMovementReason;
  const fmShape = fieldMovementFields(fmReason);
  const shownFailures = failures.length > 0 ? failures : (preview?.failures ?? []);
  const impacts = preview?.balanceImpacts ?? [];
  const hasFailures = shownFailures.length > 0;
  const okDisabled =
    submitting ||
    !editable ||
    (!isEdit && (hasFailures || previewLoading || employees.length === 0));

  return (
    <Modal
      rootClassName="erp-att-correct-modal erp-att-form-modal erp-att-record-modal"
      title={
        <span className="erp-att-modal-title">
          <span className={`erp-att-modal-type erp-att-modal-type--${recordType}`}>
            <ReviewRecordTypeIcon type={recordType} />
          </span>
          <span className="erp-att-modal-title-text">
            <span className="erp-att-modal-title-main">
              {isEdit
                ? t(`${prefix}.modalTitleEdit`, { type: typeLabel })
                : t(`${prefix}.modalTitleCreate`, { type: typeLabel })}
            </span>
            <span className="erp-att-modal-title-sub">{typeLabel}</span>
          </span>
        </span>
      }
      open={open}
      onCancel={onClose}
      destroyOnHidden
      centered
      width={560}
      styles={{ body: { maxHeight: '70vh', overflowY: 'auto' } }}
      footer={
        <div className="erp-att-drawer-footer">
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            type="primary"
            disabled={okDisabled}
            loading={submitting}
            onClick={() => void handleOk()}
          >
            {isEdit ? t(`${prefix}.saveEdit`) : t(`${prefix}.saveCreate`)}
          </Button>
        </div>
      }
    >
      <div className="erp-att-record-meta">
        <span className="erp-att-record-meta-label">
          {t(`${prefix}.employeesCount`, { count: employees.length })}
        </span>
        <div className="erp-att-record-chips">
          {employees.slice(0, MAX_LISTED_ITEMS + 1).map((employee) => (
            <Tag key={employee.id} className="!m-0">
              {employee.employeeNumber} · {employee.name}
            </Tag>
          ))}
          {employees.length > MAX_LISTED_ITEMS + 1 ? (
            <Tag className="!m-0">
              {t(`${prefix}.more`, {
                count: employees.length - (MAX_LISTED_ITEMS + 1),
              })}
            </Tag>
          ) : null}
        </div>
      </div>

      {!editable ? (
        <Alert
          type="warning"
          showIcon
          className="mb-3"
          title={t(`${prefix}.spansMonths`)}
        />
      ) : null}

      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        className="erp-att-form"
        initialValues={initialValues}
      >
        {isRangeMode ? (
          <Form.Item
            name="range"
            label={t(`${prefix}.dateRange`)}
            extra={t(`${prefix}.dateRangeHint`)}
            rules={[
              { required: true, message: t(`${prefix}.dateRangeRequired`) },
            ]}
          >
            <DatePicker.RangePicker
              className="w-full"
              format="D MMM YYYY"
              defaultPickerValue={[monthStart, monthStart]}
              disabledDate={(current) =>
                current.isBefore(monthStart, 'day') ||
                current.isAfter(monthEnd, 'day')
              }
              getPopupContainer={(node) => node.parentElement ?? document.body}
            />
          </Form.Item>
        ) : null}

        {dates && !isEdit ? (
          <div className="erp-att-record-days">
            <span className="erp-att-record-meta-label">
              {recordType === 'FIELD_MOVEMENT'
                ? t(`${prefix}.fmDays`)
                : t(`${prefix}.days`)}
            </span>
            {recordType === 'FIELD_MOVEMENT' ? (
              <div className="erp-att-record-daylist">
                {fmDays.map((day) => {
                  const checkbox = (
                    <Checkbox
                      key={day.date}
                      disabled={day.ineligible !== null}
                      checked={fmSelected.includes(day.date)}
                      onChange={(event) =>
                        setFmSelected((current) =>
                          event.target.checked
                            ? [...current, day.date].sort()
                            : current.filter((entry) => entry !== day.date),
                        )
                      }
                    >
                      {dayjs(day.date).format('ddd D MMM')}
                    </Checkbox>
                  );
                  return day.ineligible ? (
                    <Tooltip
                      key={day.date}
                      title={t(`${prefix}.ineligible.${day.ineligible}`)}
                    >
                      <span>{checkbox}</span>
                    </Tooltip>
                  ) : (
                    checkbox
                  );
                })}
              </div>
            ) : (
              <div className="erp-att-record-chips">
                {dates.map((date) => (
                  <Tag key={date} className="!m-0">
                    {dayjs(date).format('ddd D MMM')}
                  </Tag>
                ))}
              </div>
            )}
            {recordType === 'FIELD_MOVEMENT' && fmSelected.length === 0 ? (
              <p className="erp-att-field-error" role="alert">
                {t(`${prefix}.fmNoEligibleDays`)}
              </p>
            ) : null}
          </div>
        ) : null}

        {isEdit && editing ? (
          <div className="erp-att-record-days">
            <span className="erp-att-record-meta-label">
              {t(`${prefix}.days`)}
            </span>
            <p className="erp-att-record-hint">
              {dayjs(editing.recordFrom).format('D MMM')}
              {editing.recordTo !== editing.recordFrom
                ? ` – ${dayjs(editing.recordTo).format('D MMM')}`
                : ''}
              {editing.requestNumber ? ` · ${editing.requestNumber}` : ''}
            </p>
          </div>
        ) : null}

        {recordType === 'LEAVE' ? (
          <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
            <Form.Item
              name="leaveType"
              label={t(`${prefix}.leaveType`)}
              rules={[
                { required: true, message: t(`${prefix}.leaveTypeRequired`) },
              ]}
            >
              <Select
                placeholder={t(`${prefix}.leaveType`)}
                options={LEAVE_TYPES.map((type) => ({
                  value: type,
                  label: leaveLabel(type),
                }))}
                getPopupContainer={(node) => node.parentElement ?? document.body}
              />
            </Form.Item>
            <Form.Item name="dayPortion" label={t(`${prefix}.dayPortion`)}>
              <Select
                options={DAY_PORTIONS.map((portion) => ({
                  value: portion,
                  label: t(`${prefix}.portions.${portion}`),
                }))}
                getPopupContainer={(node) => node.parentElement ?? document.body}
              />
            </Form.Item>
          </div>
        ) : null}

        {recordType === 'FIELD_MOVEMENT' ? (
          <>
            <Form.Item
              name="fieldMovementReason"
              label={t(`${prefix}.fmReason`)}
              rules={[
                { required: true, message: t(`${prefix}.fmReasonRequired`) },
              ]}
            >
              <Select
                placeholder={t(`${prefix}.fmReason`)}
                options={FIELD_MOVEMENT_REASONS.map((reason) => ({
                  value: reason,
                  label: t(`${prefix}.fmReasons.${reason}`),
                }))}
                getPopupContainer={(node) => node.parentElement ?? document.body}
              />
            </Form.Item>
            {fmShape.destination ? (
              <Form.Item
                name="destination"
                label={t(`${prefix}.fmDestination`)}
                rules={[
                  { required: true, message: t(`${prefix}.fmDestinationRequired`) },
                  { min: 3, message: t(`${prefix}.fmDestinationRequired`) },
                  { max: 255 },
                ]}
              >
                <Input />
              </Form.Item>
            ) : null}
            {fmShape.departure || fmShape.returnTime ? (
              <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
                {fmShape.departure ? (
                  <Form.Item
                    name="departureTime"
                    label={t(`${prefix}.${fmShape.departureLabelKey}`)}
                    rules={[
                      { required: true, message: t(`${prefix}.timeRequired`) },
                    ]}
                  >
                    <TimePicker
                      className="w-full"
                      format={TIME_FORMAT}
                      needConfirm={false}
                      showNow={false}
                      placeholder={TIME_FORMAT}
                      getPopupContainer={(node) =>
                        node.parentElement ?? document.body
                      }
                    />
                  </Form.Item>
                ) : null}
                {fmShape.returnTime ? (
                  <Form.Item
                    name="returnTime"
                    label={t(`${prefix}.${fmShape.returnLabelKey}`)}
                    rules={
                      fmReason === 'FORGOT_CLOCK_IN'
                        ? [{ required: true, message: t(`${prefix}.timeRequired`) }]
                        : []
                    }
                  >
                    <TimePicker
                      className="w-full"
                      format={TIME_FORMAT}
                      needConfirm={false}
                      showNow={false}
                      placeholder={TIME_FORMAT}
                      getPopupContainer={(node) =>
                        node.parentElement ?? document.body
                      }
                    />
                  </Form.Item>
                ) : null}
              </div>
            ) : null}
            <Form.Item
              name="notes"
              label={t(`${prefix}.notes`)}
              extra={t(`${prefix}.notesHint`)}
              rules={[{ max: 1000 }]}
            >
              <Input.TextArea rows={2} />
            </Form.Item>
          </>
        ) : null}

        {recordType === 'SITE_ASSIGNMENT' ? (
          <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
            <Form.Item
              name="siteName"
              label={t(`${prefix}.siteName`)}
              rules={[
                { required: true, message: t(`${prefix}.siteNameRequired`) },
                { max: 255 },
              ]}
            >
              <Input />
            </Form.Item>
            <Form.Item
              name="projectName"
              label={t(`${prefix}.projectName`)}
              rules={[{ max: 255 }]}
            >
              <Input />
            </Form.Item>
          </div>
        ) : null}

        {recordType === 'WORK_FROM_HOME' ? (
          <p className="erp-att-record-hint">{t(`${prefix}.wfhHint`)}</p>
        ) : null}

        <Form.Item
          name="reason"
          label={t(`${prefix}.reason`)}
          rules={[
            { required: true, message: t(`${prefix}.reasonRequired`) },
            {
              validator: (_rule, value: string | undefined) =>
                (value ?? '').trim().length >= MIN_REASON_LENGTH
                  ? Promise.resolve()
                  : Promise.reject(new Error(t(`${prefix}.reasonMin`))),
            },
            { max: 1000 },
          ]}
        >
          <Input.TextArea
            rows={3}
            placeholder={t(`${prefix}.reasonPlaceholder`)}
            maxLength={1000}
          />
        </Form.Item>

        {recordType === 'LEAVE' && !isEdit ? (
          <Form.Item label={t(`${prefix}.attachments`)}>
            <FileUploadInput
              files={attachmentFiles}
              onChange={setAttachmentFiles}
              accept=".pdf,.jpg,.jpeg,.png,.doc,.docx"
              multiple
              disabled={submitting}
            />
          </Form.Item>
        ) : null}
      </Form>

      {recordType === 'LEAVE' && !isEdit && impacts.length > 0 ? (
        <div className="erp-att-record-balance">
          <span className="erp-att-record-meta-label">
            {t(`${prefix}.balancePreview`)}
          </span>
          <ul className="erp-att-record-balance-list">
            {impacts.slice(0, MAX_LISTED_ITEMS).map((impact) => (
              <li key={impact.employeeId}>
                <span className="erp-att-record-balance-emp">
                  {impact.employeeNumber}
                </span>
                {impact.affectsBalance ? (
                  impact.years.map((entry) => (
                    <span
                      key={entry.year}
                      className={
                        entry.remainingAfter < 0
                          ? 'erp-att-record-balance-bad'
                          : undefined
                      }
                    >
                      {leaveLabel(impact.balanceLeaveType)}
                      {impact.years.length > 1 ? ` ${entry.year}` : ''}:{' '}
                      {formatNumber(entry.remainingBefore)} →{' '}
                      {formatNumber(entry.remainingAfter)}
                    </span>
                  ))
                ) : (
                  <span>
                    {t(`${prefix}.balanceNoDeduct`, {
                      type: leaveLabel(impact.balanceLeaveType),
                    })}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {impacts.length > MAX_LISTED_ITEMS ? (
            <p className="erp-att-record-hint">
              {t(`${prefix}.more`, { count: impacts.length - MAX_LISTED_ITEMS })}
            </p>
          ) : null}
        </div>
      ) : null}

      {summary ? (
        <div className="erp-att-record-summary">
          <strong>
            {t(`${prefix}.summary`, {
              employees: summary.employees,
              days: summary.days,
              total: formatNumber(summary.total),
            })}
          </strong>
          {isRangeMode ? (
            <span className="erp-att-record-hint">
              {t(`${prefix}.summaryEstimate`)}
            </span>
          ) : null}
        </div>
      ) : null}

      {previewLoading && !isEdit ? (
        <div className="erp-att-record-checking">
          <Spin size="small" /> {t(`${prefix}.checking`)}
        </div>
      ) : null}

      {previewError ? (
        <Alert type="error" showIcon className="mt-3" title={previewError} />
      ) : null}

      {hasFailures ? (
        <Alert
          type="error"
          showIcon
          className="mt-3"
          title={t(`${prefix}.failuresTitle`)}
          description={
            <ul className="erp-att-record-failures">
              {shownFailures.map((failure, index) => (
                <li key={`${failure.employeeNumber}-${failure.date}-${index}`}>
                  {failureLine(failure)}
                </li>
              ))}
            </ul>
          }
        />
      ) : null}

      {(preview?.warnings.length ?? 0) > 0 || saveWarnings.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          className="mt-3"
          title={t(`${prefix}.warningsTitle`)}
          description={
            <ul className="erp-att-record-failures">
              {[...(preview?.warnings ?? []), ...saveWarnings].map(
                (warning) => (
                  <li key={warning}>{warning}</li>
                ),
              )}
            </ul>
          }
        />
      ) : null}

      {saveError && failures.length === 0 ? (
        <Alert type="error" showIcon className="mt-3" title={saveError} />
      ) : null}
    </Modal>
  );
}
