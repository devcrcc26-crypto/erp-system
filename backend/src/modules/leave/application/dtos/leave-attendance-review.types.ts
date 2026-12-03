import type { LeaveType } from '@prisma/client';

/** Day portion allowed on a leave recorded from an HR attendance review. */
export type AttendanceReviewDayPortion = 'FULL' | 'MORNING' | 'AFTERNOON';

/** Optional supporting file (e.g. medical certificate) attached to the leave. */
export interface AttendanceReviewLeaveFile {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
}

/** Fields shared by create and edit of an attendance-review leave. */
export interface AttendanceReviewLeaveFields {
  leaveType: LeaveType;
  /** One calendar day per entry (Addis/UTC date-only). */
  dates: Date[];
  dayPortion: AttendanceReviewDayPortion;
  reason: string;
  /** Optional; file attach is skipped when empty. */
  files?: AttendanceReviewLeaveFile[];
  /** When true, a missing sick certificate is returned as a warning only. */
  warnOnlySickCertificate?: boolean;
}

export interface CreateApprovedFromAttendanceReviewInput
  extends AttendanceReviewLeaveFields {
  employeeId: string;
  companyId: string;
  actorUserId: string;
}

export interface AttendanceReviewLeaveResult {
  leaveId: string;
  requestNumber: string;
  days: number;
  warnings: string[];
}

export interface CancelApprovedFromAttendanceReviewInput {
  leaveId: string;
  companyId: string;
  actorUserId: string;
  reason: string;
}

export interface UpdateApprovedFromAttendanceReviewInput
  extends AttendanceReviewLeaveFields {
  leaveId: string;
  companyId: string;
  actorUserId: string;
}

/** Balance of one leave type / leave year at a point in time. */
export interface AttendanceReviewBalanceSnapshot {
  leaveType: LeaveType;
  year: number;
  leaveYearStart: string;
  leaveYearEnd: string;
  entitled: number;
  broughtForward: number;
  used: number;
  pending: number;
  remaining: number;
}

export interface AttendanceReviewBalanceYearImpact {
  year: number;
  leaveYearStart: string;
  leaveYearEnd: string;
  requestedDays: number;
  remainingBefore: number;
  /** remainingBefore - requestedDays; negative means a shortfall. */
  remainingAfter: number;
}

/** Preview of the balance effect of recording leave for the given dates. */
export interface AttendanceReviewBalanceImpact {
  /** Balance bucket the days are charged to (e.g. SICK charged to ANNUAL). */
  balanceLeaveType: LeaveType;
  /** False for unpaid leave: no balance is consumed. */
  affectsBalance: boolean;
  days: number;
  years: AttendanceReviewBalanceYearImpact[];
}

export interface PreviewAttendanceReviewBalanceInput {
  employeeId: string;
  companyId: string;
  leaveType: LeaveType;
  dates: Date[];
  dayPortion: AttendanceReviewDayPortion;
}

export interface UpdateApprovedFromAttendanceReviewResult
  extends AttendanceReviewLeaveResult {
  /** The leave that was cancelled and replaced (edit creates a new leave id). */
  previousLeaveId: string;
  /** Leave-type balance for the first edited date, before the edit. */
  balanceBefore: AttendanceReviewBalanceSnapshot | null;
  /** Leave-type balance for the first edited date, after the edit. */
  balanceAfter: AttendanceReviewBalanceSnapshot | null;
}
