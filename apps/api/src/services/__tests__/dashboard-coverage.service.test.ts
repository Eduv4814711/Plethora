import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeContractedHoursForSites,
  computeDashboardSlaCoverage,
  parseShiftHours,
} from "../dashboard-coverage.service.js";
import { prisma } from "../../lib/prisma.js";

vi.mock("../../lib/prisma.js", () => ({
  prisma: {
    site: { findMany: vi.fn() },
    siteTimesheetRow: { findMany: vi.fn() },
    shift: { findMany: vi.fn() },
  },
}));

describe("dashboard-coverage.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("parses shift hours including overnight rollover", () => {
    expect(parseShiftHours("06:00", "18:00")).toBe(12);
    expect(parseShiftHours("18:00", "06:00")).toBe(12);
    expect(parseShiftHours("08:00", "16:30")).toBe(8.5);
  });

  it("computes Contracted Post Hours strictly from active posts and scheduled days", () => {
    const map = computeContractedHoursForSites(
      [
        {
          id: "site-1",
          name: "Alpha Depot",
          dayShiftEnabled: true,
          nightShiftEnabled: true,
          rosterDayShiftGuardsRequired: 2,
          rosterNightShiftGuardsRequired: 1,
          rosterDayShiftDays: [1, 2, 3, 4, 5], // Mon-Fri
          rosterNightShiftDays: [1], // Mon only
          rosterDayShiftStartTime: "06:00",
          rosterDayShiftEndTime: "18:00",
          rosterNightShiftStartTime: "18:00",
          rosterNightShiftEndTime: "06:00",
        },
      ],
      ["2026-11-30", "2026-12-01"] // Mon + Tue
    );
    // Mon: 2*12 day + 1*12 night = 36h; Tue: 2*12 day = 24h => 60h
    expect(map.get("site-1")).toBe(60);
  });

  it("computes Verified Actual Hours from approved rows + verified non-exception shifts without double counting", async () => {
    vi.mocked(prisma.site.findMany).mockResolvedValue([
      {
        id: "site-1",
        name: "Alpha Depot",
        dayShiftEnabled: true,
        nightShiftEnabled: false,
        rosterDayShiftGuardsRequired: 2,
        rosterNightShiftGuardsRequired: 0,
        rosterDayShiftDays: [0, 1, 2, 3, 4, 5, 6],
        rosterNightShiftDays: [0, 1, 2, 3, 4, 5, 6],
        rosterDayShiftStartTime: "06:00",
        rosterDayShiftEndTime: "18:00",
        rosterNightShiftStartTime: "18:00",
        rosterNightShiftEndTime: "06:00",
        coverageRequirements: [],
      } as never,
    ]);

    vi.mocked(prisma.siteTimesheetRow.findMany).mockResolvedValue([
      {
        siteId: "site-1",
        workDate: new Date("2026-11-30T00:00:00.000Z"),
        attendanceStatus: "present",
        hoursWorked: 12,
        overtimeHours: 0,
        sourceShiftId: "shift-1",
      } as never,
    ]);

    // shift-1 is duplicated on verified Shift -> must NOT be counted twice!
    // shift-2 is on a different day -> counted once
    vi.mocked(prisma.shift.findMany).mockResolvedValue([
      {
        id: "shift-1",
        siteId: "site-1",
        startTime: new Date("2026-11-30T04:00:00.000Z"),
        attendances: [{ hoursWorked: 12, overtimeHours: 0 }],
      },
      {
        id: "shift-2",
        siteId: "site-1",
        startTime: new Date("2026-12-01T04:00:00.000Z"),
        attendances: [{ hoursWorked: 9, overtimeHours: 0 }],
      },
    ] as never);

    const sla = await computeDashboardSlaCoverage(
      "comp-1",
      new Date("2026-11-29T22:00:00.000Z"), // 2026-11-30 00:00 SAST
      new Date("2026-12-01T22:00:00.000Z"), // 2026-12-02 00:00 SAST
      "Africa/Johannesburg"
    );

    // 2 days * 2 guards * 12h = 48h contracted; 12h (approved row) + 9h (verified shift) = 21h
    expect(sla.contractedPostHours).toBe(48);
    expect(sla.verifiedActualHours).toBe(21);
    expect(sla.coverageVariancePercent).toBe(43.8);
    expect(sla.varianceHours).toBe(-27);
  });
});
