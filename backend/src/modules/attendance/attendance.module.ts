import { Module, forwardRef } from '@nestjs/common';
import { PrismaModule } from '../../shared/prisma/prisma.module';
import { ApprovalsModule } from '../approvals/approvals.module';
import { AuditModule } from '../audit/audit.module';
import { HrSharedModule } from '../hr-shared/hr-shared.module';
import { OnBehalfModule } from '../on-behalf/on-behalf.module';
import { SiteAssignmentModule } from '../site-assignment/site-assignment.module';
import { WorkScheduleModule } from '../work-schedule/work-schedule.module';
import { AttendanceMatchingService } from './application/services/attendance-matching.service';
import { AttendanceRecalcJobService } from './application/services/attendance-recalc-job.service';
import { AttendancePreviewCache } from './application/services/attendance-preview.cache';
import { AttendanceReviewRecordingService } from './application/services/attendance-review-recording.service';
import { AttendanceService } from './application/services/attendance.service';
import { AttendanceController } from './presentation/attendance.controller';

/**
 * Attendance import and reporting for Deli e+ monthly exports.
 */
@Module({
  imports: [
    PrismaModule,
    forwardRef(() => WorkScheduleModule),
    forwardRef(() => SiteAssignmentModule),
    ApprovalsModule,
    AuditModule,
    HrSharedModule,
    OnBehalfModule,
  ],
  controllers: [AttendanceController],
  providers: [
    AttendanceService,
    AttendanceMatchingService,
    AttendancePreviewCache,
    AttendanceReviewRecordingService,
    AttendanceRecalcJobService,
  ],
  exports: [AttendanceService, AttendanceReviewRecordingService, AttendanceRecalcJobService],
})
export class AttendanceModule {}
