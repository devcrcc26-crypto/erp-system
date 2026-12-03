-- CreateEnum
CREATE TYPE "AttendanceCoverageState" AS ENUM ('FULLY_APPROVED', 'FIRST_TIER_APPROVED');

-- AlterTable
ALTER TABLE "attendance_daily_log" ADD COLUMN "coverage_state" "AttendanceCoverageState",
ADD COLUMN "coverage_request_id" TEXT;

-- AlterTable
ALTER TABLE "attendance_record" ADD COLUMN "first_tier_pending_days" INTEGER NOT NULL DEFAULT 0;
