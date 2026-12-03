-- CreateEnum
CREATE TYPE "AttendanceRecalcJobStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "attendance_recalc_job" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "policy_key" TEXT,
    "status" "AttendanceRecalcJobStatus" NOT NULL DEFAULT 'PENDING',
    "total_months" INTEGER NOT NULL,
    "completed_months" INTEGER NOT NULL DEFAULT 0,
    "locked_months" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "attendance_recalc_job_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_attendance_recalc_job_company_status" ON "attendance_recalc_job"("company_id", "status");

-- CreateIndex
CREATE INDEX "idx_attendance_recalc_job_company_created" ON "attendance_recalc_job"("company_id", "created_at");
