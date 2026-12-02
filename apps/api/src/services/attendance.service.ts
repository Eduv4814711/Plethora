import type { Site } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { config } from "../lib/config.js";
import { siteHasGeofence, toGeoNumber, haversineMeters } from "../lib/geo.js";
import { dateKeyInTimeZone, getCompanyTimezone } from "../lib/timezone.js";
import { normalizeLeaveDate } from "./leave-availability.service.js";
import {
  buildEffectiveHolidaySet,
  parseLabourComplianceSettings,
  resolveRegulatoryProfile,
} from "../lib/sa-labour-rules.config.js";
import {
  processSingleShiftAttendance,
  type ShiftAttendanceResult,
} from "./attendance-calculation.engine.js";

export class AttendanceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttendanceValidationError";
  }
}

const CLOCK_IN_WINDOW_MS = config.attendance.clockInWindowMinutes * 60 * 1000;

export async function findApprovedLeaveConflict(companyId: string, employeeId: string, leaveDate: Date) {
  const request = await prisma.leaveRequest.findFirst({
    where: {
      companyId,
      employeeId,
      status: "APPROVED",
      startDate: { lte: leaveDate },
      endDate: { gte: leaveDate },
    },
    select: { id: true },
  });
  return request ? { requestId: request.id } : null;
}

export async function validateClockIn(
  shiftId: string,
  companyId: string
): Promise<{ shift: { id: string; startTime: Date; endTime: Date } }> {
  const shift = await prisma.shift.findFirst({
    where: { id: shiftId, companyId },
  });

  if (!shift) {
    throw new AttendanceValidationError("Shift not found");
  }

  const timeZone = await getCompanyTimezone(companyId);
  const shiftDate = normalizeLeaveDate(dateKeyInTimeZone(shift.startTime, timeZone));
  if (await findApprovedLeaveConflict(companyId, shift.employeeId, shiftDate)) {
    throw new AttendanceValidationError(
      "Employee is on approved leave. Cancel or adjust the leave before recording attendance."
    );
  }

  if (shift.status !== "assigned" && shift.status !== "active" && shift.status !== "created") {
    throw new AttendanceValidationError(
      `Shift must be created, assigned, or active to clock in. Current status: ${shift.status}`
    );
  }

  const existing = await prisma.attendance.findFirst({
    where: { shiftId, clockIn: { not: null } },
  });

  if (existing) {
    throw new AttendanceValidationError("Attendance has already been recorded for this shift");
  }

  const now = new Date();
  const windowStart = new Date(shift.startTime.getTime() - CLOCK_IN_WINDOW_MS);

  if (now < windowStart) {
    throw new AttendanceValidationError(
      `Clock-in allowed from ${windowStart.toISOString()} (${config.attendance.clockInWindowMinutes} min before shift)`
    );
  }

  if (now > shift.endTime) {
    throw new AttendanceValidationError(
      "Clock-in window ended. Cannot clock in after shift end time."
    );
  }

  return { shift };
}

/**
 * Compute standard and overtime hours from clock times.
 * Standard hours = time from max(clockIn, shiftStart) to min(clockOut, shiftEnd).
 * Overtime = time worked after scheduled shift end.
 */
export function calculateHours(
  clockIn: Date,
  clockOut: Date,
  shiftStartTime: Date,
  shiftEndTime: Date
): { hoursWorked: number; overtimeHours: number } {
  const msPerHour = 1000 * 60 * 60;
  const payableStartMs = Math.max(clockIn.getTime(), shiftStartTime.getTime());
  const standardEndMs = Math.min(clockOut.getTime(), shiftEndTime.getTime());
  const standardHours = Math.max(0, (standardEndMs - payableStartMs) / msPerHour);

  let overtimeHours = 0;
  if (clockOut.getTime() > shiftEndTime.getTime()) {
    overtimeHours = Math.max(0, (clockOut.getTime() - Math.max(clockIn.getTime(), shiftEndTime.getTime())) / msPerHour);
  }

  return {
    hoursWorked: Math.round(standardHours * 100) / 100,
    overtimeHours: Math.round(overtimeHours * 100) / 100,
  };
}

/**
 * Compute hours for a manual attendance entry, which has no rostered shift to compare against.
 * Any time worked beyond config.attendance.standardShiftHours is treated as overtime.
 */
export function calculateManualEntryHours(
  clockIn: Date,
  clockOut: Date
): { hoursWorked: number; overtimeHours: number } {
  const msPerHour = 1000 * 60 * 60;
  const totalHours = (clockOut.getTime() - clockIn.getTime()) / msPerHour;
  const standardHours = Math.min(totalHours, config.attendance.standardShiftHours);
  const overtimeHours = Math.max(0, totalHours - standardHours);

  return {
    hoursWorked: Math.round(standardHours * 100) / 100,
    overtimeHours: Math.round(overtimeHours * 100) / 100,
  };
}

/** Throws if the point is outside the site geofence. No-op if geofence is not configured on the site. */
export function assertWithinSiteGeofence(site: Site, lat: number, lng: number): void {
  if (!siteHasGeofence(site)) return;

  const centerLat = toGeoNumber(site.latitude);
  const centerLng = toGeoNumber(site.longitude);
  const radius = site.geofenceRadiusMeters;
  if (centerLat == null || centerLng == null || radius == null || radius <= 0) return;

  const d = haversineMeters(centerLat, centerLng, lat, lng);
  if (d > radius) {
    throw new AttendanceValidationError(
      `You must be within ${radius}m of the site to clock in or out. (${Math.round(d)}m away)`
    );
  }
}

export interface EvaluateShiftAttendanceParams {
  companyId: string;
  shiftId: string;
  scheduledIn: Date;
  scheduledOut: Date;
  actualIn: Date | null;
  actualOut: Date | null;
  managerApprovedOt?: boolean;
  employee?: {
    employeeType?: string | null;
    bceaSectorOverride?: string | null;
    regulatoryProfile?: string | null;
    annualEarnings?: unknown;
  } | null;
}

/**
 * Loads company grace/OT settings, effective SA public holidays, and employee
 * regulatory profile, then runs the deterministic 4-stage attendance engine.
 */
export async function evaluateShiftAttendanceWithCompanyRules(
  params: EvaluateShiftAttendanceParams
): Promise<ShiftAttendanceResult> {
  const minYear = Math.min(params.scheduledIn.getUTCFullYear(), (params.actualIn ?? params.scheduledIn).getUTCFullYear());
  const maxYear = Math.max(params.scheduledOut.getUTCFullYear(), (params.actualOut ?? params.scheduledOut).getUTCFullYear()) + 1;
  const years: number[] = [];
  for (let y = minYear - 1; y <= maxYear; y++) years.push(y);

  const [companyRow, holidays] = await Promise.all([
    typeof prisma.company?.findUnique === "function"
      ? prisma.company.findUnique({
          where: { id: params.companyId },
          select: { settings: true },
        })
      : Promise.resolve(null),
    typeof prisma.publicHoliday?.findMany === "function"
      ? prisma.publicHoliday.findMany({
          where: { companyId: params.companyId },
          select: { date: true, name: true },
        })
      : Promise.resolve([]),
  ]);

  const settings = parseLabourComplianceSettings(companyRow?.settings);
  const effectiveHolidays = buildEffectiveHolidaySet(
    years,
    holidays.map((h) => ({ date: h.date, name: h.name ?? undefined })),
    true
  );
  const regulatoryProfile = resolveRegulatoryProfile(params.employee ?? {}, companyRow?.settings);

  return processSingleShiftAttendance({
    shiftId: params.shiftId,
    regulatoryProfile,
    scheduledIn: params.scheduledIn,
    scheduledOut: params.scheduledOut,
    actualIn: params.actualIn,
    actualOut: params.actualOut,
    holidays: effectiveHolidays,
    managerApprovedOt: Boolean(params.managerApprovedOt),
    settings,
  });
}

export function attendanceFieldsFromEngineResult(result: ShiftAttendanceResult) {
  const nonOvertimePayable = Math.max(
    0,
    Math.round((result.totalPayableHours - result.overtimeHours + Number.EPSILON) * 100) / 100
  );
  return {
    payableStart: result.payableStart,
    payableEnd: result.payableEnd,
    logicalShiftDate: new Date(`${result.logicalShiftDate}T00:00:00.000Z`),
    hoursWorked: nonOvertimePayable,
    ordinaryHours: result.ordinaryHours,
    overtimeHours: result.overtimeHours,
    sundayHours: result.sundayHours,
    publicHolidayHours: result.publicHolidayHours,
    shortTimeHours: result.shortTimeHours,
    isNightShift: result.isNightShift,
    status: result.status === "EXCEPTION" ? "EXCEPTION" : "completed",
    exceptionReason: result.exceptionReason,
  };
}
