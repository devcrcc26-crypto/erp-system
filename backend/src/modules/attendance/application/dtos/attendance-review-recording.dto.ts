import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { FieldMovementReason, LeaveType } from '@prisma/client';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

/** Kinds of record HR can create from the monthly attendance review. */
export const ATTENDANCE_REVIEW_RECORD_TYPES = [
  'LEAVE',
  'FIELD_MOVEMENT',
  'WORK_FROM_HOME',
  'SITE_ASSIGNMENT',
] as const;

export type AttendanceReviewRecordType =
  (typeof ATTENDANCE_REVIEW_RECORD_TYPES)[number];

export const ATTENDANCE_REVIEW_DAY_PORTIONS = [
  'FULL',
  'MORNING',
  'AFTERNOON',
] as const;

export type AttendanceReviewRecordDayPortion =
  (typeof ATTENDANCE_REVIEW_DAY_PORTIONS)[number];

/** Maximum employees HR can record for in one request. */
export const ATTENDANCE_REVIEW_MAX_EMPLOYEES = 500;

/** Maximum dates in one request (a month never has more than 31). */
export const ATTENDANCE_REVIEW_MAX_DATES = 31;

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^\d{2}:\d{2}$/;
const RECORD_TYPE_MESSAGE = `type must be one of: ${ATTENDANCE_REVIEW_RECORD_TYPES.join(', ')}`;

/**
 * Body for recording leave / field movement / work from home / site
 * assignment on behalf of employees from an attendance review.
 */
export class CreateAttendanceReviewRecordsDto {
  @ApiProperty({ enum: ATTENDANCE_REVIEW_RECORD_TYPES })
  @IsIn([...ATTENDANCE_REVIEW_RECORD_TYPES], { message: RECORD_TYPE_MESSAGE })
  type!: AttendanceReviewRecordType;

  @ApiProperty({ type: [String], description: 'Employee (user) ids' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(ATTENDANCE_REVIEW_MAX_EMPLOYEES)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  employeeIds!: string[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'YYYY-MM-DD list (drawer). Use this OR dateFrom/dateTo. Non-working days are rejected.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(ATTENDANCE_REVIEW_MAX_DATES)
  @ArrayUnique()
  @Matches(DATE_ONLY_PATTERN, {
    each: true,
    message: 'Each date must be in YYYY-MM-DD format',
  })
  dates?: string[];

  @ApiPropertyOptional({
    description:
      'Bulk range start (YYYY-MM-DD). Non-working days in the range are skipped.',
  })
  @IsOptional()
  @IsString()
  @Matches(DATE_ONLY_PATTERN, { message: 'dateFrom must be YYYY-MM-DD' })
  dateFrom?: string;

  @ApiPropertyOptional({ description: 'Bulk range end (YYYY-MM-DD)' })
  @IsOptional()
  @IsString()
  @Matches(DATE_ONLY_PATTERN, { message: 'dateTo must be YYYY-MM-DD' })
  dateTo?: string;

  @ApiProperty({ minLength: 5, maxLength: 1000 })
  @IsString()
  @MinLength(5)
  @MaxLength(1000)
  reason!: string;

  // ── LEAVE ────────────────────────────────────────────────────────────────
  @ApiPropertyOptional({ enum: LeaveType, description: 'Required for LEAVE' })
  @ValidateIf((o: CreateAttendanceReviewRecordsDto) => o.type === 'LEAVE')
  @IsEnum(LeaveType)
  leaveType?: LeaveType;

  @ApiPropertyOptional({
    enum: ATTENDANCE_REVIEW_DAY_PORTIONS,
    default: 'FULL',
    description: 'LEAVE only',
  })
  @IsOptional()
  @IsIn([...ATTENDANCE_REVIEW_DAY_PORTIONS])
  dayPortion?: AttendanceReviewRecordDayPortion;

  // ── FIELD_MOVEMENT ───────────────────────────────────────────────────────
  @ApiPropertyOptional({
    enum: FieldMovementReason,
    description: 'Required for FIELD_MOVEMENT',
  })
  @ValidateIf(
    (o: CreateAttendanceReviewRecordsDto) => o.type === 'FIELD_MOVEMENT',
  )
  @IsEnum(FieldMovementReason)
  fieldMovementReason?: FieldMovementReason;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  destination?: string;

  @ApiPropertyOptional({ example: '09:00' })
  @IsOptional()
  @IsString()
  @Matches(TIME_PATTERN, { message: 'Time must be in HH:mm format' })
  departureTime?: string;

  @ApiPropertyOptional({ example: '15:00' })
  @IsOptional()
  @IsString()
  @Matches(TIME_PATTERN, { message: 'Time must be in HH:mm format' })
  returnTime?: string;

  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  // ── SITE_ASSIGNMENT ──────────────────────────────────────────────────────
  @ApiPropertyOptional({ description: 'Required for SITE_ASSIGNMENT' })
  @ValidateIf(
    (o: CreateAttendanceReviewRecordsDto) => o.type === 'SITE_ASSIGNMENT',
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  siteName?: string;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  projectName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  projectId?: string;
}

/** Dry-run of a create: same body, nothing is written. */
export class PreviewAttendanceReviewRecordsDto extends CreateAttendanceReviewRecordsDto {}

/** Removes (cancels) one record created from an attendance review. */
export class RemoveAttendanceReviewRecordDto {
  @ApiProperty({ enum: ATTENDANCE_REVIEW_RECORD_TYPES })
  @IsIn([...ATTENDANCE_REVIEW_RECORD_TYPES], { message: RECORD_TYPE_MESSAGE })
  type!: AttendanceReviewRecordType;

  @ApiProperty({ description: 'Record id (leave, log, WFH day or assignment)' })
  @IsUUID()
  id!: string;

  @ApiPropertyOptional({
    description:
      'Required for WORK_FROM_HOME: the employee to take off the shared day',
  })
  @ValidateIf(
    (o: RemoveAttendanceReviewRecordDto) => o.type === 'WORK_FROM_HOME',
  )
  @IsUUID()
  employeeId?: string;

  @ApiProperty({ minLength: 5, maxLength: 1000 })
  @IsString()
  @MinLength(5)
  @MaxLength(1000)
  reason!: string;
}

/**
 * Replaces the details of one record. The record keeps its employee; the
 * employee list of the create body does not apply.
 */
export class UpdateAttendanceReviewRecordDto extends OmitType(
  CreateAttendanceReviewRecordsDto,
  ['employeeIds'] as const,
) {
  @ApiProperty({ description: 'Record id (leave, log, WFH day or assignment)' })
  @IsUUID()
  id!: string;

  @ApiPropertyOptional({
    description:
      'Required for WORK_FROM_HOME: the employee whose day is being changed',
  })
  @ValidateIf(
    (o: UpdateAttendanceReviewRecordDto) => o.type === 'WORK_FROM_HOME',
  )
  @IsUUID()
  employeeId?: string;
}

/** Why one employee/date cannot be recorded. */
export interface AttendanceReviewFailure {
  employeeNumber: string;
  /** YYYY-MM-DD */
  date: string;
  message: string;
}

/** One record created (or replaced) by the review. */
export interface AttendanceReviewCreatedRecord {
  type: AttendanceReviewRecordType;
  recordId: string;
  requestNumber: string | null;
  employeeId: string;
  employeeNumber: string;
  /** YYYY-MM-DD, sorted */
  dates: string[];
}

export interface AttendanceReviewRecordResult {
  success: boolean;
  created: AttendanceReviewCreatedRecord[];
  failures: AttendanceReviewFailure[];
  payrollWarning: boolean;
  warnings: string[];
}

export interface AttendanceReviewBalancePreview {
  employeeId: string;
  employeeNumber: string;
  balanceLeaveType: LeaveType;
  affectsBalance: boolean;
  days: number;
  years: Array<{
    year: number;
    leaveYearStart: string;
    leaveYearEnd: string;
    requestedDays: number;
    remainingBefore: number;
    remainingAfter: number;
  }>;
}

export interface AttendanceReviewPreviewResult {
  success: boolean;
  failures: AttendanceReviewFailure[];
  balanceImpacts: AttendanceReviewBalancePreview[];
  warnings: string[];
}

export interface AttendanceReviewUpdateResult {
  type: AttendanceReviewRecordType;
  record: AttendanceReviewCreatedRecord;
  payrollWarning: boolean;
  warnings: string[];
}

export interface AttendanceReviewRemoveResult {
  type: AttendanceReviewRecordType;
  recordId: string;
  payrollWarning: boolean;
  warnings: string[];
}

/** Stored details of a review record, used to pre-fill the edit form. */
export interface AttendanceReviewCoverageDetails {
  reason: string | null;
  leaveType?: LeaveType;
  dayPortion?: AttendanceReviewRecordDayPortion;
  fieldMovementReason?: FieldMovementReason;
  destination?: string | null;
  departureTime?: string | null;
  returnTime?: string | null;
  notes?: string | null;
  siteName?: string;
  projectName?: string | null;
  projectId?: string | null;
}

/**
 * One day of the daily-logs drawer covered by an approved leave / site / WFH /
 * field-movement record (attendance-review sourced or normal workflow).
 */
export interface AttendanceReviewCoverageItem {
  dailyLogId: string;
  /** YYYY-MM-DD */
  date: string;
  type: AttendanceReviewRecordType;
  recordId: string;
  employeeId: string;
  requestNumber: string | null;
  /** Short human summary, e.g. "ANNUAL leave" or "Site: Bole Tower". */
  label: string;
  /** YYYY-MM-DD, first day of the whole record (may be outside the month). */
  recordFrom: string;
  /** YYYY-MM-DD, last day of the whole record (may be outside the month). */
  recordTo: string;
  /** Exact days of the record (field movement / work from home edits). */
  recordDates: string[];
  details: AttendanceReviewCoverageDetails;
  /**
   * True when the record was created from attendance review and may be edited
   * / removed from the drawer. Normal leave / site / WFH rows are view-only.
   */
  editable: boolean;
}
