import { beforeEach, describe, expect, it, vi } from "vitest";
import { codeMappingSchema } from "../payroll-export.schemas.js";

const mockPrisma = {
  company: { findUnique: vi.fn() },
  site: { findMany: vi.fn() },
  publicHoliday: { findMany: vi.fn() },
  siteTimesheet: { findMany: vi.fn() },
  siteTimesheetRow: { findMany: vi.fn() },
  attendance: { findMany: vi.fn() },
  shift: { findMany: vi.fn() },
  leaveRequest: { findMany: vi.fn() },
};

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

const { aggregateTimesheets } = await import("../../../services/timesheet.service.js");

describe("attendance -> payroll export bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.company.findUnique.mockResolvedValue({
      settings: { timezone: "Africa/Johannesburg", requireOvertimeApproval: true },
    });
    mockPrisma.site.findMany.mockResolvedValue([
      { id: "site-1", mealIntervalPaid: true, mealIntervalMinutes: 60 },
    ]);
    mockPrisma.publicHoliday.findMany.mockResolvedValue([]);
    mockPrisma.shift.findMany.mockResolvedValue([]);
    mockPrisma.leaveRequest.findMany.mockResolvedValue([]);
  });

  it("codeMappingSchema preserves shortTimeHours, nightShiftCount, and sundayDoubleHours", () => {
    const parsed = codeMappingSchema.parse({
      regularHours: "1001",
      overtimeHours: "1011",
      sundayHours: "1021",
      sundayDoubleHours: "1028",
      publicHolidayHours: "1031",
      nightShiftHours: "1041",
      nightShiftCount: "1048",
      shortTimeHours: "1055",
      annualLeaveHours: "2001",
      sickLeaveHours: "2011",
      familyLeaveHours: "2021",
      studyLeaveHours: "2031",
      unpaidLeaveHours: "2091",
    });

    expect(parsed).toMatchObject({
      sundayDoubleHours: "1028",
      nightShiftCount: "1048",
      shortTimeHours: "1055",
    });
  });

  it("uses sourceAttendance.payableStart/payableEnd so 05:50 early-grace day punch does not leak night hours", async () => {
    const periodStart = new Date("2026-06-01T00:00:00.000Z");
    const periodEnd = new Date("2026-06-25T00:00:00.000Z");
    const rawIn = new Date("2026-06-08T03:50:00.000Z"); // 05:50 SAST
    const snappedIn = new Date("2026-06-08T04:00:00.000Z"); // 06:00 SAST
    const snappedOut = new Date("2026-06-08T16:00:00.000Z"); // 18:00 SAST

    mockPrisma.siteTimesheet.findMany.mockResolvedValue([
      { id: "ts-1", siteId: "site-1", periodStart, periodEnd },
    ]);
    mockPrisma.siteTimesheetRow.findMany.mockResolvedValue([
      {
        id: "row-1",
        siteTimesheetId: "ts-1",
        siteId: "site-1",
        workDate: new Date("2026-06-08T00:00:00.000Z"),
        plannedGuardId: "emp-1",
        actualGuardId: "emp-1",
        plannedShiftType: "day",
        actualShiftType: "day",
        clockIn: rawIn,
        clockOut: snappedOut,
        hoursWorked: 12,
        overtimeHours: 0,
        shortTimeHours: 0,
        attendanceStatus: "present",
        sourceShiftId: "shift-1",
        sourceAttendanceId: "att-1",
        actualGuard: {
          employeeType: "security_officer",
          bceaSectorOverride: null,
          regulatoryProfile: "NBCPSS_GUARD",
          annualEarnings: null,
          workWeekDays: 5,
          psiraRegistrationExpiry: null,
          firearmCompetency: false,
          firearmCompetencyExpiry: null,
        },
      },
    ]);
    mockPrisma.attendance.findMany.mockResolvedValue([
      {
        id: "att-1",
        clockIn: rawIn,
        clockOut: snappedOut,
        payableStart: snappedIn,
        payableEnd: snappedOut,
        status: "completed",
      },
    ]);

    const aggregates = await aggregateTimesheets("comp-1", periodStart, periodEnd);
    expect(aggregates).toHaveLength(1);
    expect(aggregates[0].basicHours).toBe(12);
    expect(aggregates[0].overtimeHours).toBe(0);
    expect(aggregates[0].nightShiftHours).toBe(0);
    expect(aggregates[0].nightShiftCount).toBe(0);
    expect(aggregates[0].shortTimeHours).toBe(0);
  });

  it("excludes EXCEPTION rows with zero hours and accumulates approved short-time + absent deductions", async () => {
    const periodStart = new Date("2026-06-01T00:00:00.000Z");
    const periodEnd = new Date("2026-06-25T00:00:00.000Z");

    mockPrisma.siteTimesheet.findMany.mockResolvedValue([
      { id: "ts-1", siteId: "site-1", periodStart, periodEnd },
    ]);
    mockPrisma.siteTimesheetRow.findMany.mockResolvedValue([
      {
        id: "row-short",
        siteTimesheetId: "ts-1",
        siteId: "site-1",
        workDate: new Date("2026-06-09T00:00:00.000Z"),
        plannedGuardId: "emp-2",
        actualGuardId: "emp-2",
        plannedShiftType: "day",
        actualShiftType: "day",
        clockIn: new Date("2026-06-09T04:00:00.000Z"),
        clockOut: new Date("2026-06-09T13:00:00.000Z"),
        hoursWorked: 9,
        overtimeHours: 0,
        shortTimeHours: 3,
        attendanceStatus: "left_early",
        sourceShiftId: "shift-short",
        sourceAttendanceId: "att-short",
        actualGuard: {
          employeeType: "security_officer",
          bceaSectorOverride: null,
          regulatoryProfile: "NBCPSS_GUARD",
          annualEarnings: null,
          workWeekDays: 5,
          psiraRegistrationExpiry: null,
          firearmCompetency: false,
          firearmCompetencyExpiry: null,
        },
      },
      {
        id: "row-exc",
        siteTimesheetId: "ts-1",
        siteId: "site-1",
        workDate: new Date("2026-06-10T00:00:00.000Z"),
        plannedGuardId: "emp-2",
        actualGuardId: "emp-2",
        plannedShiftType: "day",
        actualShiftType: "day",
        clockIn: new Date("2026-06-10T04:00:00.000Z"),
        clockOut: null,
        hoursWorked: 0,
        overtimeHours: 0,
        shortTimeHours: 0,
        attendanceStatus: "present",
        sourceShiftId: "shift-exc",
        sourceAttendanceId: "att-exc",
        actualGuard: {
          employeeType: "security_officer",
          bceaSectorOverride: null,
          regulatoryProfile: "NBCPSS_GUARD",
          annualEarnings: null,
          workWeekDays: 5,
          psiraRegistrationExpiry: null,
          firearmCompetency: false,
          firearmCompetencyExpiry: null,
        },
      },
      {
        id: "row-absent",
        siteTimesheetId: "ts-1",
        siteId: "site-1",
        workDate: new Date("2026-06-11T00:00:00.000Z"),
        plannedGuardId: "emp-2",
        actualGuardId: "emp-2",
        plannedShiftType: "day",
        actualShiftType: "day",
        clockIn: null,
        clockOut: null,
        hoursWorked: 0,
        overtimeHours: 0,
        shortTimeHours: 12,
        attendanceStatus: "absent",
        sourceShiftId: null,
        sourceAttendanceId: null,
        actualGuard: {
          employeeType: "security_officer",
          bceaSectorOverride: null,
          regulatoryProfile: "NBCPSS_GUARD",
          annualEarnings: null,
          workWeekDays: 5,
          psiraRegistrationExpiry: null,
          firearmCompetency: false,
          firearmCompetencyExpiry: null,
        },
      },
    ]);
    mockPrisma.attendance.findMany.mockResolvedValue([
      {
        id: "att-short",
        clockIn: new Date("2026-06-09T04:00:00.000Z"),
        clockOut: new Date("2026-06-09T13:00:00.000Z"),
        payableStart: new Date("2026-06-09T04:00:00.000Z"),
        payableEnd: new Date("2026-06-09T13:00:00.000Z"),
        status: "completed",
      },
      {
        id: "att-exc",
        clockIn: new Date("2026-06-10T04:00:00.000Z"),
        clockOut: null,
        payableStart: null,
        payableEnd: null,
        status: "EXCEPTION",
      },
    ]);

    const aggregates = await aggregateTimesheets("comp-1", periodStart, periodEnd);
    expect(aggregates).toHaveLength(1);
    expect(aggregates[0].basicHours).toBe(9);
    expect(aggregates[0].shortTimeHours).toBe(15); // 3h early departure + 12h unexcused absence
    expect(aggregates[0].workedShiftsCount).toBe(1);
  });
});
