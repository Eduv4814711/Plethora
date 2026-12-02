import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { createAuditLog } from "../../lib/audit.js";
import { toGeoNumber } from "../../lib/geo.js";
import { upsertAlert } from "../alerts/alerts.service.js";
import { parsePayrollCalendarSettings } from "../../lib/payroll-calendar-settings.js";
import { getCurrentPayPeriod } from "../../services/payroll-period.service.js";
import { createApprovalRequest } from "../approvals/approvals.service.js";
import {
  attendanceResolutionAppliesToShift,
  attendanceSupersedesShiftExceptions,
  detectExceptionsForShift,
  detectRestViolations,
  exceptionTypeLabel,
  type DetectedException,
  type RestCheckShift,
} from "./exception-detection.js";
import { parseExceptionPeriodBoundary } from "./exception-period.js";
import { dateKeyInTimeZone, getCompanyTimezone } from "../../lib/timezone.js";
import {
  attendanceFieldsFromEngineResult,
  evaluateShiftAttendanceWithCompanyRules,
  findApprovedLeaveConflict,
} from "../../services/attendance.service.js";
import { normalizeLeaveDate } from "../../services/leave-availability.service.js";
import { syncAttendanceToTimesheetRow } from "../attendance-today/attendance-timesheet-sync.js";
import { attendanceSnapshot, recordAttendanceEventQuietly } from "../attendance-today/attendance-events.js";

const EXCEPTION_SCAN_BATCH_SIZE = 500;
const ACTIVE_EXCEPTION_STATUSES = ["OPEN", "UNDER_REVIEW"] as const;

type ResolutionCandidateShift = {
  id: string;
  employeeId: string | null;
  siteId: string | null;
  startTime: Date;
  shiftType: string | null;
  status: string;
  updatedAt?: Date;
};

async function findSupersededShiftIds(
  companyId: string,
  shifts: ResolutionCandidateShift[],
  timeZone: string
): Promise<string[]> {
  if (shifts.length === 0) return [];
  const shiftIds = shifts.map((shift) => shift.id);
  const siteIds = [...new Set(shifts.flatMap((shift) => (shift.siteId ? [shift.siteId] : [])))];
  const workDateKeys = shifts
    .map((shift) => dateKeyInTimeZone(shift.startTime, timeZone))
    .sort();
  const periodStart = new Date(`${workDateKeys[0]!}T00:00:00.000Z`);
  const periodEnd = new Date(`${workDateKeys.at(-1)!}T00:00:00.000Z`);
  const fallbackWhere: Prisma.SiteTimesheetRowWhereInput[] = siteIds.length
    ? [{ siteId: { in: siteIds }, workDate: { gte: periodStart, lte: periodEnd } }]
    : [];
  const [rows, approvedSheets] = await Promise.all([
    prisma.siteTimesheetRow.findMany({
      where: {
        companyId,
        OR: [{ sourceShiftId: { in: shiftIds } }, ...fallbackWhere],
      },
      select: {
        sourceShiftId: true,
        siteId: true,
        workDate: true,
        plannedGuardId: true,
        actualGuardId: true,
        plannedShiftType: true,
        actualShiftType: true,
        approvalStatus: true,
        attendanceStatus: true,
      },
    }),
    siteIds.length
      ? prisma.siteTimesheet.findMany({
          where: {
            companyId,
            siteId: { in: siteIds },
            status: { in: ["approved", "locked"] },
            periodStart: { lte: periodEnd },
            periodEnd: { gte: periodStart },
          },
          select: {
            siteId: true,
            periodStart: true,
            periodEnd: true,
            approvedAt: true,
          },
        })
      : Promise.resolve([]),
  ]);

  return shifts
    .filter((shift) => {
      const target = {
        id: shift.id,
        employeeId: shift.employeeId,
        siteId: shift.siteId,
        workDateKey: dateKeyInTimeZone(shift.startTime, timeZone),
        shiftType: shift.shiftType,
      };
      const matchingRows = rows.filter((row) => attendanceResolutionAppliesToShift(target, row));
      if (attendanceSupersedesShiftExceptions(shift.status, matchingRows)) return true;

      // An approved/locked site timesheet is the official attendance record. If
      // this roster shift already existed when the period was approved, the
      // supervisor's period approval is authoritative even for legacy rows that
      // were omitted from the generated sheet. Shifts changed after approval
      // remain reviewable instead of being silently dismissed.
      if (!shift.siteId || !shift.updatedAt) return false;
      const workDate = new Date(`${target.workDateKey}T00:00:00.000Z`);
      return approvedSheets.some(
        (sheet) =>
          sheet.siteId === shift.siteId &&
          sheet.periodStart <= workDate &&
          sheet.periodEnd >= workDate &&
          sheet.approvedAt != null &&
          shift.updatedAt! <= sheet.approvedAt
      );
    })
    .map((shift) => shift.id);
}

async function persistException(params: {
  companyId: string;
  attendanceId?: string | null;
  shiftId: string;
  employeeId?: string | null;
  siteId?: string | null;
  detected: DetectedException;
}) {
  const existing = await prisma.attendanceException.findFirst({
    where: {
      companyId: params.companyId,
      dedupeKey: params.detected.dedupeKey,
      status: { in: ["OPEN", "UNDER_REVIEW"] },
    },
  });
  if (existing) return { exception: existing, created: false };

  try {
    const exception = await prisma.attendanceException.create({
      data: {
        companyId: params.companyId,
        attendanceId: params.attendanceId ?? null,
        shiftId: params.shiftId,
        employeeId: params.employeeId ?? null,
        siteId: params.siteId ?? null,
        exceptionType: params.detected.exceptionType,
        severity: params.detected.severity,
        description: params.detected.description,
        minutesLate: params.detected.minutesLate ?? null,
        minutesEarly: params.detected.minutesEarly ?? null,
        dedupeKey: params.detected.dedupeKey,
        status: "OPEN",
      },
    });

    await upsertAlert({
      companyId: params.companyId,
      title: exceptionTypeLabel(params.detected.exceptionType),
      message: params.detected.description,
      priority: params.detected.severity,
      sourceModule: "ATTENDANCE",
      dedupeKey: `alert:${params.detected.dedupeKey}`,
      sourceId: exception.id,
      siteId: params.siteId,
      employeeId: params.employeeId,
    });

    if (
      params.siteId &&
      ["MISSED_CLOCK_IN", "MISSED_CLOCK_OUT", "PENDING_SUPERVISOR_REVIEW", "ABSENT"].includes(
        params.detected.exceptionType
      )
    ) {
      const site = await prisma.site.findFirst({
        where: { id: params.siteId, companyId: params.companyId },
        select: { supervisorId: true },
      });
      if (site?.supervisorId) {
        const [company, capabilityUser] = await Promise.all([
          prisma.company.findUnique({
            where: { id: params.companyId },
            select: { ownerUserId: true },
          }),
          prisma.user.findFirst({
            where: {
              companyId: params.companyId,
              isActive: true,
              capabilities: { path: ["/approvals"], array_contains: ["create"] },
            },
            select: { id: true },
          }),
        ]);
        const requestedById = company?.ownerUserId ?? capabilityUser?.id ?? site.supervisorId;
        if (requestedById !== site.supervisorId) {
          await createApprovalRequest({
            companyId: params.companyId,
            approvalType: "ATTENDANCE_EXCEPTION",
            entityType: "AttendanceException",
            entityId: exception.id,
            requestedById,
            approverId: site.supervisorId,
            comment: params.detected.description,
          }).catch(() => undefined);
        }
      }
    }

    return { exception, created: true };
  } catch {
    const again = await prisma.attendanceException.findFirst({
      where: { companyId: params.companyId, dedupeKey: params.detected.dedupeKey },
    });
    if (again) return { exception: again, created: false };
    throw new Error("Failed to create attendance exception");
  }
}

async function resolveActiveExceptionsForShiftIds(
  companyId: string,
  shiftIds: string[],
  reason = "Automatically resolved because the shift was covered or its attendance was approved."
) {
  if (shiftIds.length === 0) return 0;
  const activeExceptions = await prisma.attendanceException.findMany({
    where: {
      companyId,
      shiftId: { in: shiftIds },
      status: { in: [...ACTIVE_EXCEPTION_STATUSES] },
    },
    select: { id: true },
  });
  if (activeExceptions.length === 0) return 0;

  const exceptionIds = activeExceptions.map((exception) => exception.id);
  const pendingApprovals = await prisma.approvalRequest.findMany({
    where: {
      companyId,
      entityType: "AttendanceException",
      entityId: { in: exceptionIds },
      status: "PENDING",
    },
    select: { id: true },
  });
  const resolvedAt = new Date();
  await Promise.all([
    prisma.attendanceException.updateMany({
      where: { id: { in: exceptionIds }, companyId },
      data: { status: "RESOLVED", reviewedAt: resolvedAt, reviewNote: reason },
    }),
    prisma.approvalRequest.updateMany({
      where: { id: { in: pendingApprovals.map((approval) => approval.id) }, companyId },
      data: { status: "REJECTED", reviewedAt: resolvedAt, comment: reason },
    }),
    prisma.operationalAlert.updateMany({
      where: {
        companyId,
        sourceId: { in: [...exceptionIds, ...pendingApprovals.map((approval) => approval.id)] },
        status: { in: ["OPEN", "ACKNOWLEDGED"] },
      },
      data: { status: "RESOLVED", resolvedAt },
    }),
  ]);
  return activeExceptions.length;
}

async function resolveObsoleteShiftExceptionTypes(
  companyId: string,
  shiftId: string,
  exceptionTypes: Array<"MISSED_CLOCK_IN" | "MISSED_CLOCK_OUT" | "ABSENT">
) {
  if (exceptionTypes.length === 0) return 0;
  const activeExceptions = await prisma.attendanceException.findMany({
    where: {
      companyId,
      shiftId,
      exceptionType: { in: exceptionTypes },
      status: { in: [...ACTIVE_EXCEPTION_STATUSES] },
    },
    select: { id: true },
  });
  if (activeExceptions.length === 0) return 0;
  const exceptionIds = activeExceptions.map((e) => e.id);
  const resolvedAt = new Date();
  const reason = "Automatically resolved because updated attendance superseded this alert.";
  const pendingApprovals = await prisma.approvalRequest.findMany({
    where: {
      companyId,
      entityType: "AttendanceException",
      entityId: { in: exceptionIds },
      status: "PENDING",
    },
    select: { id: true },
  });
  await Promise.all([
    prisma.attendanceException.updateMany({
      where: { id: { in: exceptionIds }, companyId },
      data: { status: "RESOLVED", reviewedAt: resolvedAt, reviewNote: reason },
    }),
    pendingApprovals.length > 0
      ? prisma.approvalRequest.updateMany({
          where: { id: { in: pendingApprovals.map((a) => a.id) }, companyId },
          data: { status: "REJECTED", reviewedAt: resolvedAt, comment: reason },
        })
      : Promise.resolve(),
    prisma.operationalAlert.updateMany({
      where: {
        companyId,
        sourceId: { in: [...exceptionIds, ...pendingApprovals.map((a) => a.id)] },
        status: { in: ["OPEN", "ACKNOWLEDGED"] },
      },
      data: { status: "RESOLVED", resolvedAt },
    }),
  ]);
  return activeExceptions.length;
}

/** Reconcile stale automated issues against the authoritative attendance review. */
export async function reconcileSupersededAttendanceExceptions(
  companyId: string,
  candidateShiftIds?: string[]
) {
  let shiftIds = [...new Set(candidateShiftIds ?? [])];
  if (candidateShiftIds === undefined) {
    const candidates = await prisma.attendanceException.findMany({
      where: {
        companyId,
        shiftId: { not: null },
        status: { in: [...ACTIVE_EXCEPTION_STATUSES] },
      },
      select: { shiftId: true },
    });
    shiftIds = [...new Set(candidates.flatMap((item) => (item.shiftId ? [item.shiftId] : [])))];
  }
  if (shiftIds.length === 0) return { resolved: 0, shiftIds: [] as string[] };

  const [shifts, timeZone] = await Promise.all([
    prisma.shift.findMany({
      where: { companyId, id: { in: shiftIds } },
      select: {
        id: true,
        employeeId: true,
        siteId: true,
        startTime: true,
        shiftType: true,
        status: true,
        updatedAt: true,
      },
    }),
    getCompanyTimezone(companyId),
  ]);
  const supersededShiftIds = await findSupersededShiftIds(companyId, shifts, timeZone);
  const resolved = await resolveActiveExceptionsForShiftIds(companyId, supersededShiftIds);
  return { resolved, shiftIds: supersededShiftIds };
}

export async function detectAndPersistExceptions(params: {
  companyId: string;
  siteId?: string;
  lookbackHours?: number;
  graceMinutes?: number;
}) {
  const lookbackHours = params.lookbackHours ?? 48;
  const graceMinutes = params.graceMinutes ?? 15;
  const since = new Date(Date.now() - lookbackHours * 3600_000);
  const now = new Date();
  const timeZone = await getCompanyTimezone(params.companyId);

  let created = 0;
  let scanned = 0;
  let cursor: string | undefined;
  const scannedForRestCheck: RestCheckShift[] = [];
  while (true) {
    const shifts = await prisma.shift.findMany({
      where: {
        companyId: params.companyId,
        ...(params.siteId ? { siteId: params.siteId } : {}),
        startTime: { gte: since },
        status: { in: ["assigned", "active", "completed", "verified"] },
      },
      include: {
        attendances: { orderBy: { createdAt: "desc" }, take: 1 },
        site: {
          select: {
            id: true,
            latitude: true,
            longitude: true,
            geofenceRadiusMeters: true,
          },
        },
      },
      orderBy: { id: "asc" },
      take: EXCEPTION_SCAN_BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    scanned += shifts.length;

    const supersededShiftIds = await findSupersededShiftIds(
      params.companyId,
      shifts,
      timeZone
    );
    const supersededShiftIdSet = new Set(supersededShiftIds);
    await resolveActiveExceptionsForShiftIds(params.companyId, supersededShiftIds);

    for (const shift of shifts) {
      if (supersededShiftIdSet.has(shift.id)) continue;
      if (shift.employeeId) {
        const shiftDate = normalizeLeaveDate(dateKeyInTimeZone(shift.startTime, timeZone));
        const leaveConflict = await findApprovedLeaveConflict(params.companyId, shift.employeeId, shiftDate);
        if (leaveConflict) continue;
      }
      const att = shift.attendances?.[0];
      if (att?.status !== "absent" && shift.endTime) {
        scannedForRestCheck.push({
          shiftId: shift.id,
          employeeId: shift.employeeId,
          siteId: shift.siteId,
          startTime: shift.startTime,
          endTime: shift.endTime,
        });
      }
      const detected = detectExceptionsForShift(
        {
          shiftId: shift.id,
          employeeId: shift.employeeId,
          siteId: shift.siteId,
          scheduledStart: shift.startTime,
          scheduledEnd: shift.endTime,
          clockIn: att?.clockIn ?? null,
          clockOut: att?.clockOut ?? null,
          attendanceStatus: att?.status ?? null,
          clockInLat: att ? toGeoNumber(att.clockInLat) : null,
          clockInLng: att ? toGeoNumber(att.clockInLng) : null,
          clockOutLat: att ? toGeoNumber(att.clockOutLat) : null,
          clockOutLng: att ? toGeoNumber(att.clockOutLng) : null,
          geofenceLat: shift.site ? toGeoNumber(shift.site.latitude) : null,
          geofenceLng: shift.site ? toGeoNumber(shift.site.longitude) : null,
          geofenceRadiusMeters: shift.site?.geofenceRadiusMeters ?? null,
          now,
        },
        graceMinutes
      );

      // Hold payable hours at 0.0 on missing out-punch until supervisor resolves it
      if (
        att?.id &&
        att.clockIn &&
        !att.clockOut &&
        att.status !== "EXCEPTION" &&
        detected.some((d) => d.exceptionType === "MISSED_CLOCK_OUT") &&
        typeof prisma.attendance?.update === "function"
      ) {
        const scheduledHours = Math.max(
          0,
          Math.round(((shift.endTime.getTime() - shift.startTime.getTime()) / 3_600_000) * 100) / 100
        );
        const updatedExceptionAtt = await prisma.attendance
          .update({
            where: { id: att.id },
            data: {
              status: "EXCEPTION",
              exceptionReason: "MISSING_OUT_PUNCH",
              hoursWorked: 0,
              ordinaryHours: 0,
              overtimeHours: 0,
              sundayHours: 0,
              publicHolidayHours: 0,
              shortTimeHours: scheduledHours,
              isNightShift: false,
            },
          })
          .catch(() => undefined);
        if (updatedExceptionAtt) {
          await syncAttendanceToTimesheetRow(shift, updatedExceptionAtt).catch(() => undefined);
        }
      }

      const obsoleteTypes: Array<"MISSED_CLOCK_IN" | "MISSED_CLOCK_OUT" | "ABSENT"> = [];
      if (att?.clockIn || att?.status === "absent" || detected.some((d) => d.exceptionType === "ABSENT")) {
        obsoleteTypes.push("MISSED_CLOCK_IN");
      }
      if (att?.clockOut) {
        obsoleteTypes.push("MISSED_CLOCK_OUT");
      }
      if (att?.status === "absent") {
        obsoleteTypes.push("ABSENT");
      }
      if (obsoleteTypes.length > 0) {
        await resolveObsoleteShiftExceptionTypes(params.companyId, shift.id, obsoleteTypes);
      }

      for (const d of detected) {
        const result = await persistException({
          companyId: params.companyId,
          attendanceId: att?.id,
          shiftId: shift.id,
          employeeId: shift.employeeId,
          siteId: shift.siteId,
          detected: d,
        });
        if (result.created) created += 1;
      }
    }
    if (shifts.length < EXCEPTION_SCAN_BATCH_SIZE) break;
    cursor = shifts.at(-1)!.id;
  }

  for (const rv of detectRestViolations(scannedForRestCheck)) {
    const result = await persistException({
      companyId: params.companyId,
      shiftId: rv.shiftId,
      employeeId: rv.employeeId,
      siteId: rv.siteId,
      detected: rv.detected,
    });
    if (result.created) created += 1;
  }

  return { scanned, created };
}

async function shiftIdsForWorkedPeriod(
  companyId: string,
  periodStart: Date,
  periodEnd: Date
): Promise<string[]> {
  const timeZone = await getCompanyTimezone(companyId);
  const startKey = periodStart.toISOString().slice(0, 10);
  const endKey = periodEnd.toISOString().slice(0, 10);
  const queryStart = new Date(periodStart.getTime() - 36 * 60 * 60 * 1000);
  const queryEnd =
    periodEnd.getUTCFullYear() >= 9999
      ? periodEnd
      : new Date(periodEnd.getTime() + 36 * 60 * 60 * 1000);
  const shifts = await prisma.shift.findMany({
    where: {
      companyId,
      startTime: { gte: queryStart, lte: queryEnd },
    },
    select: { id: true, startTime: true },
  });
  return shifts
    .filter((shift) => {
      const workedDate = dateKeyInTimeZone(shift.startTime, timeZone);
      return workedDate >= startKey && workedDate <= endKey;
    })
    .map((shift) => shift.id);
}

export async function listExceptions(
  companyId: string,
  query: {
    status?: string;
    severity?: string;
    exceptionType?: string;
    siteId?: string;
    employeeId?: string;
    periodStart?: string;
    periodEnd?: string;
    limit: number;
    offset: number;
  }
) {
  const periodStart = query.periodStart
    ? parseExceptionPeriodBoundary(query.periodStart, "start")
    : undefined;
  const periodEnd = query.periodEnd
    ? parseExceptionPeriodBoundary(query.periodEnd, "end")
    : undefined;
  const periodShiftIds =
    periodStart || periodEnd
      ? await shiftIdsForWorkedPeriod(
          companyId,
          periodStart ?? new Date(0),
          periodEnd ?? new Date("9999-12-31T23:59:59.999Z")
        )
      : undefined;
  await reconcileSupersededAttendanceExceptions(companyId, periodShiftIds);
  const periodFilter: Prisma.AttendanceExceptionWhereInput | undefined = periodShiftIds
    ? {
        OR: [
          { shiftId: { in: periodShiftIds } },
          {
            shiftId: null,
            ...(periodStart || periodEnd
              ? {
                  detectedAt: {
                    ...(periodStart ? { gte: periodStart } : {}),
                    ...(periodEnd ? { lte: periodEnd } : {}),
                  },
                }
              : {}),
          },
        ],
      }
    : undefined;
  const where: Prisma.AttendanceExceptionWhereInput = {
    companyId,
    ...(query.status ? { status: query.status as never } : {}),
    ...(query.severity ? { severity: query.severity as never } : {}),
    ...(query.exceptionType ? { exceptionType: query.exceptionType as never } : {}),
    ...(query.siteId ? { siteId: query.siteId } : {}),
    ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    ...(periodFilter ? periodFilter : {}),
  };

  const [items, total] = await Promise.all([
    prisma.attendanceException.findMany({
      where,
      orderBy: [{ severity: "asc" }, { detectedAt: "desc" }],
      take: query.limit,
      skip: query.offset,
      include: {
        site: { select: { id: true, name: true } },
        employee: { select: { id: true, firstName: true, lastName: true } },
        reviewedBy: { select: { id: true, name: true } },
      },
    }),
    prisma.attendanceException.count({ where }),
  ]);

  const shiftIds = [...new Set(items.flatMap((item) => (item.shiftId ? [item.shiftId] : [])))];
  const attendanceIds = [...new Set(items.flatMap((item) => (item.attendanceId ? [item.attendanceId] : [])))];

  const [shifts, attendances] = await Promise.all([
    shiftIds.length
      ? prisma.shift.findMany({
          where: { companyId, id: { in: shiftIds } },
          select: { id: true, startTime: true, endTime: true },
        })
      : [],
    attendanceIds.length
      ? prisma.attendance.findMany({
          where: { id: { in: attendanceIds } },
          select: {
            id: true,
            submissionLat: true,
            submissionLon: true,
            distanceMeters: true,
            geofenceRadiusMeters: true,
            withinGeofence: true,
            validationStatus: true,
            rejectionReason: true,
            whatsappMessageId: true,
            whatsappNumber: true,
            clockIn: true,
            clockOut: true,
          },
        })
      : [],
  ]);

  const shiftsById = new Map(shifts.map((shift) => [shift.id, shift]));
  const attendancesById = new Map(attendances.map((att) => [att.id, att]));

  return {
    items: items.map((item) => ({
      ...item,
      shift: item.shiftId ? shiftsById.get(item.shiftId) : undefined,
      attendance: item.attendanceId ? attendancesById.get(item.attendanceId) : undefined,
    })),
    total,
  };
}

export async function reviewException(params: {
  companyId: string;
  exceptionId: string;
  userId: string;
  action: "approve" | "reject" | "resolve" | "under_review" | "mark_absent";
  reviewNote?: string;
  obNumber?: string;
  resolvedClockIn?: Date;
  resolvedClockOut?: Date;
  overtimeApproved?: boolean;
}) {
  const exception = await prisma.attendanceException.findFirst({
    where: { id: params.exceptionId, companyId: params.companyId },
  });
  if (!exception) return null;

  const statusMap = {
    approve: "APPROVED",
    reject: "REJECTED",
    resolve: "RESOLVED",
    under_review: "UNDER_REVIEW",
    mark_absent: "RESOLVED",
  } as const;

  const noteParts = [
    params.obNumber ? `OB: ${params.obNumber}` : null,
    params.action === "mark_absent" ? "Marked absent by supervisor" : null,
    params.resolvedClockOut ? `Clock-out verified` : null,
    params.reviewNote,
  ].filter(Boolean);
  const effectiveReviewNote = noteParts.length > 0 ? noteParts.join(" — ") : null;

  const updated = await prisma.attendanceException.update({
    where: { id: exception.id },
    data: {
      status: statusMap[params.action],
      reviewedById: params.userId,
      reviewedAt: new Date(),
      reviewNote: effectiveReviewNote,
      ...(params.action === "mark_absent"
        ? { exceptionType: "ABSENT" as const }
        : {}),
    },
  });

  // Resolve missing punch times or OT approval without mutating existing rawClockIn/rawClockOut
  if (
    (params.action === "approve" || params.action === "resolve") &&
    exception.shiftId &&
    (params.resolvedClockIn || params.resolvedClockOut || params.overtimeApproved !== undefined)
  ) {
    const shift = await prisma.shift.findFirst({
      where: { id: exception.shiftId, companyId: params.companyId },
      include: {
        employee: {
          select: {
            employeeType: true,
            bceaSectorOverride: true,
            regulatoryProfile: true,
            annualEarnings: true,
          },
        },
      },
    });
    if (shift) {
      const existingAtt = exception.attendanceId
        ? await prisma.attendance.findFirst({ where: { id: exception.attendanceId } })
        : await prisma.attendance.findFirst({ where: { shiftId: shift.id } });
      const effectiveClockIn = params.resolvedClockIn ?? existingAtt?.clockIn ?? null;
      const effectiveClockOut = params.resolvedClockOut ?? existingAtt?.clockOut ?? null;
      const otApproved = params.overtimeApproved ?? existingAtt?.overtimeApproved ?? false;

      if (effectiveClockIn && effectiveClockOut && effectiveClockOut > effectiveClockIn) {
        const beforeSnap = attendanceSnapshot(existingAtt);
        const engineResult = await evaluateShiftAttendanceWithCompanyRules({
          companyId: params.companyId,
          shiftId: shift.id,
          scheduledIn: shift.startTime,
          scheduledOut: shift.endTime,
          actualIn: effectiveClockIn,
          actualOut: effectiveClockOut,
          managerApprovedOt: otApproved,
          employee: shift.employee,
        });
        const calcFields = attendanceFieldsFromEngineResult(engineResult);
        const savedAtt = existingAtt
          ? await prisma.attendance.update({
              where: { id: existingAtt.id },
              data: {
                rawClockIn: existingAtt.rawClockIn ?? effectiveClockIn,
                rawClockOut: existingAtt.rawClockOut ?? effectiveClockOut,
                clockIn: effectiveClockIn,
                clockOut: effectiveClockOut,
                overtimeApproved: otApproved,
                ...(params.overtimeApproved !== undefined
                  ? {
                      overtimeApprovedById: params.overtimeApproved ? params.userId : null,
                      overtimeApprovedAt: params.overtimeApproved ? new Date() : null,
                    }
                  : {}),
                ...calcFields,
                validationStatus:
                  params.action === "approve" ? "MANUAL_OVERRIDE" : existingAtt.validationStatus,
              },
            })
          : await prisma.attendance.create({
              data: {
                shiftId: shift.id,
                rawClockIn: effectiveClockIn,
                rawClockOut: effectiveClockOut,
                clockIn: effectiveClockIn,
                clockOut: effectiveClockOut,
                overtimeApproved: otApproved,
                ...calcFields,
                source: "manual",
                validationStatus: params.action === "approve" ? "MANUAL_OVERRIDE" : "VERIFIED",
              },
            });
        await prisma.shift.update({
          where: { id: shift.id },
          data: { status: engineResult.status === "EXCEPTION" ? "active" : "completed" },
        }).catch(() => undefined);
        await syncAttendanceToTimesheetRow(shift, savedAtt).catch(() => undefined);
        await recordAttendanceEventQuietly({
          companyId: params.companyId,
          attendanceId: savedAtt.id,
          shiftId: shift.id,
          employeeId: shift.employeeId,
          siteId: shift.siteId,
          eventType: "MANUAL_CORRECTION",
          source: "manual",
          occurredAt: new Date(),
          actorUserId: params.userId,
          reason: effectiveReviewNote ?? "Supervisor resolved attendance exception",
          before: beforeSnap,
          after: attendanceSnapshot(savedAtt),
        });
      }
    }
  } else if (params.action === "approve") {
    // If approved and linked to an attendance record (e.g. geofence override), update the attendance status
    if (exception.attendanceId) {
      await prisma.attendance.update({
        where: { id: exception.attendanceId },
        data: {
          validationStatus: "MANUAL_OVERRIDE",
          status: "verified",
          rejectionReason: params.obNumber
            ? `Manual override approved under OB ${params.obNumber}`
            : "Manual override approved by supervisor",
        },
      }).catch(() => undefined);
    }
  }

  if (params.action === "approve" && params.obNumber && exception.shiftId) {
    const shift = await prisma.shift.findFirst({
      where: { id: exception.shiftId, companyId: params.companyId },
      select: { siteId: true, employeeId: true, startTime: true, shiftType: true },
    });
    if (shift) {
      const tz = await getCompanyTimezone(params.companyId);
      const workDate = new Date(`${dateKeyInTimeZone(shift.startTime, tz)}T00:00:00.000Z`);
      const row = await prisma.siteTimesheetRow.findFirst({
        where: {
          companyId: params.companyId,
          siteTimesheet: { status: { notIn: ["approved", "locked"] } },
          OR: [
            { sourceShiftId: exception.shiftId },
            {
              siteId: shift.siteId,
              plannedGuardId: shift.employeeId,
              workDate,
              ...(shift.shiftType ? { plannedShiftType: shift.shiftType } : {}),
            },
          ],
        },
      });
      if (row) {
        await prisma.siteTimesheetRow.update({
          where: { id: row.id },
          data: {
            dutyOnObNumber: row.dutyOnObNumber ?? params.obNumber,
            attendanceStatus: "present",
          },
        }).catch(() => undefined);
      }
    }
  }

  await createAuditLog({
    userId: params.userId,
    companyId: params.companyId,
    action: `attendance_exception.${params.action}`,
    entityType: "AttendanceException",
    entityId: exception.id,
    metadata: {
      previousStatus: exception.status,
      reviewNote: params.reviewNote,
      obNumber: params.obNumber,
    },
  });

  // Any recorded outcome completes the operator's review. The underlying
  // attendance can still be corrected independently without leaving a stale alert.
  if (["approve", "reject", "resolve", "mark_absent"].includes(params.action)) {
    await prisma.operationalAlert.updateMany({
      where: {
        companyId: params.companyId,
        sourceId: exception.id,
        status: { in: ["OPEN", "ACKNOWLEDGED"] },
      },
      data: {
        status: "RESOLVED",
        resolvedAt: new Date(),
        resolvedById: params.userId,
      },
    });
  }

  return updated;
}

export async function getExceptionAnalytics(
  companyId: string,
  periodStart?: Date,
  periodEnd?: Date
) {
  const periodShiftIds =
    periodStart || periodEnd
      ? await shiftIdsForWorkedPeriod(
          companyId,
          periodStart ?? new Date(0),
          periodEnd ?? new Date("9999-12-31T23:59:59.999Z")
        )
      : undefined;
  const periodFilter: Prisma.AttendanceExceptionWhereInput | undefined = periodShiftIds
    ? {
        OR: [
          { shiftId: { in: periodShiftIds } },
          {
            shiftId: null,
            ...(periodStart || periodEnd
              ? {
                  detectedAt: {
                    ...(periodStart ? { gte: periodStart } : {}),
                    ...(periodEnd ? { lte: periodEnd } : {}),
                  },
                }
              : {}),
          },
        ],
      }
    : undefined;
  const where: Prisma.AttendanceExceptionWhereInput = {
    companyId,
    ...(periodFilter ? periodFilter : {}),
  };

  const [byType, bySeverity, bySite, byEmployee, openCritical, openCount, total] =
    await Promise.all([
      prisma.attendanceException.groupBy({
        by: ["exceptionType"],
        where,
        _count: { id: true },
      }),
      prisma.attendanceException.groupBy({
        by: ["severity"],
        where,
        _count: { id: true },
      }),
      prisma.attendanceException.groupBy({
        by: ["siteId"],
        where: { ...where, siteId: { not: null } },
        _count: { id: true },
      }),
      prisma.attendanceException.groupBy({
        by: ["employeeId"],
        where: { ...where, employeeId: { not: null } },
        _count: { id: true },
      }),
      prisma.attendanceException.count({
        where: {
          ...where,
          severity: "CRITICAL",
          status: { in: [...ACTIVE_EXCEPTION_STATUSES] },
        },
      }),
      prisma.attendanceException.count({
        where: {
          ...where,
          status: { in: [...ACTIVE_EXCEPTION_STATUSES] },
        },
      }),
      prisma.attendanceException.count({ where }),
    ]);

  const late = byType.find((t) => t.exceptionType === "LATE_ARRIVAL")?._count.id ?? 0;
  const missedIn = byType.find((t) => t.exceptionType === "MISSED_CLOCK_IN")?._count.id ?? 0;
  const missedOut = byType.find((t) => t.exceptionType === "MISSED_CLOCK_OUT")?._count.id ?? 0;
  const early = byType.find((t) => t.exceptionType === "EARLY_DEPARTURE")?._count.id ?? 0;
  const absent = byType.find((t) => t.exceptionType === "ABSENT")?._count.id ?? 0;

  const shiftWhere = {
    companyId,
    ...(periodStart || periodEnd
      ? {
          startTime: {
            ...(periodStart ? { gte: periodStart } : {}),
            ...(periodEnd ? { lte: periodEnd } : {}),
          },
        }
      : {}),
  };
  const [totalShifts, withClockIn] = await Promise.all([
    prisma.shift.count({ where: shiftWhere }),
    prisma.shift.count({
      where: {
        ...shiftWhere,
        attendances: { some: { clockIn: { not: null } } },
      },
    }),
  ]);

  const completionRate =
    totalShifts > 0 ? Math.round((withClockIn / totalShifts) * 1000) / 10 : 100;
  const absenteePercentage =
    totalShifts > 0 ? Math.round((absent / totalShifts) * 1000) / 10 : 0;

  return {
    total,
    openCount,
    openCritical,
    lateArrivals: late,
    missedClockIns: missedIn,
    missedClockOuts: missedOut,
    earlyDepartures: early,
    absences: absent,
    completionRate,
    absenteePercentage,
    byType: byType.map((t) => ({ type: t.exceptionType, count: t._count.id })),
    bySeverity: bySeverity.map((s) => ({ severity: s.severity, count: s._count.id })),
    bySite: bySite.map((s) => ({ siteId: s.siteId, count: s._count.id })),
    byEmployee: byEmployee.map((e) => ({ employeeId: e.employeeId, count: e._count.id })),
  };
}

export interface BlockingExceptionGroup {
  exceptionType: string;
  label: string;
  count: number;
  /** A few concrete offenders so the operator knows where to start. */
  samples: {
    id: string;
    employeeName: string | null;
    employeeNumber: string | null;
    siteName: string | null;
    date: string | null;
    description: string;
  }[];
}

export interface BlockingExceptionBreakdown {
  total: number;
  groups: BlockingExceptionGroup[];
  periodStart: string;
  periodEnd: string;
}

/**
 * Active critical exceptions, grouped for operational review.
 */
export async function getBlockingExceptionBreakdown(
  companyId: string,
  periodStart: Date,
  periodEnd: Date,
  samplesPerGroup = 3
): Promise<BlockingExceptionBreakdown> {
  const periodShiftIds = await shiftIdsForWorkedPeriod(companyId, periodStart, periodEnd);
  const where = {
    companyId,
    shiftId: { in: periodShiftIds },
    severity: "CRITICAL" as const,
    status: { in: [...ACTIVE_EXCEPTION_STATUSES] },
  };

  const grouped = await prisma.attendanceException.groupBy({
    by: ["exceptionType"],
    where,
    _count: { id: true },
  });
  grouped.sort((a, b) => b._count.id - a._count.id);

  const timeZone = await getCompanyTimezone(companyId);

  const groups = await Promise.all(
    grouped.map(async (g) => {
      const samples = await prisma.attendanceException.findMany({
        where: { ...where, exceptionType: g.exceptionType },
        orderBy: { detectedAt: "desc" },
        take: samplesPerGroup,
        select: {
          id: true,
          description: true,
          detectedAt: true,
          employee: { select: { firstName: true, lastName: true, employeeNumber: true } },
          site: { select: { name: true } },
        },
      });

      return {
        exceptionType: g.exceptionType,
        label: exceptionTypeLabel(g.exceptionType),
        count: g._count.id,
        samples: samples.map((s) => ({
          id: s.id,
          employeeName: s.employee
            ? `${s.employee.firstName} ${s.employee.lastName}`.trim()
            : null,
          employeeNumber: s.employee?.employeeNumber ?? null,
          siteName: s.site?.name ?? null,
          date: s.detectedAt ? dateKeyInTimeZone(s.detectedAt, timeZone) : null,
          description: s.description,
        })),
      };
    })
  );

  return {
    total: groups.reduce((sum, g) => sum + g.count, 0),
    groups,
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
  };
}

export interface PeriodExportReadiness {
  periodKey: string;
  periodStart: Date;
  periodEnd: Date;
  status: "READY" | "PENDING_ATTENDANCE_REVIEW";
  openExceptions: number;
  openCritical: number;
  unresolvedAttendanceExceptions: number;
  totalActiveSites: number;
  approvedSiteTimesheets: number;
  unapprovedSiteTimesheets: number;
  pendingLeaveRequests: number;
  missingExternalPayrollCodes: number;
}

/**
 * Live operational readiness summary for exporting approved hours & leave to
 * external payroll software (Sage / Generic CSV) over the company's 26th-25th cycle.
 */
export async function getPeriodExportReadiness(
  companyId: string,
  periodStart?: Date,
  periodEnd?: Date,
  periodKeyOverride?: string
): Promise<PeriodExportReadiness> {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: { settings: true },
  });
  const calendarSettings = parsePayrollCalendarSettings(company?.settings);
  const currentPeriod = getCurrentPayPeriod(calendarSettings);
  const start = periodStart ?? currentPeriod.periodStart;
  const end = periodEnd ?? currentPeriod.periodEnd;
  const periodKey = periodKeyOverride ?? currentPeriod.periodKey;

  const periodShiftIds = await shiftIdsForWorkedPeriod(companyId, start, end);

  const periodExceptionFilter: Prisma.AttendanceExceptionWhereInput = {
    OR: [
      ...(periodShiftIds.length > 0 ? [{ shiftId: { in: periodShiftIds } }] : []),
      { shiftId: null, detectedAt: { gte: start, lte: end } },
    ],
  };

  const [
    openExceptions,
    openCritical,
    unresolvedAttendanceExceptions,
    totalActiveSites,
    approvedSiteTimesheets,
    pendingLeaveRequests,
    missingExternalPayrollCodes,
  ] = await Promise.all([
    prisma.attendanceException.count({
      where: {
        companyId,
        ...periodExceptionFilter,
        status: { in: [...ACTIVE_EXCEPTION_STATUSES] },
      },
    }),
    prisma.attendanceException.count({
      where: {
        companyId,
        ...periodExceptionFilter,
        severity: "CRITICAL",
        status: { in: [...ACTIVE_EXCEPTION_STATUSES] },
      },
    }),
    periodShiftIds.length > 0 && typeof prisma.attendance?.count === "function"
      ? prisma.attendance.count({
          where: {
            shiftId: { in: periodShiftIds },
            status: "EXCEPTION",
          },
        })
      : Promise.resolve(0),
    prisma.site.count({ where: { companyId, siteStatus: "ACTIVE" } }),
    prisma.siteTimesheet
      .findMany({
        where: {
          companyId,
          status: { in: ["approved", "locked"] },
          periodStart: { lte: end },
          periodEnd: { gte: start },
          site: { companyId, siteStatus: "ACTIVE" },
        },
        distinct: ["siteId"],
        select: { siteId: true },
      })
      .then((rows) => rows.length),
    prisma.leaveRequest.count({
      where: {
        companyId,
        status: "PENDING",
        startDate: { lte: end },
        endDate: { gte: start },
      },
    }),
    prisma.employee.count({
      where: {
        companyId,
        status: { in: ["active", "reliever", "hired", "training"] },
        OR: [{ externalPayrollCode: null }, { externalPayrollCode: "" }],
      },
    }),
  ]);

  const unapprovedSiteTimesheets = Math.max(0, totalActiveSites - approvedSiteTimesheets);
  const status: "READY" | "PENDING_ATTENDANCE_REVIEW" =
    openExceptions > 0 ||
    unresolvedAttendanceExceptions > 0 ||
    pendingLeaveRequests > 0 ||
    unapprovedSiteTimesheets > 0
      ? "PENDING_ATTENDANCE_REVIEW"
      : "READY";

  return {
    periodKey,
    periodStart: start,
    periodEnd: end,
    status,
    openExceptions,
    openCritical,
    unresolvedAttendanceExceptions,
    totalActiveSites,
    approvedSiteTimesheets,
    unapprovedSiteTimesheets,
    pendingLeaveRequests,
    missingExternalPayrollCodes,
  };
}
