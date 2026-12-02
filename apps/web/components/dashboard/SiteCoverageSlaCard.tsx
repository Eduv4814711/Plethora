"use client";

import type { DashboardSlaCoverage } from "@/lib/today-work-list-utils";
import { clsx } from "clsx";

interface SiteCoverageSlaCardProps {
  slaCoverage?: DashboardSlaCoverage | null;
  compact?: boolean;
}

export function SiteCoverageSlaCard({ slaCoverage, compact = false }: SiteCoverageSlaCardProps) {
  const contracted = slaCoverage?.contractedPostHours ?? 0;
  const actual = slaCoverage?.verifiedActualHours ?? 0;
  const variancePct = slaCoverage?.coverageVariancePercent ?? null;
  const varianceHours = slaCoverage?.varianceHours ?? 0;
  const sites = (slaCoverage?.bySite ?? []).filter(
    (s) => s.contractedPostHours > 0 || s.verifiedActualHours > 0
  );

  const badgeClass =
    variancePct === null
      ? "bg-security-navy-100 text-security-navy-600"
      : variancePct >= 98
        ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
        : variancePct >= 85
          ? "bg-amber-50 text-amber-800 border border-amber-200"
          : "bg-red-50 text-red-700 border border-red-200";

  return (
    <section
      aria-label="Site SLA coverage hours"
      className="rounded-2xl border border-security-navy-100 bg-white p-5 shadow-security-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-display text-sm font-semibold text-security-navy-950">
            Site Coverage &amp; SLA Hours
          </h2>
          <p className="mt-0.5 text-xs text-security-navy-500">
            Contracted post hours vs. approved &amp; verified actual hours (exceptions excluded).
          </p>
        </div>
        <span className={clsx("inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold", badgeClass)}>
          {variancePct === null ? "No contracted posts" : `${variancePct.toFixed(1)}% Coverage`}
        </span>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-security-navy-100 bg-security-navy-50/50 p-3">
          <p className="text-[11px] font-medium uppercase tracking-wider text-security-navy-500">
            Contracted Post Hours
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-security-navy-950">
            {contracted.toLocaleString(undefined, { maximumFractionDigits: 1 })}h
          </p>
          <p className="mt-0.5 text-[11px] text-security-navy-500">Required posts × shift hrs × days</p>
        </div>

        <div className="rounded-xl border border-security-navy-100 bg-emerald-50/40 p-3">
          <p className="text-[11px] font-medium uppercase tracking-wider text-emerald-700">
            Verified Actual Hours
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-emerald-800">
            {actual.toLocaleString(undefined, { maximumFractionDigits: 1 })}h
          </p>
          <p className="mt-0.5 text-[11px] text-emerald-700/80">Approved timesheets &amp; verified shifts only</p>
        </div>

        <div className="rounded-xl border border-security-navy-100 bg-white p-3">
          <p className="text-[11px] font-medium uppercase tracking-wider text-security-navy-500">
            Coverage Variance
          </p>
          <p
            className={clsx(
              "mt-1 font-display text-xl font-bold tabular-nums",
              variancePct === null
                ? "text-security-navy-700"
                : variancePct >= 98
                  ? "text-emerald-700"
                  : variancePct >= 85
                    ? "text-amber-700"
                    : "text-red-700"
            )}
          >
            {variancePct === null ? "—" : `${variancePct.toFixed(1)}%`}
          </p>
          <p className="mt-0.5 text-[11px] text-security-navy-500">
            {varianceHours >= 0 ? `+${varianceHours.toFixed(1)}h` : `${varianceHours.toFixed(1)}h`} vs. contracted
          </p>
        </div>
      </div>

      {!compact && sites.length > 0 && (
        <div className="mt-4 overflow-x-auto rounded-lg border border-security-navy-100">
          <table className="min-w-full divide-y divide-security-navy-100 text-xs">
            <thead className="bg-security-navy-50 text-security-navy-600">
              <tr>
                <th className="px-3 py-2 text-left font-semibold">Site</th>
                <th className="px-3 py-2 text-right font-semibold">Contracted (h)</th>
                <th className="px-3 py-2 text-right font-semibold">Verified Actual (h)</th>
                <th className="px-3 py-2 text-right font-semibold">Coverage %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-security-navy-100 bg-white">
              {sites.slice(0, 8).map((s) => (
                <tr key={s.siteId}>
                  <td className="px-3 py-2 font-medium text-security-navy-900">{s.siteName}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">{s.contractedPostHours.toFixed(1)}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">{s.verifiedActualHours.toFixed(1)}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                    {s.coverageVariancePercent === null ? "—" : `${s.coverageVariancePercent.toFixed(1)}%`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
