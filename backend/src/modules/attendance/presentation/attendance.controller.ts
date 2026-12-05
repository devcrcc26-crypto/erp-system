import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { CurrentCompany } from '../../../shared/decorators/current-company.decorator';
import { CurrentUser } from '../../../shared/decorators/current-user.decorator';
import { DelegatePermissionCheck } from '../../../shared/permissions/delegate-permission-check.decorator';
import { PermissionsGuard } from '../../../shared/permissions/permissions.guard';
import { RequireAnyPermission } from '../../../shared/permissions/require-any-permission.decorator';
import { AuthenticatedUser } from '../../../shared/types/jwt-payload.type';
import {
  ConfirmAttendanceImportDto,
  CorrectDailyLogDto,
  CreateFieldMovementLogDto,
  SubmitFieldMovementLogDto,
  GetFlaggedDaysDto,
  ListAttendanceDto,
  ListAttendanceMonthlyApprovalsDto,
  ListFieldMovementLogsDto,
  ListScanReviewsDto,
  ResolveAttendanceMissingDto,
  ReviewScanFlagDto,
  UnlockAttendanceMonthDto,
  UpdateAttendanceIdentityDto,
  UnignoreAttendancePreviewRowDto,
  UpsertFieldMovementDraftEntriesDto,
  RemoveFieldMovementDraftDayDto,
} from '../application/dtos/attendance.dto';
import {
  ATTENDANCE_REVIEW_RECORD_TYPES,
  type AttendanceReviewPreviewResult,
  type AttendanceReviewRecordResult,
  type AttendanceReviewRecordType,
  type AttendanceReviewRemoveResult,
  type AttendanceReviewUpdateResult,
  CreateAttendanceReviewRecordsDto,
  PreviewAttendanceReviewRecordsDto,
  RemoveAttendanceReviewRecordDto,
  UpdateAttendanceReviewRecordDto,
} from '../application/dtos/attendance-review-recording.dto';
import { AttendanceReviewRecordingService } from '../application/services/attendance-review-recording.service';
import {
  AttendanceRecalcJobService,
  type AttendanceRecalcJobView,
} from '../application/services/attendance-recalc-job.service';
import {
  AttendanceEmployeeSearchResult,
  AwaitingEnrolmentEmployee,
  AttendanceImportSummary,
  AttendancePreviewResult,
  AttendanceService,
} from '../application/services/attendance.service';

/**
 * Coerces multipart form fields into CreateAttendanceReviewRecordsDto shape.
 * Prefer a single `payload` JSON string; otherwise parses array fields sent as JSON strings.
 */
function normalizeAttendanceReviewRecordBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof body.payload === 'string') {
    try {
      return JSON.parse(body.payload) as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Invalid payload JSON');
    }
  }
  const next: Record<string, unknown> = { ...body };
  delete next.files;
  delete next.payload;
  for (const key of ['employeeIds', 'dates'] as const) {
    if (typeof next[key] === 'string') {
      try {
        next[key] = JSON.parse(next[key]) as unknown;
      } catch {
        throw new BadRequestException(`Invalid ${key} JSON`);
      }
    }
  }
  return next;
}

async function parseCreateAttendanceReviewRecordsDto(
  body: Record<string, unknown>,
): Promise<CreateAttendanceReviewRecordsDto> {
  const dto = plainToInstance(
    CreateAttendanceReviewRecordsDto,
    normalizeAttendanceReviewRecordBody(body),
  );
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (errors.length > 0) {
    throw new BadRequestException({
      message: 'Validation failed',
      details: errors.map((error) => ({
        property: error.property,
        constraints: error.constraints,
        children: error.children,
      })),
    });
  }
  return dto;
}

@ApiTags('HR Attendance')
@ApiBearerAuth()
@UseGuards(PermissionsGuard)
@Controller('hr/attendance')
export class AttendanceController {
  constructor(
    private readonly attendanceService: AttendanceService,
    private readonly reviewRecordingService: AttendanceReviewRecordingService,
    private readonly recalcJobService: AttendanceRecalcJobService,
  ) {}

  // Static route first so "active" is never parsed as a job id.
  @Get('recalc-jobs/active')
  @RequireAnyPermission(
    { module: 'attendance', action: 'view' },
    { module: 'hr', action: 'view' },
  )
  @ApiOperation({ summary: 'Latest running background attendance recalculation for the company' })
  getActiveRecalcJob(
    @CurrentCompany() companyId: string,
  ): Promise<{ job: AttendanceRecalcJobView | null }> {
    return this.recalcJobService.getActiveJob(companyId);
  }

  @Get('recalc-jobs/:id')
  @RequireAnyPermission(
    { module: 'attendance', action: 'view' },
    { module: 'hr', action: 'view' },
  )
  @ApiOperation({ summary: 'Progress of a background attendance recalculation job' })
  @ApiParam({ name: 'id', description: 'Recalculation job id' })
  getRecalcJob(
    @CurrentCompany() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AttendanceRecalcJobView> {
    return this.recalcJobService.getJob(companyId, id);
  }

  @Post('import/preview')
  @RequireAnyPermission({ module: 'attendance', action: 'create' })
  @ApiOperation({ summary: 'Preview a Deli e+ attendance Excel import' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
      },
      required: ['file'],
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  async previewImport(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @UploadedFile() file: Express.Multer.File,
  ): Promise<AttendancePreviewResult> {
    if (!file) {
      throw new BadRequestException('No file uploaded');
    }
    if (!file.originalname.toLowerCase().endsWith('.xlsx')) {
      throw new BadRequestException('Only .xlsx files are accepted');
    }
    return this.attendanceService.previewImport(file, companyId, user.userId);
  }

  @Post('import/confirm')
  @RequireAnyPermission({ module: 'attendance', action: 'create' })
  @ApiOperation({ summary: 'Confirm and persist a cached attendance preview' })
  async confirmImport(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Body() dto: ConfirmAttendanceImportDto,
  ): Promise<AttendanceImportSummary> {
    return this.attendanceService.confirmImport(dto, companyId, user.userId);
  }

  @Post('import/preview/unignore')
  @RequireAnyPermission({ module: 'attendance', action: 'create' })
  @ApiOperation({
    summary:
      'Remove a previously ignored identity from the import preview so it can be assigned',
  })
  unignorePreviewRow(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Body() dto: UnignoreAttendancePreviewRowDto,
  ): Promise<unknown> {
    return this.attendanceService.unignorePreviewRow(
      dto,
      companyId,
      user.userId,
    );
  }

  @Get('import/history')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'List attendance import batches for the company' })
  importHistory(@CurrentCompany() companyId: string): Promise<unknown> {
    return this.attendanceService.getImportHistory(companyId);
  }

  @Get('employees/search')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary: 'Search active employees for manual attendance assignment',
  })
  searchEmployees(
    @CurrentCompany() companyId: string,
    @Query('q') query = '',
  ): Promise<AttendanceEmployeeSearchResult[]> {
    return this.attendanceService.searchEmployees(query, companyId);
  }

  @Get('awaiting-enrolment')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary:
      'Employees marked "Needs enrolment" with no scan in any later import',
  })
  listAwaitingEnrolment(
    @CurrentCompany() companyId: string,
  ): Promise<AwaitingEnrolmentEmployee[]> {
    return this.attendanceService.listAwaitingEnrolment(companyId);
  }

  @Get('identities')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'List attendance device identities' })
  listIdentities(
    @CurrentCompany() companyId: string,
    @Query('status') status?: 'MAPPED' | 'IGNORED',
  ): Promise<unknown> {
    return this.attendanceService.listIdentities(companyId, status);
  }

  @Patch('identities/:id')
  @RequireAnyPermission({ module: 'attendance', action: 'edit' })
  @ApiOperation({ summary: 'Update an attendance identity mapping' })
  updateIdentity(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
    @Body() dto: UpdateAttendanceIdentityDto,
  ): Promise<unknown> {
    return this.attendanceService.updateIdentity(
      id,
      dto,
      companyId,
      user.userId,
    );
  }

  @Get('imports/:batchId/details')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary: 'Unmatched and missing rows for an import batch',
  })
  getImportBatchDetails(
    @CurrentCompany() companyId: string,
    @Param('batchId') batchId: string,
  ): Promise<unknown> {
    return this.attendanceService.getImportBatchDetails(batchId, companyId);
  }

  @Post('imports/:batchId/missing/:missingId/resolve')
  @RequireAnyPermission({ module: 'attendance', action: 'create' })
  @ApiOperation({
    summary: 'Resolve an employee missing from the attendance file',
  })
  resolveImportMissing(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('batchId') batchId: string,
    @Param('missingId') missingId: string,
    @Body() dto: ResolveAttendanceMissingDto,
  ): Promise<unknown> {
    return this.attendanceService.resolveImportMissing(
      batchId,
      missingId,
      dto,
      companyId,
      user.userId,
    );
  }

  @Get('monthly-approvals')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'List monthly attendance approvals' })
  listMonthlyApprovals(
    @CurrentCompany() companyId: string,
    @Query() query: ListAttendanceMonthlyApprovalsDto,
  ): Promise<unknown> {
    return this.attendanceService.listMonthlyApprovals(query, companyId);
  }

  @Get('monthly-approvals/:month/:year')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'Get monthly attendance approval for a period' })
  getMonthlyApproval(
    @CurrentCompany() companyId: string,
    @Param('month') month: string,
    @Param('year') year: string,
  ): Promise<unknown> {
    return this.attendanceService.getMonthlyApproval(
      parseInt(month, 10),
      parseInt(year, 10),
      companyId,
    );
  }

  @Post('monthly-approvals/:month/:year/recalculate')
  @RequireAnyPermission(
    { module: 'attendance', action: 'edit' },
    { module: 'attendance', action: 'approve' },
  )
  @ApiOperation({
    summary:
      'Recalculate attendance totals for one month (background job; first-tier coverage, leave, site, WFH)',
  })
  @ApiParam({ name: 'month', description: 'Calendar month 1-12' })
  @ApiParam({ name: 'year', description: 'Calendar year' })
  recalculateMonth(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('month', ParseIntPipe) month: number,
    @Param('year', ParseIntPipe) year: number,
  ): Promise<{ jobId: string }> {
    return this.recalcJobService.enqueueMonth({
      companyId,
      userId: user.userId,
      month,
      year,
    });
  }

  @Post('monthly-approvals/:id/review')
  @RequireAnyPermission({ module: 'attendance', action: 'approve' })
  @ApiOperation({ summary: 'Mark a monthly attendance as reviewed' })
  markAsReviewed(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
  ): Promise<unknown> {
    return this.attendanceService.markAsReviewed(id, companyId, user.userId);
  }

  @Post('monthly-approvals/:id/approve')
  @RequireAnyPermission({ module: 'attendance', action: 'approve' })
  @ApiOperation({ summary: 'Approve and lock a monthly attendance period' })
  approveMonth(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
  ): Promise<unknown> {
    return this.attendanceService.approveMonth(id, companyId, user.userId);
  }

  @Post('monthly-approvals/:id/unlock')
  @RequireAnyPermission({ module: 'attendance', action: 'approve' })
  @ApiOperation({ summary: 'Unlock an approved monthly attendance period' })
  unlockMonth(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
    @Body() dto: UnlockAttendanceMonthDto,
  ): Promise<unknown> {
    return this.attendanceService.unlockMonth(
      { ...dto, monthlyApprovalId: id },
      companyId,
      user.userId,
    );
  }

  @Post('daily-logs/correct')
  @RequireAnyPermission({ module: 'attendance', action: 'edit' })
  @ApiOperation({ summary: 'Correct clock times on a daily attendance log' })
  correctDailyLog(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Body() dto: CorrectDailyLogDto,
  ): Promise<unknown> {
    return this.attendanceService.correctDailyLog(dto, companyId, user.userId);
  }

  @Post('review/:month/:year/records/preview')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission({ module: 'attendance', action: 'edit' })
  @ApiOperation({
    summary:
      'Dry-run recording leave / field movement / work from home / site assignment from the attendance review (no writes)',
  })
  previewReviewRecords(
    @CurrentCompany() companyId: string,
    @Param('month', ParseIntPipe) month: number,
    @Param('year', ParseIntPipe) year: number,
    @Body() dto: PreviewAttendanceReviewRecordsDto,
  ): Promise<AttendanceReviewPreviewResult> {
    return this.reviewRecordingService.preview(month, year, dto, companyId);
  }

  @Post('review/:month/:year/records')
  @RequireAnyPermission({ module: 'attendance', action: 'edit' })
  @ApiOperation({
    summary:
      'Record leave / field movement / work from home / site assignment on behalf of employees (all-or-nothing)',
  })
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiBody({
    schema: {
      oneOf: [
        { $ref: '#/components/schemas/CreateAttendanceReviewRecordsDto' },
        {
          type: 'object',
          required: ['payload'],
          properties: {
            payload: {
              type: 'string',
              description: 'JSON string of CreateAttendanceReviewRecordsDto',
            },
            files: {
              type: 'array',
              items: { type: 'string', format: 'binary' },
            },
          },
        },
      ],
    },
  })
  @UseInterceptors(FilesInterceptor('files', 10, { storage: memoryStorage() }))
  async recordReviewRecords(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('month', ParseIntPipe) month: number,
    @Param('year', ParseIntPipe) year: number,
    @Body() body: Record<string, unknown>,
    @UploadedFiles() files?: Express.Multer.File[],
  ): Promise<AttendanceReviewRecordResult> {
    const dto = await parseCreateAttendanceReviewRecordsDto(body);
    return this.reviewRecordingService.record(
      month,
      year,
      dto,
      companyId,
      user.userId,
      files ?? [],
    );
  }

  @Patch('review/records/:type/:id')
  @RequireAnyPermission({ module: 'attendance', action: 'edit' })
  @ApiOperation({ summary: 'Edit a record created from the attendance review' })
  @ApiParam({ name: 'type', enum: ATTENDANCE_REVIEW_RECORD_TYPES })
  updateReviewRecord(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('type') type: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAttendanceReviewRecordDto,
  ): Promise<AttendanceReviewUpdateResult> {
    this.assertPathMatchesBody(type, id, dto);
    return this.reviewRecordingService.update(dto, companyId, user.userId);
  }

  @Delete('review/records/:type/:id')
  @RequireAnyPermission({ module: 'attendance', action: 'edit' })
  @ApiOperation({
    summary: 'Remove a record created from the attendance review',
  })
  @ApiParam({ name: 'type', enum: ATTENDANCE_REVIEW_RECORD_TYPES })
  removeReviewRecord(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('type') type: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RemoveAttendanceReviewRecordDto,
  ): Promise<AttendanceReviewRemoveResult> {
    this.assertPathMatchesBody(type, id, dto);
    return this.reviewRecordingService.remove(dto, companyId, user.userId);
  }

  /** The path is the resource address; the body must agree with it. */
  private assertPathMatchesBody(
    type: string,
    id: string,
    dto: { type: AttendanceReviewRecordType; id: string },
  ): void {
    if (
      !(ATTENDANCE_REVIEW_RECORD_TYPES as readonly string[]).includes(type)
    ) {
      throw new BadRequestException(
        `type must be one of: ${ATTENDANCE_REVIEW_RECORD_TYPES.join(', ')}`,
      );
    }
    if (dto.type !== type || dto.id !== id) {
      throw new BadRequestException(
        'Request body type and id must match the URL',
      );
    }
  }

  @Get('scan-reviews')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary:
      'SCAN_ONLY schedules: scans after the latest scan time for a month, with per-employee counts',
  })
  listScanReviews(
    @CurrentCompany() companyId: string,
    @Query() query: ListScanReviewsDto,
  ): Promise<unknown> {
    return this.attendanceService.listScanReviews(query, companyId);
  }

  @Patch('scan-reviews/:dailyLogId')
  @RequireAnyPermission({ module: 'attendance', action: 'edit' })
  @ApiOperation({
    summary: 'Excuse or mark late a SCAN_AFTER_DEADLINE flag (no pay effect)',
  })
  reviewScanFlag(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('dailyLogId', ParseUUIDPipe) dailyLogId: string,
    @Body() dto: ReviewScanFlagDto,
  ): Promise<unknown> {
    return this.attendanceService.reviewScanFlag(
      dailyLogId,
      dto,
      companyId,
      user.userId,
    );
  }

  @Get('flagged-days/me')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary: 'List unresolved flagged days for the signed-in employee',
  })
  getMyFlaggedDays(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Query() query: GetFlaggedDaysDto,
  ): Promise<unknown> {
    return this.attendanceService.getFlaggedDaysForEmployee(
      user.userId,
      query.month,
      query.year,
      companyId,
    );
  }

  @Get('flagged-days/employee/:employeeId')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary: 'Unresolved flagged days for an employee (HR only)',
  })
  getEmployeeFlaggedDays(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('employeeId', ParseUUIDPipe) employeeId: string,
    @Query() query: GetFlaggedDaysDto,
  ): Promise<unknown> {
    return this.attendanceService.getFlaggedDaysOnBehalf(
      user.userId,
      employeeId,
      query.month,
      query.year,
      companyId,
    );
  }

  @Post('field-movement-logs')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'Create a draft field movement / early departure log' })
  createFieldMovementLog(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Body() dto: CreateFieldMovementLogDto,
  ): Promise<unknown> {
    return this.attendanceService.createFieldMovementLog(
      dto,
      companyId,
      user.userId,
    );
  }

  @Post('field-movement-logs/draft-entries')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary:
      'Upsert draft field-movement entries for a month (progressive explain)',
  })
  upsertFieldMovementDraftEntries(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Body() dto: UpsertFieldMovementDraftEntriesDto,
  ): Promise<unknown> {
    return this.attendanceService.upsertFieldMovementDraftEntries(
      dto,
      companyId,
      user.userId,
    );
  }

  @Post('field-movement-logs/draft-entries/remove-day')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary: 'Remove one day from the month draft field-movement log',
  })
  removeFieldMovementDraftDay(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Body() dto: RemoveFieldMovementDraftDayDto,
  ): Promise<unknown> {
    return this.attendanceService.removeFieldMovementDraftDay(
      dto,
      companyId,
      user.userId,
    );
  }

  @Get('field-movement-logs')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'List field movement logs' })
  listFieldMovementLogs(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Query() query: ListFieldMovementLogsDto,
  ): Promise<unknown> {
    return this.attendanceService.listFieldMovementLogs(
      query,
      companyId,
      user.userId,
    );
  }

  @Get('field-movement-logs/:id')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'Get a field movement log by id' })
  getFieldMovementLog(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
  ): Promise<unknown> {
    return this.attendanceService.getFieldMovementLog(
      id,
      companyId,
      user.userId,
    );
  }

  @Post('field-movement-logs/:id/submit')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'Submit a field movement log for approval' })
  submitFieldMovementLog(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
    @Body() dto: SubmitFieldMovementLogDto,
  ): Promise<unknown> {
    return this.attendanceService.submitFieldMovementLog(
      id,
      companyId,
      user.userId,
      dto,
    );
  }

  @Patch('field-movement-logs/:id/cancel')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'Cancel a draft or submitted field movement log' })
  cancelFieldMovementLog(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
  ): Promise<unknown> {
    return this.attendanceService.cancelFieldMovementLog(
      id,
      companyId,
      user.userId,
    );
  }

  @Get()
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary:
      'List attendance records (company-wide for hr.view; own otherwise)',
  })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Query() query: ListAttendanceDto,
  ): Promise<unknown> {
    return this.attendanceService.listRecords(query, companyId, user.userId);
  }

  @Get('me')
  @DelegatePermissionCheck()
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'Get my attendance records for a year' })
  getMyAttendance(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Query('year') year?: string,
  ): Promise<unknown> {
    const parsedYear = year ? parseInt(year, 10) : new Date().getFullYear();
    return this.attendanceService.getMyAttendance(
      user.userId,
      companyId,
      parsedYear,
    );
  }

  /*
   * Employee profile, Attendance tab. Self, HR or the employee's supervisor
   * (same rule as the year endpoint). The responses carry no payroll figures:
   * no days attended, present / paid days, payable hours or deductions.
   */
  @Get('profile/:employeeId/year/:year')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary: 'Profile attendance: leave, absent and late days per month',
  })
  async getProfileAttendanceYear(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('employeeId', ParseUUIDPipe) employeeId: string,
    @Param('year', ParseIntPipe) year: number,
  ): Promise<unknown> {
    await this.attendanceService.assertCanViewEmployeeAttendance(
      user.userId,
      employeeId,
      companyId,
    );
    return this.attendanceService.getProfileAttendanceYear(
      employeeId,
      companyId,
      year,
    );
  }

  @Get('profile/:employeeId/month/:month/year/:year')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary: 'Profile attendance: resolved day statuses for one month',
  })
  async getProfileAttendanceMonth(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('employeeId', ParseUUIDPipe) employeeId: string,
    @Param('month', ParseIntPipe) month: number,
    @Param('year', ParseIntPipe) year: number,
  ): Promise<unknown> {
    await this.attendanceService.assertCanViewEmployeeAttendance(
      user.userId,
      employeeId,
      companyId,
    );
    return this.attendanceService.getProfileAttendanceMonth(
      employeeId,
      month,
      year,
      companyId,
    );
  }

  @Get(':employeeId/month/:month/year/:year/daily-logs')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({
    summary: 'Get employee daily logs for a month (HR review)',
  })
  async getEmployeeDailyLogs(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('employeeId') employeeId: string,
    @Param('month') month: string,
    @Param('year') year: string,
  ): Promise<unknown> {
    await this.attendanceService.assertCanViewEmployeeAttendance(
      user.userId,
      employeeId,
      companyId,
    );
    return this.attendanceService.getEmployeeDailyLogs(
      employeeId,
      parseInt(month, 10),
      parseInt(year, 10),
      companyId,
    );
  }

  @Get(':employeeId/year/:year')
  @RequireAnyPermission({ module: 'attendance', action: 'view' })
  @ApiOperation({ summary: 'Get an employee attendance year (HR)' })
  async getEmployeeAttendance(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentCompany() companyId: string,
    @Param('employeeId') employeeId: string,
    @Param('year') year: string,
  ): Promise<unknown> {
    // attendance.view is held by every employee (own attendance); opening
    // someone else's needs HR or a supervisor relationship.
    await this.attendanceService.assertCanViewEmployeeAttendance(
      user.userId,
      employeeId,
      companyId,
    );
    return this.attendanceService.getMyAttendance(
      employeeId,
      companyId,
      parseInt(year, 10),
    );
  }
}
