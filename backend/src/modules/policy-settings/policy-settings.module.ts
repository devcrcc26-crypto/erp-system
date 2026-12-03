import { Module, forwardRef } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module';
import { AuditModule } from '../audit/audit.module';
import { PolicySettingsService } from './application/policy-settings.service';
import { PolicySettingsController } from './presentation/policy-settings.controller';

@Module({
  imports: [AuditModule, forwardRef(() => AttendanceModule)],
  controllers: [PolicySettingsController],
  providers: [PolicySettingsService],
  exports: [PolicySettingsService],
})
export class PolicySettingsModule {}
