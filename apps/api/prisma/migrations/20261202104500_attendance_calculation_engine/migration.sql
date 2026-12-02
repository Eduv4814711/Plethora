-- Plethora Attendance & Calculation Engine additive schema extensions

ALTER TYPE "AttendanceExceptionType" ADD VALUE IF NOT EXISTS 'REST_PERIOD_VIOLATION';

ALTER TABLE "Employee"
  ADD COLUMN IF NOT EXISTS "regulatoryProfile" TEXT,
  ADD COLUMN IF NOT EXISTS "annualEarnings" DECIMAL(12, 2),
  ADD COLUMN IF NOT EXISTS "workWeekDays" INTEGER;

ALTER TABLE "Attendance"
  ADD COLUMN IF NOT EXISTS "rawClockIn" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "rawClockOut" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deviceId" TEXT,
  ADD COLUMN IF NOT EXISTS "payableStart" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "payableEnd" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "logicalShiftDate" DATE,
  ADD COLUMN IF NOT EXISTS "overtimeApproved" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "overtimeApprovedById" TEXT,
  ADD COLUMN IF NOT EXISTS "overtimeApprovedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "ordinaryHours" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "sundayHours" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "publicHolidayHours" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "shortTimeHours" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "isNightShift" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "exceptionReason" TEXT;

ALTER TABLE "SiteTimesheetRow"
  ADD COLUMN IF NOT EXISTS "shortTimeHours" DECIMAL(8, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "overtimeApproved" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "PayrollExportBatch"
  ADD COLUMN IF NOT EXISTS "totalShortTimeHours" DECIMAL(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "totalNightShiftCount" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "PayrollExportLine"
  ADD COLUMN IF NOT EXISTS "shortTimeHours" DECIMAL(10, 2) NOT NULL DEFAULT 0;

-- Safe non-destructive backfills for existing records
UPDATE "Attendance"
SET "rawClockIn" = "clockIn"
WHERE "rawClockIn" IS NULL AND "clockIn" IS NOT NULL;

UPDATE "Attendance"
SET "rawClockOut" = "clockOut"
WHERE "rawClockOut" IS NULL AND "clockOut" IS NOT NULL;

UPDATE "Employee"
SET "regulatoryProfile" = CASE
  WHEN "employeeType" = 'general' THEN 'BCEA_STANDARD'
  ELSE 'NBCPSS_GUARD'
END
WHERE "regulatoryProfile" IS NULL;
