import { prisma } from "../lib/prisma.js";
import { dateKeyInTimeZone, parseDateOnly } from "../lib/timezone.js";
import { addDaysToDateKey, getSastDayOfWeek } from "../lib/sa-labour-rules.config.js";

export interface SiteSlaCoverageItem {
  siteId: string;
  siteName: string;
  contractedPostHours: number;
  verifiedActualHours: number;
  coverageVariancePercent: number | null;
  varianceHours: number;
}

export interface DashboardSlaCoverage {
  contractedPostHours: number;
  verifiedActualHours: number;
  coverageVariancePercent: number | null;
  varianceHours: number;
  bySite: SiteSlaCoverageItem[];
}

const WORKED_ROW_STATUSES = new Set([
  "present",
  "late",
  "left_early",
  "reliever",
  "shift_swapped",
  "training",
]);

function round1(n: number): number {
  return Math.round((n + Number.EPSILON) * 10) / 10;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** Computes shift duration in hours from `HH:mm` start/end strings (handles overnight rollover). */
export function parseShiftHours(startHm: string | null | undefined, endHm: string | null | undefined, fallback = 12): number {
  if (!startHm || !endHm) return fallback;
  const sm = startHm.match(/^(\d{1,2}):(\d{2})$/);
  const em = endHm.match(/^(\d{1,2}):(\d{2})$/);
  if (!sm || !em) return fallback;
  const startMins = Number(sm[1]) * 60 + Number(sm[2]);
  let endMins = Number(em[1]) * 60 + Number(em[2]);
  if (endMins <= startMins) endMins += 24 * 60;
  const hrs = (endMins - startMins) / 60;
  return hrs > 0 && hrs <= 24 ? hrs : fallback;
}

function enumerateDateKeys(windowStart: Date, windowEnd: Date, timeZone: string): string[] {
  const startKey = dateKeyInTimeZone(windowStart, timeZone);
  const inclusiveEndMs = Math.max(windowStart.getTime(), windowEnd.getTime() - 1);
  const endKey = dateKeyInTimeZone(new Date(inclusiveEndMs), timeZone);
  const keys: string[] = [];
  let cursor = startKey;
  let guard = 0;
  while (cursor <= endKey && guard < 400) {
    keys.push(cursor);
    cursor = addDaysToDateKey(cursor, 1);
    guard += 1;
  }
  return keys;
}

export interface ContractedSiteInput {
  id: string;
  name: string;
  dayShiftEnabled: boolean;
  nightShiftEnabled: boolean;
  rosterDayShiftGuardsRequired: number;
  rosterNightShiftGuardsRequired: number;
  rosterDayShiftDays: number[];
  rosterNightShiftDays: number[];
  rosterDayShiftStartTime?: string | null;
  rosterDayShiftEndTime?: string | null;
  rosterNightShiftStartTime?: string | null;
  rosterNightShiftEndTime?: string | null;
  coverageRequirements?: Array<{
    shiftTypeCode: string;
    guardsRequired: number;
    isEnabled: boolean;
  }>;
}

export function computeContractedHoursForSites(
  sites: ContractedSiteInput[],
  dateKeys: string[],
): Map<string, number> {
  const result = new Map<string, number>();

  for (const site of sites) {
    const dayShiftHrs = parseShiftHours(site.rosterDayShiftStartTime, site.rosterDayShiftEndTime, 12);
    const nightShiftHrs = parseShiftHours(site.rosterNightShiftStartTime, site.rosterNightShiftEndTime, 12);
    const enabledReqs = (site.coverageRequirements ?? []).filter((r) => r.isEnabled);

    const reqDayPosts = enabledReqs
      .filter((r) => r.shiftTypeCode.toLowerCase() === "day")
      .reduce((sum, r) => sum + Math.max(0, r.guardsRequired), 0);
    const reqNightPosts = enabledReqs
      .filter((r) => r.shiftTypeCode.toLowerCase() === "night")
      .reduce((sum, r) => sum + Math.max(0, r.guardsRequired), 0);

    const dayPosts = reqDayPosts > 0 ? reqDayPosts : Math.max(0, site.rosterDayShiftGuardsRequired ?? 0);
    const nightPosts = reqNightPosts > 0 ? reqNightPosts : Math.max(0, site.rosterNightShiftGuardsRequired ?? 0);
    const daySet = new Set(site.rosterDayShiftDays ?? [0, 1, 2, 3, 4, 5, 6]);
    const nightSet = new Set(site.rosterNightShiftDays ?? [0, 1, 2, 3, 4, 5, 6]);

    let siteTotal = 0;
    for (const dk of dateKeys) {
      const dow = getSastDayOfWeek(dk);
      if (site.dayShiftEnabled && daySet.has(dow)) {
        siteTotal += dayPosts * dayShiftHrs;
      }
      if (site.nightShiftEnabled && nightSet.has(dow)) {
        siteTotal += nightPosts * nightShiftHrs;
      }
    }
    result.set(site.id, round2(siteTotal));
  }

  return result;
}

/**
 * Dashboard SLA KPIs (Spec §6):
 * 1. Contracted Post Hours = sum of active site post shifts * shift hours * days
 * 2. Verified Actual Hours = strictly approved payable hours (excludes exceptions & pending rows)
 * 3. Site Coverage Variance % = (Verified Actual Hours / Contracted Post Hours) * 100
 */
export async function computeDashboardSlaCoverage(
  companyId: string,
  windowStart: Date,
  windowEnd: Date,
  timeZone: string,
  siteIds?: string[],
): Promise<DashboardSlaCoverage> {
  const dateKeys = enumerateDateKeys(windowStart, windowEnd, timeZone);
  if (dateKeys.length === 0) {
    return {
      contractedPostHours: 0,
      verifiedActualHours: 0,
      coverageVariancePercent: null,
      varianceHours: 0,
      bySite: [],
    };
  }

  const periodStartDate = parseDateOnly(dateKeys[0]);
  const periodEndDate = parseDateOnly(dateKeys[dateKeys.length - 1]);

  const [sites, approvedRows, verifiedShifts] = await Promise.all([
    prisma.site.findMany({
      where: {
        companyId,
        siteStatus: "ACTIVE",
        ...(siteIds?.length ? { id: { in: siteIds } } : {}),
      },
      select: {
        id: true,
        name: true,
        dayShiftEnabled: true,
        nightShiftEnabled: true,
        rosterDayShiftGuardsRequired: true,
        rosterNightShiftGuardsRequired: true,
        rosterDayShiftDays: true,
        rosterNightShiftDays: true,
        rosterDayShiftStartTime: true,
        rosterDayShiftEndTime: true,
        rosterNightShiftStartTime: true,
        rosterNightShiftEndTime: true,
        coverageRequirements: {
          where: { isEnabled: true },
          select: { shiftTypeCode: true, guardsRequired: true, isEnabled: true },
        },
      },
      orderBy: { name: "asc" },
    }),
    prisma.siteTimesheetRow.findMany({
      where: {
        companyId,
        workDate: { gte: periodStartDate, lte: periodEndDate },
        ...(siteIds?.length ? { siteId: { in: siteIds } } : {}),
        OR: [
          { approvalStatus: "approved" },
          { siteTimesheet: { status: { in: ["approved", "locked"] } } },
        ],
      },
      select: {
        siteId: true,
        workDate: true,
        attendanceStatus: true,
        hoursWorked: true,
        overtimeHours: true,
        sourceShiftId: true,
      },
    }),
    prisma.shift.findMany({
      where: {
        companyId,
        status: "verified",
        startTime: { gte: windowStart, lt: windowEnd },
        ...(siteIds?.length ? { siteId: { in: siteIds } } : {}),
        attendances: {
          some: {
            clockIn: { not: null },
            clockOut: { not: null },
            status: { not: "EXCEPTION" },
            validationStatus: { not: "REJECTED_GEOFENCE" },
          },
        },
      },
      select: {
        id: true,
        siteId: true,
        startTime: true,
        attendances: {
          where: {
            clockIn: { not: null },
            clockOut: { not: null },
            status: { not: "EXCEPTION" },
            validationStatus: { not: "REJECTED_GEOFENCE" },
          },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: {
            hoursWorked: true,
            overtimeHours: true,
          },
        },
      },
    }),
  ]);

  const contractedBySite = computeContractedHoursForSites(sites, dateKeys);
  const actualBySite = new Map<string, number>();
  const coveredSiteDates = new Set<string>();
  const coveredShiftIds = new Set<string>();

  for (const row of approvedRows) {
    const dk = row.workDate.toISOString().slice(0, 10);
    coveredSiteDates.add(`${row.siteId}:${dk}`);
    if (row.sourceShiftId) coveredShiftIds.add(row.sourceShiftId);
    if (!WORKED_ROW_STATUSES.has(row.attendanceStatus)) continue;
    const hrs =
      (row.hoursWorked != null ? Number(row.hoursWorked) : row.attendanceStatus === "training" ? 8 : 0) +
      (row.overtimeHours != null ? Number(row.overtimeHours) : 0);
    if (hrs > 0) {
      actualBySite.set(row.siteId, (actualBySite.get(row.siteId) ?? 0) + hrs);
    }
  }

  for (const shift of verifiedShifts) {
    if (coveredShiftIds.has(shift.id)) continue;
    const dk = dateKeyInTimeZone(shift.startTime, timeZone);
    if (coveredSiteDates.has(`${shift.siteId}:${dk}`)) continue;
    const att = shift.attendances[0];
    if (!att) continue;
    const hrs = Number(att.hoursWorked ?? 0) + Number(att.overtimeHours ?? 0);
    if (hrs > 0) {
      actualBySite.set(shift.siteId, (actualBySite.get(shift.siteId) ?? 0) + hrs);
    }
  }

  let totalContracted = 0;
  let totalActual = 0;
  const bySite: SiteSlaCoverageItem[] = [];

  for (const site of sites) {
    const contracted = contractedBySite.get(site.id) ?? 0;
    const actual = round2(actualBySite.get(site.id) ?? 0);
    totalContracted += contracted;
    totalActual += actual;
    bySite.push({
      siteId: site.id,
      siteName: site.name,
      contractedPostHours: contracted,
      verifiedActualHours: actual,
      coverageVariancePercent: contracted > 0 ? round1((actual / contracted) * 100) : null,
      varianceHours: round2(actual - contracted),
    });
  }

  const contractedPostHours = round2(totalContracted);
  const verifiedActualHours = round2(totalActual);

  return {
    contractedPostHours,
    verifiedActualHours,
    coverageVariancePercent:
      contractedPostHours > 0 ? round1((verifiedActualHours / contractedPostHours) * 100) : null,
    varianceHours: round2(verifiedActualHours - contractedPostHours),
    bySite,
  };
}
