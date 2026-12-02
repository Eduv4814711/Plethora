import { describe, expect, it } from "vitest";
import {
  applyGracePeriod,
  determineLogicalShiftDateSast,
  processSingleShiftAttendance,
} from "../attendance-calculation.engine.js";
import {
  DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
  buildEffectiveHolidaySet,
  resolveRegulatoryProfile,
} from "../../lib/sa-labour-rules.config.js";

function sast(isoLocal: string): Date {
  return new Date(`${isoLocal}+02:00`);
}

describe("Plethora 4-Stage Attendance Calculation Engine", () => {
  const defaultHolidays = buildEffectiveHolidaySet([2026], [], true);

  it("snaps early clock-in (05:48 -> 06:00) within 15m grace and late clock-in (06:04 -> 06:00) within 5m grace", () => {
    const schedIn = sast("2026-11-30T06:00:00");
    const schedOut = sast("2026-11-30T18:00:00");

    const earlySnapped = applyGracePeriod(sast("2026-11-30T05:48:00"), schedIn, true, {
      earlyGraceMinutes: 15,
      lateGraceMinutes: 5,
    });
    expect(earlySnapped.toISOString()).toBe(schedIn.toISOString());

    const lateSnapped = applyGracePeriod(sast("2026-11-30T06:04:00"), schedIn, true, {
      earlyGraceMinutes: 15,
      lateGraceMinutes: 5,
    });
    expect(lateSnapped.toISOString()).toBe(schedIn.toISOString());

    // Beyond late grace (06:10) does not snap and accrues 0.17h short time
    const res = processSingleShiftAttendance({
      shiftId: "shift-late",
      regulatoryProfile: "NBCPSS_GUARD",
      scheduledIn: schedIn,
      scheduledOut: schedOut,
      actualIn: sast("2026-11-30T06:10:00"),
      actualOut: schedOut,
      holidays: defaultHolidays,
      managerApprovedOt: false,
      settings: DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
    });
    expect(res.status).toBe("PENDING");
    expect(res.totalPayableHours).toBe(11.83);
    expect(res.ordinaryHours).toBe(11.83);
    expect(res.shortTimeHours).toBe(0.17);
  });

  it("enforces Manager OT Approval Gate: clamps unapproved extra minutes to scheduled bounds", () => {
    const schedIn = sast("2026-11-30T06:00:00");
    const schedOut = sast("2026-11-30T18:00:00");
    const actualIn = sast("2026-11-30T05:30:00");
    const actualOut = sast("2026-11-30T18:30:00");

    const unapproved = processSingleShiftAttendance({
      shiftId: "shift-ot-clamp",
      regulatoryProfile: "NBCPSS_GUARD",
      scheduledIn: schedIn,
      scheduledOut: schedOut,
      actualIn,
      actualOut,
      holidays: defaultHolidays,
      managerApprovedOt: false,
      settings: DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
    });
    expect(unapproved.payableStart?.toISOString()).toBe(schedIn.toISOString());
    expect(unapproved.payableEnd?.toISOString()).toBe(schedOut.toISOString());
    expect(unapproved.totalPayableHours).toBe(12);
    expect(unapproved.ordinaryHours).toBe(12);
    expect(unapproved.overtimeHours).toBe(0);

    const approved = processSingleShiftAttendance({
      shiftId: "shift-ot-ok",
      regulatoryProfile: "NBCPSS_GUARD",
      scheduledIn: schedIn,
      scheduledOut: schedOut,
      actualIn,
      actualOut,
      holidays: defaultHolidays,
      managerApprovedOt: true,
      settings: DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
    });
    expect(approved.payableStart?.toISOString()).toBe(actualIn.toISOString());
    expect(approved.payableEnd?.toISOString()).toBe(actualOut.toISOString());
    expect(approved.totalPayableHours).toBe(13);
    expect(approved.ordinaryHours).toBe(12);
    expect(approved.overtimeHours).toBe(1);
  });

  it("enforces BCEA Sec 16(3) Cross-Midnight Majority Rule (incl. 50/50 split on start day)", () => {
    // 1. Saturday 18:00 -> Sunday 06:00 (6h Sat, 6h Sun = tie -> Saturday -> 0h Sunday)
    expect(
      determineLogicalShiftDateSast(sast("2026-11-28T18:00:00"), sast("2026-11-29T06:00:00"))
    ).toBe("2026-11-28");

    const satNight = processSingleShiftAttendance({
      shiftId: "shift-sat-night",
      regulatoryProfile: "NBCPSS_GUARD",
      scheduledIn: sast("2026-11-28T18:00:00"),
      scheduledOut: sast("2026-11-29T06:00:00"),
      actualIn: sast("2026-11-28T18:00:00"),
      actualOut: sast("2026-11-29T06:00:00"),
      holidays: defaultHolidays,
      managerApprovedOt: false,
      settings: DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
    });
    expect(satNight.logicalShiftDate).toBe("2026-11-28");
    expect(satNight.sundayHours).toBe(0);
    expect(satNight.ordinaryHours).toBe(12);
    expect(satNight.isNightShift).toBe(true);
    expect(satNight.nightShiftAllowanceCount).toBe(1);

    // 2. Sunday 18:00 -> Monday 06:00 (tie -> Sunday -> full 12h Sunday)
    const sunNight = processSingleShiftAttendance({
      shiftId: "shift-sun-night",
      regulatoryProfile: "NBCPSS_GUARD",
      scheduledIn: sast("2026-11-29T18:00:00"),
      scheduledOut: sast("2026-11-30T06:00:00"),
      actualIn: sast("2026-11-29T18:00:00"),
      actualOut: sast("2026-11-30T06:00:00"),
      holidays: defaultHolidays,
      managerApprovedOt: false,
      settings: DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
    });
    expect(sunNight.logicalShiftDate).toBe("2026-11-29");
    expect(sunNight.sundayHours).toBe(12);
    expect(sunNight.ordinaryHours).toBe(0);
    expect(sunNight.isNightShift).toBe(true);

    // 3. Saturday 22:00 -> Sunday 06:00 (2h Sat, 6h Sun -> Sunday majority -> 8h Sunday)
    const sunMajority = processSingleShiftAttendance({
      shiftId: "shift-sun-majority",
      regulatoryProfile: "NBCPSS_GUARD",
      scheduledIn: sast("2026-11-28T22:00:00"),
      scheduledOut: sast("2026-11-29T06:00:00"),
      actualIn: sast("2026-11-28T22:00:00"),
      actualOut: sast("2026-11-29T06:00:00"),
      holidays: defaultHolidays,
      managerApprovedOt: false,
      settings: DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
    });
    expect(sunMajority.logicalShiftDate).toBe("2026-11-29");
    expect(sunMajority.sundayHours).toBe(8);
  });

  it("holds payable hours at 0.0 and raises EXCEPTION on missing clock-out", () => {
    const missingOut = processSingleShiftAttendance({
      shiftId: "shift-missing-out",
      regulatoryProfile: "NBCPSS_GUARD",
      scheduledIn: sast("2026-11-30T06:00:00"),
      scheduledOut: sast("2026-11-30T18:00:00"),
      actualIn: sast("2026-11-30T05:55:00"),
      actualOut: null,
      holidays: defaultHolidays,
      managerApprovedOt: false,
      settings: DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
    });

    expect(missingOut.status).toBe("EXCEPTION");
    expect(missingOut.exceptionReason).toBe("MISSING_OUT_PUNCH");
    expect(missingOut.totalPayableHours).toBe(0);
    expect(missingOut.ordinaryHours).toBe(0);
    expect(missingOut.shortTimeHours).toBe(12);
    expect(missingOut.isNightShift).toBe(false);
    expect(missingOut.nightShiftAllowanceCount).toBe(0);
  });

  it("tracks presence only with 0 overtime/Sunday/night premiums for BCEA_EXEMPT employees (>= R269,900.90/yr)", () => {
    const profile = resolveRegulatoryProfile({
      employeeType: "general",
      annualEarnings: 300000,
    });
    expect(profile).toBe("BCEA_EXEMPT");

    const exemptSundayWithOt = processSingleShiftAttendance({
      shiftId: "shift-exempt",
      regulatoryProfile: profile,
      scheduledIn: sast("2026-11-29T08:00:00"),
      scheduledOut: sast("2026-11-29T17:00:00"),
      actualIn: sast("2026-11-29T08:00:00"),
      actualOut: sast("2026-11-29T20:00:00"),
      holidays: defaultHolidays,
      managerApprovedOt: true,
      settings: DEFAULT_LABOUR_COMPLIANCE_SETTINGS,
    });
    expect(exemptSundayWithOt.totalPayableHours).toBe(12);
    expect(exemptSundayWithOt.ordinaryHours).toBe(12);
    expect(exemptSundayWithOt.overtimeHours).toBe(0);
    expect(exemptSundayWithOt.sundayHours).toBe(0);
    expect(exemptSundayWithOt.nightShiftAllowanceCount).toBe(0);
  });
});
