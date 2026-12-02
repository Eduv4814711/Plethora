"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { authFetch } from "@/lib/api";
import { hasCapability } from "@/lib/permissions";
import { AttendanceClockInMap } from "@/components/maps/AttendanceClockInMap";
import {
  detectAttendanceExceptions,
  getExceptionAnalytics,
  getExportReadiness,
  listAttendanceExceptions,
  reviewAttendanceException,
  type AttendanceExceptionAnalytics,
  type AttendanceException,
} from "@/lib/msr-api";
import {
  AlertBanner,
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  KpiStrip,
  Modal,
  PageHeader,
  PageShell,
  Select,
  SkeletonBlock,
  StatusBadge,
  Textarea,
  Toolbar,
} from "@/components/ui";
import {
  ATTENDANCE_EXCEPTION_ACTIONS,
  attendanceExceptionCopy,
  attendanceExceptionScanCopy,
  type AttendanceExceptionAction,
} from "@/lib/attendance-exception-copy";
import { attendanceIssueReviewHref } from "@/lib/attendance-navigation";

type ExceptionShiftFilter = "all" | "day" | "night";

function exceptionShiftType(exception: AttendanceException): "day" | "night" | null {
  if (!exception.shift?.startTime) return null;
  return new Date(exception.shift.startTime).getHours() >= 18 ? "night" : "day";
}

function validShift(value: string | null): ExceptionShiftFilter {
  return value === "day" || value === "night" || value === "all" ? value : "all";
}

function localDateKey(value: string): string | null {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export default function AttendanceExceptionsPage() {
  const { token, user } = useAuth();
  const canCreate = Boolean(user && hasCapability(user, "/attendance", "create"));
  const canApprove = Boolean(user && hasCapability(user, "/attendance", "approve"));
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const requestIdRef = useRef(0);
  const [items, setItems] = useState<AttendanceException[]>([]);
  const [analytics, setAnalytics] = useState<AttendanceExceptionAnalytics | null>(null);
  const [exportReadiness, setExportReadiness] = useState<{ status: string; openExceptions: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [statusFilter, setStatusFilter] = useState(searchParams.get("status") ?? "OPEN");
  const [severityFilter, setSeverityFilter] = useState(searchParams.get("severity") ?? "");
  const [siteFilter, setSiteFilter] = useState(searchParams.get("siteId") ?? "");
  const [shiftFilter, setShiftFilter] = useState<ExceptionShiftFilter>(() => validShift(searchParams.get("shiftType")));
  const [sites, setSites] = useState<{ id: string; name: string }[]>([]);
  const [actingId, setActingId] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [obNumbers, setObNumbers] = useState<Record<string, string>>({});
  const [punchTimes, setPunchTimes] = useState<Record<string, { clockIn?: string; clockOut?: string; approveOt?: boolean }>>({});
  const [openActionsId, setOpenActionsId] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [pinPreview, setPinPreview] = useState<AttendanceException | null>(null);
  const periodStart = searchParams.get("start") ?? undefined;
  const periodEnd = searchParams.get("end") ?? undefined;

  useEffect(() => {
    const next = new URLSearchParams(searchParams.toString());
    statusFilter === "OPEN" ? next.delete("status") : next.set("status", statusFilter);
    severityFilter ? next.set("severity", severityFilter) : next.delete("severity");
    siteFilter ? next.set("siteId", siteFilter) : next.delete("siteId");
    shiftFilter === "all" ? next.delete("shiftType") : next.set("shiftType", shiftFilter);
    if (next.toString() !== searchParams.toString()) router.replace(`${pathname}?${next}`, { scroll: false });
  }, [pathname, router, searchParams, severityFilter, shiftFilter, siteFilter, statusFilter]);

  useEffect(() => {
    if (!token || !canApprove) return;
    let cancelled = false;
    authFetch("/sites?limit=200", token)
      .then(async (response) => {
        if (!response.ok) throw new Error("Unable to load sites");
        return response.json();
      })
      .then((body) => {
        if (!cancelled) setSites((body.data ?? []).map((site: { id: string; name: string }) => ({ id: site.id, name: site.name })));
      })
      .catch(() => {
        if (!cancelled) setSites([]);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const refresh = useCallback(async () => {
    if (!token || !canCreate) return;
    const requestId = ++requestIdRef.current;
    setError("");
    try {
      // Listing reconciles covered/approved shifts first. Load the summary only
      // after that cleanup so the cards and counts always describe the same state.
      const listResult = await listAttendanceExceptions(token, {
        status: statusFilter === "all" ? undefined : statusFilter,
        severity: severityFilter || undefined,
        siteId: siteFilter || undefined,
        periodStart,
        periodEnd,
        limit: 100,
      });
      const [analyticsResult, readiness] = await Promise.all([
        getExceptionAnalytics(token, { periodStart, periodEnd }),
        getExportReadiness(token),
      ]);
      if (requestId !== requestIdRef.current) return;
      setItems(listResult.items);
      setAnalytics(analyticsResult);
      setExportReadiness(readiness);
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      setError(err instanceof Error ? err.message : "Unable to load attendance issues");
      setItems([]);
    }
  }, [periodEnd, periodStart, severityFilter, siteFilter, statusFilter, token]);

  useEffect(() => {
    if (!token) return;
    setLoading(true);
    refresh().finally(() => setLoading(false));
  }, [refresh, token]);

  const handleReview = async (exception: AttendanceException, action: AttendanceExceptionAction) => {
    if (!token) return;
    setActingId(exception.id);
    setError("");
    setSuccess("");
    try {
      const p = punchTimes[exception.id];
      const extra: { resolvedClockIn?: string; resolvedClockOut?: string; overtimeApproved?: boolean } = {};
      if ((action === "resolve" || action === "approve") && exception.shift?.startTime) {
        const baseDate = localDateKey(exception.shift.startTime);
        if (baseDate && p?.clockIn) {
          extra.resolvedClockIn = new Date(`${baseDate}T${p.clockIn}:00`).toISOString();
        }
        if (p?.clockOut) {
          const baseEndDate = exception.shift.endTime ? localDateKey(exception.shift.endTime) : baseDate;
          if (baseEndDate) extra.resolvedClockOut = new Date(`${baseEndDate}T${p.clockOut}:00`).toISOString();
        }
        if (p?.approveOt !== undefined) {
          extra.overtimeApproved = p.approveOt;
        }
      }
      await reviewAttendanceException(
        token,
        exception.id,
        action,
        notes[exception.id]?.trim() || undefined,
        obNumbers[exception.id]?.trim() || undefined,
        Object.keys(extra).length > 0 ? extra : undefined
      );
      const actionCopy = ATTENDANCE_EXCEPTION_ACTIONS.find((item) => item.action === action)?.label ?? "Attendance issue updated";
      setSuccess(`${actionCopy}: ${attendanceExceptionCopy(exception.exceptionType).title}.`);
      setOpenActionsId(null);
      setNotes((current) => ({ ...current, [exception.id]: "" }));
      setObNumbers((current) => ({ ...current, [exception.id]: "" }));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to update this attendance issue");
    } finally {
      setActingId(null);
    }
  };

  const handleManualOverride = async (exception: AttendanceException) => {
    if (!token) return;
    const ob = obNumbers[exception.id]?.trim();
    if (!ob) {
      setError("Please enter an Occurrence Book (OB) number to manually override and approve attendance.");
      return;
    }
    setActingId(exception.id);
    setError("");
    setSuccess("");
    try {
      await reviewAttendanceException(
        token,
        exception.id,
        "approve",
        notes[exception.id]?.trim() || undefined,
        ob
      );
      setSuccess(`Attendance exception overridden and approved under OB ${ob}.`);
      setOpenActionsId(null);
      setNotes((curr) => ({ ...curr, [exception.id]: "" }));
      setObNumbers((curr) => ({ ...curr, [exception.id]: "" }));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to override attendance issue");
    } finally {
      setActingId(null);
    }
  };

  const handleDetect = async () => {
    if (!token) return;
    setDetecting(true);
    setError("");
    setSuccess("");
    try {
      const result = await detectAttendanceExceptions(token, siteFilter ? { siteId: siteFilter } : undefined);
      setSuccess(attendanceExceptionScanCopy(result));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to scan for attendance issues");
    } finally {
      setDetecting(false);
    }
  };

  const filteredItems = useMemo(() => {
    if (shiftFilter === "all") return items;
    return items.filter((exception) => {
      const shift = exceptionShiftType(exception);
      return !shift || shift === shiftFilter;
    });
  }, [items, shiftFilter]);

  useEffect(() => {
    if (loading || typeof window === "undefined" || !window.location.hash) return;
    const targetId = decodeURIComponent(window.location.hash.slice(1));
    if (!targetId.startsWith("attendance-issue-")) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [filteredItems.length, loading]);

  const summary = analytics;
  const overviewParams = new URLSearchParams();
  if (periodStart) overviewParams.set("start", periodStart);
  if (periodEnd) overviewParams.set("end", periodEnd);
  overviewParams.set("shiftType", shiftFilter);

  return (
    <PageShell width="default" className="animate-fade-in">
      <Link href={`/attendance?view=attention&${overviewParams}`} className="inline-flex items-center text-xs font-medium text-security-navy-600 hover:text-security-navy-900">
        ← Back to attendance overview
      </Link>

      <PageHeader
        title="Attendance issues"
        description="Review missing clock events, late arrivals, and other attendance items before exporting hours to Sage."
        actions={canCreate ? (
          <Button variant="secondary" loading={detecting} onClick={() => void handleDetect()}>
            Scan for new issues
          </Button>
        ) : undefined}
      />

      {exportReadiness && exportReadiness.status !== "READY" && (
        <AlertBanner variant="warning">
          Attendance review is recommended before locking an external payroll export batch
          {exportReadiness.openExceptions > 0 ? ` · ${exportReadiness.openExceptions} open issue${exportReadiness.openExceptions === 1 ? "" : "s"}` : ""}.
        </AlertBanner>
      )}
      {error && (
        <AlertBanner variant="error" title="Attendance issues could not be updated">
          <span>{error}</span>{" "}
          <button type="button" className="min-h-11 font-semibold underline" onClick={() => void refresh()}>Try again</button>
        </AlertBanner>
      )}
      {success && <AlertBanner variant="success" aria-live="polite">{success}</AlertBanner>}

      {summary && (
        <KpiStrip
          ariaLabel="Attendance issue summary"
          items={[
            { label: "Open issues", value: summary.openCount ?? 0, tone: (summary.openCount ?? 0) > 0 ? "warning" : "default" },
            { label: "Issues this period", value: summary.total },
            { label: "Absence rate", value: `${summary.absenteePercentage}%` },
            { label: "Attendance complete", value: `${summary.completionRate ?? 100}%`, tone: "success" },
          ]}
        />
      )}

      <Toolbar className="sticky top-0 z-20 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Status">
          <Select density="compact" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            <option value="OPEN">Open</option><option value="UNDER_REVIEW">Follow up later</option><option value="all">All statuses</option><option value="RESOLVED">Resolved</option><option value="APPROVED">Confirmed</option><option value="REJECTED">Dismissed</option>
          </Select>
        </Field>
        <Field label="Priority">
          <Select density="compact" value={severityFilter} onChange={(event) => setSeverityFilter(event.target.value)}>
            <option value="">All priorities</option><option value="CRITICAL">Critical</option><option value="MEDIUM">Medium</option><option value="LOW">Low</option>
          </Select>
        </Field>
        <Field label="Site">
          <Select density="compact" value={siteFilter} onChange={(event) => setSiteFilter(event.target.value)}>
            <option value="">All sites</option>{sites.map((site) => <option key={site.id} value={site.id}>{site.name}</option>)}
          </Select>
        </Field>
        <Field label="Shift">
          <Select density="compact" value={shiftFilter} onChange={(event) => setShiftFilter(validShift(event.target.value))}>
            <option value="all">All shifts</option><option value="day">Day shift</option><option value="night">Night shift</option>
          </Select>
        </Field>
      </Toolbar>

      {loading ? (
        <div className="space-y-3" aria-label="Loading attendance issues">
          {[1, 2, 3].map((item) => <SkeletonBlock key={item} className="h-36 w-full" />)}
        </div>
      ) : (
        <div className="space-y-3">
          {filteredItems.map((exception) => {
            const copy = attendanceExceptionCopy(exception.exceptionType);
            const shift = exceptionShiftType(exception);
            const actionsOpen = openActionsId === exception.id;
            const workDate = exception.shift?.startTime ? localDateKey(exception.shift.startTime) : null;
            const reviewStart = periodStart ?? workDate;
            const reviewEnd = periodEnd ?? workDate;
            const returnQuery = searchParams.toString();
            const returnTo = `${pathname}${returnQuery ? `?${returnQuery}` : ""}#attendance-issue-${exception.id}`;
            const reviewHref = exception.site && reviewStart && reviewEnd
              ? attendanceIssueReviewHref({
                  siteId: exception.site.id,
                  start: reviewStart,
                  end: reviewEnd,
                  shiftType: shift ?? "all",
                  shiftId: exception.shift?.id,
                  employeeId: exception.employee?.id,
                  workDate: workDate ?? undefined,
                  returnTo,
                })
              : null;
            return (
              <article id={`attendance-issue-${exception.id}`} key={exception.id} className="card-dashboard scroll-mt-24 p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <h2 className="font-semibold text-security-navy-900">{copy.title}</h2>
                    <p className="mt-1 text-sm text-security-navy-600">{copy.description}</p>
                    <p className="mt-2 text-sm font-medium text-security-navy-900">
                      {exception.employee ? `${exception.employee.firstName} ${exception.employee.lastName}` : "Unknown guard"}
                      {exception.site ? ` · ${exception.site.name}` : ""}{shift ? ` · ${shift} shift` : ""}
                    </p>
                    {exception.shift && <p className="mt-1 text-xs text-security-navy-500">{new Date(exception.shift.startTime).toLocaleString()} – {new Date(exception.shift.endTime).toLocaleTimeString()}</p>}
                    {exception.reviewNote && <p className="mt-2 rounded-lg bg-security-navy-50 px-3 py-2 text-sm text-security-navy-700">Previous note: {exception.reviewNote}</p>}

                    {exception.attendance && (exception.exceptionType === "OUTSIDE_GEOFENCE" || exception.attendance.validationStatus === "REJECTED_GEOFENCE") && (
                      <div className="mt-2.5 rounded-lg border border-red-200 bg-red-50/70 p-3 text-xs text-red-900">
                        <div className="flex flex-wrap items-center gap-2 font-medium">
                          <span className="inline-flex items-center rounded bg-red-100 px-1.5 py-0.5 font-bold text-red-800">
                            Geofence Rejection
                          </span>
                          {exception.attendance.distanceMeters != null && (
                            <span>
                              Distance: <strong>{exception.attendance.distanceMeters}m</strong> (Allowed: {exception.attendance.geofenceRadiusMeters ?? "—"}m)
                            </span>
                          )}
                        </div>
                        {exception.attendance.rejectionReason && (
                          <p className="mt-1 text-red-700">
                            Reason: {exception.attendance.rejectionReason}
                          </p>
                        )}
                        {exception.attendance.submissionLat != null && exception.attendance.submissionLon != null && (
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-security-navy-500">
                            <span>
                              Submitted GPS: {exception.attendance.submissionLat.toFixed(5)}, {exception.attendance.submissionLon.toFixed(5)}
                              {exception.attendance.whatsappNumber ? ` · Phone: ${exception.attendance.whatsappNumber}` : ""}
                            </span>
                            <button
                              type="button"
                              onClick={() => setPinPreview(exception)}
                              className="inline-flex items-center gap-1 rounded border border-red-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-red-700 hover:bg-red-50"
                            >
                              📍 View Pin on Map
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <Badge variant={exception.severity === "CRITICAL" ? "error" : "warning"}>{exception.severity}</Badge>
                    <Badge variant="neutral">{exception.status.replace(/_/g, " ")}</Badge>
                  </div>
                </div>

                {canApprove && ["OPEN", "UNDER_REVIEW"].includes(exception.status) && (
                  <div className="mt-4 border-t border-security-navy-100 pt-3">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      {reviewHref && (
                        <Link href={reviewHref} className="btn-amber min-h-11 w-full sm:w-auto">
                          Review &amp; fix attendance
                          <span aria-hidden="true">→</span>
                        </Link>
                      )}
                      <button
                        type="button"
                        className={`${reviewHref ? "btn-secondary" : "btn-primary"} min-h-11 w-full sm:w-auto`}
                        onClick={() => setOpenActionsId(actionsOpen ? null : exception.id)}
                        aria-expanded={actionsOpen}
                        aria-controls={`attendance-outcomes-${exception.id}`}
                      >
                        {actionsOpen ? "Hide outcomes" : "Record outcome"}
                      </button>
                    </div>
                    {reviewHref && (
                      <p className="mt-2 text-xs text-security-navy-500">
                        Opens the exact site-timesheet row so you can correct the guard, shift, clock times, status, or notes before recording the outcome.
                      </p>
                    )}
                    {actionsOpen && (
                      <div id={`attendance-outcomes-${exception.id}`} className="mt-3 rounded-security-lg border border-security-navy-100 bg-security-navy-50 p-4">
                        <div className="grid gap-3 sm:grid-cols-2">
                          <label className="block text-sm font-medium text-security-navy-700">
                            Supervisor note <span className="font-normal text-security-navy-500">(optional)</span>
                            <textarea
                              rows={2}
                              value={notes[exception.id] ?? ""}
                              onChange={(event) => setNotes((current) => ({ ...current, [exception.id]: event.target.value }))}
                              className="input-modern mt-1 w-full"
                              placeholder="Add context for the audit trail"
                            />
                          </label>
                          <label className="block text-sm font-medium text-security-navy-700">
                            Occurrence Book (OB) Number <span className="font-normal text-security-navy-500">(for manual override)</span>
                            <input
                              type="text"
                              value={obNumbers[exception.id] ?? ""}
                              onChange={(event) => setObNumbers((current) => ({ ...current, [exception.id]: event.target.value }))}
                              className="input-modern mt-1 w-full"
                              placeholder="e.g. OB 42/2026"
                            />
                          </label>
                        </div>

                        {(exception.exceptionType === "MISSED_CLOCK_OUT" || exception.exceptionType === "MISSED_CLOCK_IN") && (
                          <div className="mt-3 rounded-lg border border-security-navy-200 bg-white p-3">
                            <p className="text-xs font-semibold text-security-navy-900">
                              Resolve Missing Punch (Preserves Immutable Raw Punch)
                            </p>
                            <p className="mt-0.5 text-[11px] text-security-navy-500">
                              Enter verified clock times before clicking &ldquo;Attendance corrected&rdquo; or &ldquo;Confirm issue&rdquo; to recalculate payable buckets.
                            </p>
                            <div className="mt-2 grid gap-2 sm:grid-cols-3 items-center">
                              {exception.exceptionType === "MISSED_CLOCK_IN" && (
                                <label className="text-xs text-security-navy-700">
                                  Verified Clock-In (HH:mm)
                                  <input
                                    type="time"
                                    value={punchTimes[exception.id]?.clockIn ?? ""}
                                    onChange={(e) =>
                                      setPunchTimes((cur) => ({
                                        ...cur,
                                        [exception.id]: { ...cur[exception.id], clockIn: e.target.value },
                                      }))
                                    }
                                    className="input-modern mt-1 w-full"
                                  />
                                </label>
                              )}
                              <label className="text-xs text-security-navy-700">
                                Verified Clock-Out (HH:mm)
                                <input
                                  type="time"
                                  value={punchTimes[exception.id]?.clockOut ?? ""}
                                  onChange={(e) =>
                                    setPunchTimes((cur) => ({
                                      ...cur,
                                      [exception.id]: { ...cur[exception.id], clockOut: e.target.value },
                                    }))
                                  }
                                  className="input-modern mt-1 w-full"
                                />
                              </label>
                              <label className="flex items-center gap-2 text-xs text-security-navy-800 pt-4 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={Boolean(punchTimes[exception.id]?.approveOt)}
                                  onChange={(e) =>
                                    setPunchTimes((cur) => ({
                                      ...cur,
                                      [exception.id]: { ...cur[exception.id], approveOt: e.target.checked },
                                    }))
                                  }
                                  className="rounded border-security-navy-300"
                                />
                                Approve extra OT
                              </label>
                            </div>
                          </div>
                        )}

                        {Boolean(obNumbers[exception.id]?.trim() || exception.exceptionType === "OUTSIDE_GEOFENCE" || exception.attendance?.validationStatus === "REJECTED_GEOFENCE") && (
                          <div className="mt-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50/70 p-3">
                            <div className="text-xs text-amber-900">
                              <p className="font-semibold">Supervisor Manual Override</p>
                              <p className="text-amber-700">Authorize and approve this attendance with an OB entry in the occurrence book.</p>
                            </div>
                            <button
                              type="button"
                              disabled={actingId === exception.id}
                              onClick={() => void handleManualOverride(exception)}
                              className="btn-amber shrink-0 text-xs px-3 py-2 min-h-9 font-semibold"
                            >
                              {actingId === exception.id ? "Overriding…" : "⚡ Override with OB"}
                            </button>
                          </div>
                        )}

                        <div className="mt-4">
                          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-security-navy-500">
                            Select standard outcome
                          </p>
                          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
                            {ATTENDANCE_EXCEPTION_ACTIONS.map((action) => {
                              const layoutClass = action.action === "reject"
                                ? "sm:col-span-2 lg:col-span-3"
                                : action.action === "under_review"
                                  ? "lg:col-span-3"
                                  : "lg:col-span-2";

                              return (
                                <button
                                  key={action.action}
                                  type="button"
                                  disabled={actingId === exception.id}
                                  onClick={() => void handleReview(exception, action.action)}
                                  className={`${action.danger ? "btn-destructive" : action.action === "approve" ? "btn-primary" : "btn-secondary"} ${layoutClass} min-h-[5.5rem] w-full flex-col items-start justify-start gap-1 whitespace-normal px-4 py-3 text-left leading-normal`}
                                  title={action.description}
                                >
                                  <span className="block text-sm font-semibold leading-5">{action.label}</span>
                                  <span className="block text-xs font-normal leading-5 opacity-80">{action.description}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {!loading && filteredItems.length === 0 && (
        <EmptyState
          title="No attendance issues match these filters"
          description="Try another filter, or scan for new issues if attendance has recently changed."
          action={canCreate ? <Button variant="secondary" loading={detecting} onClick={() => void handleDetect()}>Scan for issues</Button> : undefined}
        />
      )}

      {pinPreview?.attendance?.submissionLat != null && pinPreview.attendance.submissionLon != null && (
        <Modal
          open={true}
          onClose={() => setPinPreview(null)}
          title="Clock-In GPS Location"
          description={`${
            pinPreview.employee ? `${pinPreview.employee.firstName} ${pinPreview.employee.lastName}` : "Guard"
          }${pinPreview.site ? ` · ${pinPreview.site.name}` : ""}${
            pinPreview.attendance.distanceMeters != null ? ` · ${pinPreview.attendance.distanceMeters}m from site` : ""
          }`}
          size="lg"
        >
          <AttendanceClockInMap
            heightClassName="h-[360px]"
            sites={[
              {
                siteId: pinPreview.site?.id ?? "exc-site",
                siteName: pinPreview.site?.name ?? "Site",
                supervisorName: null,
                latitude: null,
                longitude: null,
                geofenceRadiusMeters: pinPreview.attendance.geofenceRadiusMeters ?? null,
                totalScheduled: 1,
                totalClockedIn: 1,
                totalClockedOut: 0,
                totalMissing: 0,
                totalExceptions: 1,
                guards: [
                  {
                    shiftId: pinPreview.shift?.id ?? pinPreview.id,
                    attendanceId: pinPreview.attendance.id,
                    employeeId: pinPreview.employee?.id ?? "",
                    guardName: pinPreview.employee
                      ? `${pinPreview.employee.firstName} ${pinPreview.employee.lastName}`
                      : "Guard",
                    guardPhone: pinPreview.attendance.whatsappNumber ?? null,
                    shiftType: "day",
                    scheduledStartTime: "",
                    scheduledEndTime: "",
                    clockInTime: pinPreview.shift?.startTime
                      ? new Date(pinPreview.shift.startTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                      : "Submission",
                    clockOutTime: null,
                    hoursWorked: null,
                    overtimeHours: null,
                    status: "requires_review",
                    late: false,
                    earlyDeparture: false,
                    minutesLate: null,
                    minutesEarly: null,
                    manuallyAdjusted: false,
                    captureMethod: "whatsapp",
                    needsAction: true,
                    clockInLat: pinPreview.attendance.submissionLat,
                    clockInLng: pinPreview.attendance.submissionLon,
                    distanceMeters: pinPreview.attendance.distanceMeters ?? null,
                    withinGeofence: false,
                    validationStatus: pinPreview.attendance.validationStatus ?? "REJECTED_GEOFENCE",
                  },
                ],
              },
            ]}
          />
        </Modal>
      )}
    </PageShell>
  );
}
