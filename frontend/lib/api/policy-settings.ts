import { apiGet, apiPost } from '@/lib/api/client';

export type PolicyGroup =
  | 'ATTENDANCE'
  | 'PAYROLL'
  | 'OVERTIME'
  | 'REQUESTS'
  | 'SEPARATION'
  | 'INACTIVE';

export type PolicyKind =
  | 'integer'
  | 'number'
  | 'boolean'
  | 'mode'
  | 'enum'
  | 'nullableInteger'
  | 'taxBrackets'
  | 'multipliers'
  | 'initiators'
  | 'json';

export interface TaxBracket {
  upTo: number | null;
  rate: number;
  deduction: number;
}

export interface PolicyHistoryItem {
  id: string;
  effectiveFrom: string;
  value: unknown;
  previousValue: unknown;
  reason: string;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
}

export interface PolicyItem {
  key: string;
  group: PolicyGroup;
  kind: PolicyKind;
  options: string[] | null;
  adminOnly: boolean;
  informational: boolean;
  locked: boolean;
  /** Takes effect when saved (no effective month). */
  immediate?: boolean;
  /** Effective date is any calendar day (Addis Ababa), not a month start. */
  dayLevelEffectiveFrom?: boolean;
  defaultValue: unknown;
  currentValue: unknown;
  currentSource: 'DEFAULT' | 'SETTING';
  scheduled: Array<{ effectiveFrom: string; value: unknown }>;
  history: PolicyHistoryItem[];
}

export interface PolicySettingsList {
  canEdit: boolean;
  canEditAdminOnly: boolean;
  currentMonth: string;
  items: PolicyItem[];
}

export interface AffectedRun {
  id: string;
  runNumber: string;
  month: number;
  year: number;
  status: string;
  effect: 'STALE' | 'REVIEW_REQUIRED';
}

/** Attendance months a policy change rewrites (open) vs. leaves locked. */
export interface AttendanceRecalcPreview {
  openMonths: number;
  lockedMonths: number;
  /** YYYY-MM labels of the open months, oldest first. */
  monthLabels: string[];
  /** Distinct employees with attendance in the open and locked months. */
  employeeCount: number;
  /** First affected month (YYYY-MM). */
  fromMonthLabel: string;
}

export interface PolicyPreviewResult {
  affectedRuns: AffectedRun[];
  /** Present only for policies that rewrite stored attendance. */
  attendanceRecalc?: AttendanceRecalcPreview;
}

/** Save response; jobId is set when a background attendance recalculation started. */
export type SavePolicyResult = PolicyItem & { jobId?: string };

export interface SavePolicyPayload {
  value: unknown;
  effectiveFrom: string;
  reason: string;
  confirmAffectedRuns?: boolean;
}

export function listPolicySettings(): Promise<PolicySettingsList> {
  return apiGet<PolicySettingsList>('/policy-settings');
}

export function previewPolicyChange(
  key: string,
  effectiveFrom: string,
): Promise<PolicyPreviewResult> {
  return apiPost<PolicyPreviewResult>(`/policy-settings/${key}/preview`, {
    effectiveFrom,
  });
}

export function savePolicy(key: string, payload: SavePolicyPayload): Promise<SavePolicyResult> {
  return apiPost<SavePolicyResult>(`/policy-settings/${key}`, payload);
}
