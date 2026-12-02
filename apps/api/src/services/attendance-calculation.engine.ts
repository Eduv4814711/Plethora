import {
  getSastDayOfWeek,
  SA_NBCPSS_RULES,
  toSastDate,
  toSastDateKey,
  type EffectiveHolidayEntry,
  type LabourComplianceSettings,
  type RegulatoryProfile,
} from "../lib/sa-labour-rules.config.js";

const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;

export interface GracePeriodConfig {
  earlyGraceMinutes: number;
  lateGraceMinutes: number;
}

export interface ShiftAttendanceInput {
  shiftId: string;
  regulatoryProfile: RegulatoryProfile;
  scheduledIn: Date;
  scheduledOut: Date;
  actualIn: Date | null;
  actualOut: Date | null;
  holidays: Map<string, EffectiveHolidayEntry>;
  managerApprovedOt: boolean;
  settings: Pick<
    LabourComplianceSettings,
    "earlyGraceMinutes" | "lateGraceMinutes" | "requireOvertimeApproval"
  >;
}

export type AttendanceExceptionReason =
  | "MISSING_IN_PUNCH"
  | "MISSING_OUT_PUNCH"
  | "INVALID_DURATION";

export interface ShiftAttendanceResult {
  shiftId: string;
  status: "PENDING" | "EXCEPTION";
  exceptionReason: AttendanceExceptionReason | null;
  logicalShiftDate: string;
  payableStart: Date | null;
  payableEnd: Date | null;
  totalPayableHours: number;
  ordinaryHours: number;
  overtimeHours: number;
  sundayHours: number;
  publicHolidayHours: number;
  shortTimeHours: number;
  isNightShift: boolean;
  nightShiftAllowanceCount: number;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Computes exact minutes overlapping the SA statutory night window `[18:00, 06:00]` SAST.
 */
export function computeNightWindowMinutes(startUtc: Date, endUtc: Date): number {
  if (endUtc.getTime() <= startUtc.getTime()) return 0;

  const startSast = toSastDate(startUtc);
  const startDayFloorUtcMs = Date.UTC(
    startSast.getUTCFullYear(),
    startSast.getUTCMonth(),
    startSast.getUTCDate(),
  );
  const endSastMs = startSast.getTime() + (endUtc.getTime() - startUtc.getTime());
  const startSastMs = startSast.getTime();

  const daySpan = Math.ceil((endSastMs - startDayFloorUtcMs) / 86_400_000) + 1;
  let nightMs = 0;

  for (let offset = -1; offset <= daySpan; offset++) {
    const dayStart = startDayFloorUtcMs + offset * 86_400_000;
    const windowStart = dayStart + SA_NBCPSS_RULES.nightWindowStartHour * MS_PER_HOUR;
    const windowEnd = dayStart + (24 + SA_NBCPSS_RULES.nightWindowEndHour) * MS_PER_HOUR;
    const overlapStart = Math.max(startSastMs, windowStart);
    const overlapEnd = Math.min(endSastMs, windowEnd);
    if (overlapEnd > overlapStart) {
      nightMs += overlapEnd - overlapStart;
    }
  }

  return Math.round(nightMs / MS_PER_MIN);
}

/**
 * Total hours overlapping the 18:00–06:00 SAST statutory night window.
 */
export function calculateNightHoursSast(startUtc: Date, endUtc: Date): number {
  return computeNightWindowMinutes(startUtc, endUtc) / 60;
}

/**
 * Stage 2 roster snapping & grace period logic:
 * - Start punch: `[scheduled - earlyGrace, scheduled]` -> `scheduled`; `[scheduled, scheduled + lateGrace]` -> `scheduled`.
 * - End punch:   `[scheduled, scheduled + lateGrace]` -> `scheduled`; `[scheduled - earlyGrace, scheduled]` -> `scheduled`.
 */
export function applyGracePeriod(
  actual: Date,
  scheduled: Date,
  _isStart: boolean,
  grace: GracePeriodConfig,
): Date {
  const earlyMs = Math.max(0, grace.earlyGraceMinutes) * MS_PER_MIN;
  const lateMs = Math.max(0, grace.lateGraceMinutes) * MS_PER_MIN;
  const actualMs = actual.getTime();
  const scheduledMs = scheduled.getTime();

  if (actualMs >= scheduledMs - earlyMs && actualMs <= scheduledMs + lateMs) {
    return new Date(scheduledMs);
  }
  return new Date(actualMs);
}

/**
 * BCEA Section 16(3) cross-midnight majority rule in SAST (Africa/Johannesburg):
 * A shift belongs to the calendar day where the majority of hours fall.
 * On an exact 50/50 split (e.g., 18:00–06:00 = 6h before / 6h after midnight),
 * the shift belongs to the calendar day it commenced (`startUtc`).
 */
export function determineLogicalShiftDateSast(startUtc: Date, endUtc: Date): string {
  const startSast = toSastDate(startUtc);
  const startDayKey = toSastDateKey(startUtc);

  const nextMidnightSastAsUtcMs = Date.UTC(
    startSast.getUTCFullYear(),
    startSast.getUTCMonth(),
    startSast.getUTCDate() + 1,
  );
  // Convert SAST midnight back to real UTC ms by subtracting the same shift length
  const nextMidnightUtcMs =
    startUtc.getTime() + (nextMidnightSastAsUtcMs - startSast.getTime());

  if (endUtc.getTime() <= nextMidnightUtcMs) {
    return startDayKey;
  }

  const hoursBeforeMidnight = (nextMidnightUtcMs - startUtc.getTime()) / MS_PER_HOUR;
  const hoursAfterMidnight = (endUtc.getTime() - nextMidnightUtcMs) / MS_PER_HOUR;

  if (hoursAfterMidnight > hoursBeforeMidnight) {
    return toSastDateKey(endUtc);
  }
  return startDayKey;
}

function buildExceptionResult(
  shiftId: string,
  scheduledIn: Date,
  reason: AttendanceExceptionReason,
  scheduledHours: number,
): ShiftAttendanceResult {
  return {
    shiftId,
    status: "EXCEPTION",
    exceptionReason: reason,
    logicalShiftDate: toSastDateKey(scheduledIn),
    payableStart: null,
    payableEnd: null,
    totalPayableHours: 0,
    ordinaryHours: 0,
    overtimeHours: 0,
    sundayHours: 0,
    publicHolidayHours: 0,
    shortTimeHours: round2(Math.max(0, scheduledHours)),
    isNightShift: false,
    nightShiftAllowanceCount: 0,
  };
}

/**
 * Deterministic 4-stage attendance pipeline:
 * 1. Exception gate on missing in/out punches (holds payable hours at 0.0, tracks short time).
 * 2. Roster snapping & grace periods + Manager Overtime Approval Gate.
 * 3. Logical shift date (BCEA s16(3) majority-day rule) + night shift detection.
 * 4. Time-bucket allocation respecting `NBCPSS_GUARD`, `BCEA_STANDARD`, and `BCEA_EXEMPT`.
 */
export function processSingleShiftAttendance(
  input: ShiftAttendanceInput,
): ShiftAttendanceResult {
  const scheduledHours = Math.max(
    0,
    (input.scheduledOut.getTime() - input.scheduledIn.getTime()) / MS_PER_HOUR,
  );

  // Stage 1 / 3: Missing punch gate
  if (!input.actualIn) {
    return buildExceptionResult(input.shiftId, input.scheduledIn, "MISSING_IN_PUNCH", scheduledHours);
  }
  if (!input.actualOut) {
    return buildExceptionResult(input.shiftId, input.scheduledIn, "MISSING_OUT_PUNCH", scheduledHours);
  }

  // Stage 2: Grace snapping
  let payableIn = applyGracePeriod(input.actualIn, input.scheduledIn, true, input.settings);
  let payableOut = applyGracePeriod(input.actualOut, input.scheduledOut, false, input.settings);

  // Enforce Manager Overtime Approval Gate
  if (input.settings.requireOvertimeApproval && !input.managerApprovedOt) {
    if (payableIn.getTime() < input.scheduledIn.getTime()) {
      payableIn = new Date(input.scheduledIn.getTime());
    }
    if (payableOut.getTime() > input.scheduledOut.getTime()) {
      payableOut = new Date(input.scheduledOut.getTime());
    }
  }

  const totalHours = (payableOut.getTime() - payableIn.getTime()) / MS_PER_HOUR;
  if (totalHours <= 0) {
    return buildExceptionResult(input.shiftId, input.scheduledIn, "INVALID_DURATION", scheduledHours);
  }

  // Stage 4: Time-Bucket Allocation
  const logicalShiftDate = determineLogicalShiftDateSast(payableIn, payableOut);
  const isPublicHoliday = input.holidays.has(logicalShiftDate);
  const isSunday = !isPublicHoliday && getSastDayOfWeek(logicalShiftDate) === 0;

  const totalRounded = round2(totalHours);
  const shortTimeHours = round2(Math.max(0, scheduledHours - totalHours));

  // BCEA_EXEMPT (earnings >= threshold): track presence only; no payable OT/Sunday/PH/night premiums
  if (input.regulatoryProfile === "BCEA_EXEMPT") {
    return {
      shiftId: input.shiftId,
      status: "PENDING",
      exceptionReason: null,
      logicalShiftDate,
      payableStart: payableIn,
      payableEnd: payableOut,
      totalPayableHours: totalRounded,
      ordinaryHours: totalRounded,
      overtimeHours: 0,
      sundayHours: 0,
      publicHolidayHours: 0,
      shortTimeHours,
      isNightShift: false,
      nightShiftAllowanceCount: 0,
    };
  }

  const nightHours = calculateNightHoursSast(payableIn, payableOut);
  const isNightShift = nightHours >= totalHours * SA_NBCPSS_RULES.nightShiftQualifyingThresholdRatio;

  let ordinaryHours = 0;
  let overtimeHours = 0;
  let sundayHours = 0;
  let publicHolidayHours = 0;

  if (isPublicHoliday) {
    publicHolidayHours = totalRounded;
  } else if (isSunday) {
    sundayHours = totalRounded;
  } else {
    const standardHours = Math.min(totalHours, scheduledHours);
    const extraHours = Math.max(0, totalHours - scheduledHours);
    ordinaryHours = round2(standardHours);
    overtimeHours = round2(extraHours);
  }

  return {
    shiftId: input.shiftId,
    status: "PENDING",
    exceptionReason: null,
    logicalShiftDate,
    payableStart: payableIn,
    payableEnd: payableOut,
    totalPayableHours: totalRounded,
    ordinaryHours,
    overtimeHours,
    sundayHours,
    publicHolidayHours,
    shortTimeHours,
    isNightShift,
    nightShiftAllowanceCount: isNightShift ? 1 : 0,
  };
}
