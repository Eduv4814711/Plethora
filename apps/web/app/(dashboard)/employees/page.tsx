"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { authFetch, downloadPrivateFile } from "@/lib/api";
import { listDocuments, uploadDocument, type ManagedDocument } from "@/lib/msr-api";
import { canManageEmployeeDetails, hasCapability } from "@/lib/permissions";
import { DateInput } from "@/components/date-input";
import { AlertBanner, Button, EmptyState, Modal, PageHeader, PageShell, SearchInput, StatusBadge, Tabs, Toolbar, useConfirmDialog } from "@/components/ui";
import { clsx } from "clsx";
import { EmployeeDocumentsSection } from "@/components/employees/EmployeeDocumentsSection";

/**
 * Mirrors the server's allow-list in apps/api/src/modules/documents/documents.routes.ts.
 * Checking here too turns a 400 round-trip into an immediate message; the server
 * stays the authority (it also verifies magic bytes, which the browser cannot).
 */
const DOCUMENT_MIME_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/csv",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
];
const DOCUMENT_ACCEPT = ".pdf,.doc,.docx,.xls,.xlsx,.txt,.csv,.jpg,.jpeg,.png,.gif,.webp";
const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const SA_MAJOR_BANKS = [
  "ABSA",
  "Capitec",
  "FNB",
  "Investec",
  "Nedbank",
  "Standard Bank",
  "African Bank",
  "TymeBank",
];

interface Employee {
  id: string;
  employeeNumber: string;
  firstName: string;
  lastName: string;
  idNumber?: string | null;
  phone?: string | null;
  status: string;
  externalPayrollCode?: string | null;
  groupId?: string | null;
  group?: { id: string; name: string } | null;
  currentSite: string | null;
  currentPost: string | null;
  assignedSites?: string[];
  employeeType?: string | null;
  dateOfBirth?: string | null;
  gender?: string | null;
  maritalStatus?: string | null;
  email?: string | null;
  physicalAddress?: string | null;
  postalAddress?: string | null;
  postalCode?: string | null;
  taxNumber?: string | null;
  bankName?: string | null;
  bankAccountNumber?: string | null;
  bankBranchCode?: string | null;
  commencementDate?: string | null;
  occupation?: string | null;
  placeOfWork?: string | null;
  ordinaryHours?: string | null;
  ordinaryDays?: string | null;
  leaveEntitlement?: string | null;
  noticePeriod?: string | null;
  previousService?: string | null;
  psiraRegistrationNumber?: string | null;
  psiraRegistrationExpiry?: string | null;
  psiraGrade?: string | null;
  securityServiceType?: string | null;
  nextOfKin1Name?: string | null;
  nextOfKin1Phone?: string | null;
  nextOfKin2Name?: string | null;
  nextOfKin2Phone?: string | null;
  nextOfKin3Name?: string | null;
  nextOfKin3Phone?: string | null;
  residedOutsideSA?: boolean | null;
  militaryPoliceService?: boolean | null;
  criminalInvestigation?: boolean | null;
  mentallyUnstable?: boolean | null;
  trainingCompleted?: boolean | null;
}

const statusColors: Record<string, string> = {
  applicant: "badge-neutral",
  hired: "badge-neutral",
  training: "badge-warning",
  active: "badge-success",
  reliever: "badge-success",
  suspended: "badge-error",
  offboarded: "badge-neutral opacity-75",
};

const VALID_TRANSITIONS: Record<string, string[]> = {
  applicant: ["hired"],
  hired: ["training", "offboarded"],
  training: ["active", "reliever", "offboarded"],
  active: ["suspended", "reliever", "offboarded"],
  reliever: ["active", "suspended", "offboarded"],
  suspended: ["active", "reliever", "offboarded"],
  offboarded: [],
};

/** Bucket key for team members with no group or an unknown/deleted group id */
const TEAM_UNASSIGNED_FOLDER_KEY = "__unassigned__";

export default function EmployeesPage() {
  const { token, user } = useAuth();
  const canCreateEmployees = user ? hasCapability(user, "/employees", "create") : false;
  const canDeleteEmployees = user ? hasCapability(user, "/employees", "delete") : false;
  const canEditEmployeeDetails = user ? canManageEmployeeDetails(user) : false;
  const searchParams = useSearchParams();
  const searchQuery = searchParams.get("q") ?? "";
  const defaultCompanyName = (user as { company?: { name: string } } | null)?.company?.name ?? "";
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [showManageGroups, setShowManageGroups] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [statusChangeId, setStatusChangeId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [expandedFolderIds, setExpandedFolderIds] = useState<Set<string>>(() => new Set());

  const groupSections = useMemo(() => {
    const validIds = new Set(groups.map((g) => g.id));
    const byKey = new Map<string, Employee[]>();
    for (const emp of employees) {
      const rawId = emp.group?.id ?? emp.groupId ?? null;
      const key =
        rawId && validIds.has(rawId) ? rawId : TEAM_UNASSIGNED_FOLDER_KEY;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key)!.push(emp);
    }
    const sorted = [...groups].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    );
    const sections = sorted.map((g) => ({
      key: g.id,
      name: g.name,
      employees: byKey.get(g.id) ?? [],
    }));
    const unassigned = byKey.get(TEAM_UNASSIGNED_FOLDER_KEY);
    if (unassigned && unassigned.length > 0) {
      sections.push({
        key: TEAM_UNASSIGNED_FOLDER_KEY,
        name: "Unassigned",
        employees: unassigned,
      });
    }
    return sections;
  }, [employees, groups]);

  const fetchEmployees = async () => {
    if (!token) return;
    const pageSize = 100;
    const baseParams = new URLSearchParams();
    if (statusFilter !== "all") baseParams.set("status", statusFilter);
    if (searchQuery.trim().length >= 2) baseParams.set("q", searchQuery.trim());

    try {
      const all: Employee[] = [];
      let offset = 0;
      let total = Number.POSITIVE_INFINITY;

      while (all.length < total) {
        const params = new URLSearchParams(baseParams);
        params.set("limit", String(pageSize));
        params.set("offset", String(offset));
        const res = await authFetch(`/employees?${params.toString()}`, token);
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(
            (body as { message?: string; error?: string }).message ||
              (body as { error?: string }).error ||
              "Unable to load team members"
          );
        }
        const payload = await res.json();
        const page = Array.isArray(payload?.data) ? payload.data : [];
        total = Number(payload?.total ?? page.length);
        all.push(...page);
        if (page.length < pageSize) break;
        offset += pageSize;
      }

      setEmployees(all);
    } catch (err) {
      console.error(err);
      setEmployees([]);
      setFetchError(
        err instanceof Error ? err.message : "Unable to load team members. Check the connection and try again."
      );
    }
  };

  const fetchGroups = async () => {
    if (!token) return;
    try {
      const response = await authFetch("/employee-groups", token);
      const data = await response.json();
      setGroups(data.data || []);
    } catch (err) {
      console.error(err);
      setFetchError("Unable to load team groups. Check the connection and try again.");
    }
  };

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setLoading(true);
    setFetchError(null);
    Promise.all([fetchEmployees(), fetchGroups()]).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [token, statusFilter, searchQuery]);

  if (loading) {
    return (
      <div className="animate-pulse grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
        {[1, 2, 3, 4, 5, 6].map((i) => (
          <div key={i} className="h-44 bg-white border-2 border-security-navy-100 rounded-[10px]" />
        ))}
      </div>
    );
  }

  return (
    <PageShell>
      <PageHeader
        title="Team"
        description={
          searchQuery.trim().length >= 2
            ? `Add employees, keep their details up to date, and organise them into groups. Filtered by "${searchQuery}".`
            : "Add employees, keep their details up to date, and organise them into groups."
        }
        actions={
          <>
            {searchQuery.trim().length >= 2 && (
              <Link href="/employees" className="btn-secondary">
                Clear search
              </Link>
            )}
            <Link
              href="/employees/compliance"
              className="btn-secondary flex items-center gap-2 text-security-emerald-800 border-security-emerald-300 bg-security-emerald-50/50 hover:bg-security-emerald-100/60"
            >
              Compliance Report
            </Link>
            <Link href="/employees/leave" className="btn-secondary flex items-center gap-2">
              Leave
            </Link>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setShowManageGroups(!showManageGroups)}
            >
              {showManageGroups ? "Hide groups" : "Manage groups"}
            </Button>
            <Button
              type="button"
              variant={showForm ? "secondary" : "primary"}
              onClick={() => {
                if (!canCreateEmployees) return;
                setShowForm(!showForm);
              }}
              disabled={!canCreateEmployees}
              title={
                canCreateEmployees
                  ? undefined
                  : "Team or Payroll create access is required to add team members"
              }
            >
              {showForm ? "Cancel" : "Add team member"}
            </Button>
          </>
        }
      />

      {fetchError && <AlertBanner variant="error">{fetchError}</AlertBanner>}

      <Toolbar>
        <span className="text-xs font-semibold text-security-navy-600 shrink-0">
          Status filter
        </span>
        <div className="relative shrink-0 min-w-[min(100%,14rem)] sm:min-w-[15.5rem]">
          <label htmlFor="team-status-filter" className="sr-only">
            Filter team by employment status
          </label>
          <select
            id="team-status-filter"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className={clsx(
              "h-10 w-full min-w-[13.5rem] appearance-none rounded-security border border-security-navy-200 bg-white",
              "pl-3.5 pr-10 text-sm font-medium text-security-navy-900",
              "cursor-pointer transition-colors",
              "hover:border-security-navy-300",
              "focus:border-security-navy-500 focus:outline-none focus:ring-2 focus:ring-security-navy-200"
            )}
          >
            <option value="all">All statuses</option>
            <option value="applicant">Applicant</option>
            <option value="hired">Hired</option>
            <option value="training">Training</option>
            <option value="active">Active</option>
            <option value="reliever">Reliever</option>
            <option value="suspended">Suspended</option>
            <option value="offboarded">Offboarded</option>
          </select>
          <span
            className="pointer-events-none absolute inset-y-0 right-0 flex w-9 items-center justify-center text-security-navy-600"
            aria-hidden
          >
            <svg className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.25} d="M19 9l-7 7-7-7" />
            </svg>
          </span>
        </div>
      </Toolbar>

      {showForm && canCreateEmployees && (
        <EmployeeForm
          token={token!}
          defaultPlaceOfWork={defaultCompanyName}
          onSuccess={() => {
            setShowForm(false);
            fetchEmployees();
          }}
        />
      )}

      {editingId && canEditEmployeeDetails && (
        <EditModal
          employeeId={editingId}
          token={token!}
          defaultPlaceOfWork={defaultCompanyName}
          canDeleteEmployees={canDeleteEmployees}
          onClose={() => setEditingId(null)}
          onSuccess={() => {
            setEditingId(null);
            fetchEmployees();
          }}
        />
      )}

      {statusChangeId && canEditEmployeeDetails && (
        <StatusModal
          employee={employees.find((e) => e.id === statusChangeId)!}
          token={token!}
          onClose={() => setStatusChangeId(null)}
          onSuccess={() => {
            setStatusChangeId(null);
            fetchEmployees();
          }}
        />
      )}

      {showManageGroups && (
        <ManageGroupsSection
          groups={groups}
          token={token!}
          onRefresh={() => {
            fetchGroups();
            fetchEmployees();
          }}
        />
      )}

      {employees.length > 0 && (
        <div className="space-y-3">
          {groupSections.map((section) => {
            const isOpen = expandedFolderIds.has(section.key);
            return (
              <div
                key={section.key}
                className="rounded-[10px] border-2 border-security-navy-100 bg-white overflow-hidden shadow-security-card"
              >
                <button
                  type="button"
                  className="w-full flex items-center gap-3 px-4 py-3.5 text-left hover:bg-security-navy-50/90 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-black focus-visible:ring-offset-2"
                  aria-expanded={isOpen}
                  aria-controls={`team-folder-panel-${section.key}`}
                  id={`team-folder-trigger-${section.key}`}
                  onClick={() => {
                    setExpandedFolderIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(section.key)) next.delete(section.key);
                      else next.add(section.key);
                      return next;
                    });
                  }}
                >
                  <span className="shrink-0 text-security-navy-600" aria-hidden>
                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={1.75}
                        d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"
                      />
                    </svg>
                  </span>
                  <span className="flex-1 min-w-0 font-semibold text-security-navy-900 truncate">
                    {section.name}
                  </span>
                  <span className="shrink-0 text-sm text-security-navy-500 tabular-nums">
                    ({section.employees.length})
                  </span>
                  <svg
                    className={clsx(
                      "w-5 h-5 shrink-0 text-security-navy-500 transition-transform duration-200",
                      isOpen && "rotate-180"
                    )}
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </button>
                {isOpen && (
                  <div
                    id={`team-folder-panel-${section.key}`}
                    role="region"
                    aria-labelledby={`team-folder-trigger-${section.key}`}
                    className="border-t-2 border-security-navy-100 p-4 bg-wireframe-accent/40"
                  >
                    {section.employees.length === 0 ? (
                      <p className="text-sm text-security-navy-600 py-2 px-1">No members in this group.</p>
                    ) : (
                      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                        {section.employees.map((emp) => (
                          <EmployeeTeamCard
                            key={emp.id}
                            emp={emp}
                            expandedId={expandedId}
                            onToggleExpand={(id) =>
                              setExpandedId((prev) => (prev === id ? null : id))
                            }
                            canEditEmployeeDetails={canEditEmployeeDetails}
                            onEdit={canEditEmployeeDetails ? setEditingId : undefined}
                            onChangeStatus={canEditEmployeeDetails ? setStatusChangeId : undefined}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {employees.length === 0 && (
        <EmptyState
          title={
            statusFilter !== "all" || searchQuery.trim().length >= 2
              ? "No team members match your filters"
              : "No team members yet"
          }
          description={
            statusFilter !== "all" || searchQuery.trim().length >= 2
              ? "Try a different status or clear the search to see everyone."
              : "Add your first team member to start building rosters, tracking attendance, and preparing payroll."
          }
          action={
            statusFilter === "all" && searchQuery.trim().length < 2 ? (
              <Button
                type="button"
                onClick={() => {
                  if (!canCreateEmployees) return;
                  setShowForm(true);
                }}
                disabled={!canCreateEmployees}
                title={
                  canCreateEmployees
                    ? undefined
                    : "Team or Payroll create access is required to add team members"
                }
              >
                Add team member
              </Button>
            ) : undefined
          }
        />
      )}
    </PageShell>
  );
}

function toDateStr(d: string | Date | null | undefined): string {
  if (!d) return "";
  const x = typeof d === "string" ? d : d.toISOString?.().slice(0, 10);
  return x?.slice(0, 10) ?? "";
}

function EmployeeTeamCard({
  emp,
  expandedId,
  onToggleExpand,
  canEditEmployeeDetails,
  onEdit,
  onChangeStatus,
}: {
  emp: Employee;
  expandedId: string | null;
  onToggleExpand: (id: string) => void;
  canEditEmployeeDetails: boolean;
  onEdit?: (id: string) => void;
  onChangeStatus?: (id: string) => void;
}) {
  return (
    <div
      onClick={() => onToggleExpand(emp.id)}
      className={`card-elevated p-5 cursor-pointer ${
        expandedId === emp.id ? "ring-2 ring-offset-2 ring-black" : ""
      }`}
    >
      <div className="flex justify-between items-start gap-3">
        <div>
          <h3 className="text-lg font-bold text-security-navy-900 uppercase tracking-tight">
            {emp.firstName} {emp.lastName}
          </h3>
          <p className="text-xs uppercase tracking-wider text-security-navy-900 mt-1">
            ID: {emp.employeeNumber}
          </p>
          <p className="text-xs uppercase tracking-wider text-security-navy-900 mt-0.5">
            {(emp.employeeType === "general" ? "Office" : "Guard")}: {emp.group?.name ?? "—"}
          </p>
        </div>
        <span className={`shrink-0 uppercase ${statusColors[emp.status] ?? "badge-neutral"}`}>
          {emp.status}
        </span>
      </div>

      <div className="mt-4 p-4 rounded-[10px] bg-security-navy-100 border-2 border-security-navy-100">
        <div className="space-y-1.5 text-xs uppercase tracking-wider text-security-navy-900 font-medium">
          {emp.idNumber && <p>ID: {emp.idNumber}</p>}
          {emp.psiraRegistrationNumber && <p>PSIRA: {emp.psiraRegistrationNumber}</p>}
          {emp.phone && <p>PHONE: {emp.phone}</p>}
          {emp.externalPayrollCode && <p>SAGE CODE: {emp.externalPayrollCode}</p>}
          {(emp.employeeType ?? "security_officer") === "security_officer" && (
            <p>
              SITE: {emp.assignedSites && emp.assignedSites.length > 0 ? emp.assignedSites.join(", ") : "Not assigned"}
            </p>
          )}
          {!emp.idNumber && !emp.psiraRegistrationNumber && !emp.phone && !emp.externalPayrollCode && (
            <p className="text-security-navy-900/70">No details</p>
          )}
        </div>
      </div>

      {(emp.employeeType ?? "security_officer") === "security_officer" &&
        (!emp.assignedSites || emp.assignedSites.length === 0) &&
        ["active", "training", "hired", "reliever"].includes(emp.status) && (
          <div
            className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[10px] border-2 border-security-navy-100 bg-security-navy-50 px-3 py-2 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="uppercase tracking-wider text-security-navy-900">Next step: assign this guard to a site</span>
            <Link href="/sites" className="font-bold uppercase tracking-wider text-security-navy-900 underline">
              Go to Sites
            </Link>
          </div>
        )}

      {expandedId === emp.id && (
        <div className="mt-4 pt-4 border-t-2 border-security-navy-100 space-y-3 text-sm">
          {emp.email && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Email</span><br />{emp.email}</p>
          )}
          {emp.dateOfBirth && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">DOB</span><br />{toDateStr(emp.dateOfBirth)}</p>
          )}
          {emp.gender && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Gender</span><br />{emp.gender === "M" ? "Male" : "Female"}</p>
          )}
          {emp.maritalStatus && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Marital status</span><br />{emp.maritalStatus.charAt(0).toUpperCase() + emp.maritalStatus.slice(1)}</p>
          )}
          {emp.physicalAddress && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Address</span><br />{emp.physicalAddress}{emp.postalCode ? ` ${emp.postalCode}` : ""}</p>
          )}
          {emp.commencementDate && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Started</span><br />{toDateStr(emp.commencementDate)}</p>
          )}
          {(emp.bankName || emp.bankAccountNumber) && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Bank</span><br />{emp.bankName || "—"}{emp.bankAccountNumber ? ` •••• ${String(emp.bankAccountNumber).slice(-4)}` : ""}</p>
          )}
          {(emp.nextOfKin1Name || emp.nextOfKin1Phone) && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Next of kin</span><br />{emp.nextOfKin1Name || "—"} {emp.nextOfKin1Phone ? `• ${emp.nextOfKin1Phone}` : ""}</p>
          )}
          {emp.psiraRegistrationExpiry && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">PSIRA expiry</span><br />{toDateStr(emp.psiraRegistrationExpiry)}</p>
          )}
          {emp.occupation && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Occupation</span><br />{emp.occupation}</p>
          )}
          {emp.placeOfWork && (
            <p><span className="text-[10px] uppercase tracking-wider text-security-navy-900">Place of work</span><br />{emp.placeOfWork}</p>
          )}
        </div>
      )}

      <div className="mt-4 flex justify-end gap-4" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          onClick={() => {
            if (!canEditEmployeeDetails) return;
            onEdit?.(emp.id);
          }}
          disabled={!canEditEmployeeDetails}
          title={
            canEditEmployeeDetails
              ? undefined
              : "Team or Payroll module access is required to edit employee details"
          }
          aria-disabled={!canEditEmployeeDetails}
          className={clsx(
            "text-xs font-medium uppercase tracking-wider text-security-navy-900 hover:underline",
            !canEditEmployeeDetails && "cursor-not-allowed opacity-40 hover:no-underline"
          )}
        >
          Edit
        </button>
        {emp.status !== "offboarded" && (
          <button
            type="button"
            onClick={() => {
              if (!canEditEmployeeDetails) return;
              onChangeStatus?.(emp.id);
            }}
            disabled={!canEditEmployeeDetails}
            title={
              canEditEmployeeDetails
                ? undefined
                : "Team or Payroll module access is required to change employee status"
            }
            aria-disabled={!canEditEmployeeDetails}
            className={clsx(
              "text-xs font-medium uppercase tracking-wider text-security-navy-900 hover:underline",
              !canEditEmployeeDetails && "cursor-not-allowed opacity-40 hover:no-underline"
            )}
          >
            Change status
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Parse South African 13-digit ID number to extract date of birth and gender.
 * Format: YYMMDD SSSS C AZ (first 6 = DOB, digits 7-10: 0000-4999 = F, 5000-9999 = M)
 */
function parseSAIdNumber(id: string): { dateOfBirth?: string; gender?: "M" | "F" } | null {
  const clean = id.replace(/\s/g, "");
  if (clean.length !== 13 || !/^\d{13}$/.test(clean)) return null;
  const yy = parseInt(clean.slice(0, 2), 10);
  const mm = parseInt(clean.slice(2, 4), 10);
  const dd = parseInt(clean.slice(4, 6), 10);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  // SA convention: 00-29 = 2000-2029, 30-99 = 1930-1999
  const century = yy <= 29 ? 2000 : 1900;
  const year = century + yy;
  const dateOfBirth = `${year}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  const genderSeq = parseInt(clean.slice(6, 10), 10);
  const gender = genderSeq < 5000 ? "F" : "M";
  return { dateOfBirth, gender };
}

function GroupSelect({
  token,
  value,
  onChange,
  className = "input-modern",
  required = false,
}: {
  token: string;
  value: string;
  onChange: (v: string) => void;
  className?: string;
  required?: boolean;
}) {
  const [groups, setGroups] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    authFetch("/employee-groups", token)
      .then((r) => r.json())
      .then((d) => setGroups(d.data || []))
      .catch(console.error);
  }, [token]);

  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={className} required={required}>
      <option value="">{required ? "Select group *" : "Group (optional)"}</option>
      {groups.map((g) => (
        <option key={g.id} value={g.id}>{g.name}</option>
      ))}
    </select>
  );
}

function ManageGroupsSection({
  groups,
  token,
  onRefresh,
}: {
  groups: { id: string; name: string }[];
  token: string;
  onRefresh: () => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const { confirm, confirmDialog } = useConfirmDialog();

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      const res = await authFetch("/employee-groups", token, {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), description: description.trim() || undefined }),
      });
      if (res.ok) {
        setName("");
        setDescription("");
        onRefresh();
      } else {
        const data = await res.json().catch(() => ({}));
        const msg =
          data?.message?.name?.[0] ??
          (typeof data?.message === "string" ? data.message : null) ??
          data?.error ??
          `Failed to add group (${res.status})`;
        alert(msg);
      }
    } catch (err) {
      console.error(err);
      alert(err instanceof Error ? err.message : "Failed to add group");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    const confirmed = await confirm({
      title: "Delete group?",
      message: "Team members in this group will be unassigned.",
      confirmLabel: "Delete group",
    });
    if (!confirmed) return;
    try {
      const res = await authFetch(`/employee-groups/${id}`, token, { method: "DELETE" });
      if (res.ok) onRefresh();
      else alert("Failed to delete.");
    } catch (err) {
      console.error(err);
      alert("Failed to delete.");
    }
  };

  return (
    <div className="card-wireframe mb-6 p-4">
      {confirmDialog}
      <h3 className="text-sm font-semibold text-security-navy-900 mb-1">Groups</h3>
      <p className="text-xs text-security-navy-600 mb-4">
        Groups organise your team (for example by region or client). Each team member belongs to one group.
      </p>
      <form onSubmit={handleAdd} className="flex flex-wrap gap-2 mb-4">
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Group name"
          className="flex-1 min-w-[140px] px-2 py-1.5 text-sm border-2 border-security-navy-100 rounded-[10px] bg-white input-modern"
          required
        />
        <input
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Description (optional)"
          className="flex-1 min-w-[140px] px-2 py-1.5 text-sm border-2 border-security-navy-100 rounded-[10px] bg-white input-modern"
        />
        <button type="submit" disabled={saving} className="btn-secondary text-xs py-1.5 px-3">
          {saving ? "Adding..." : "Add group"}
        </button>
      </form>
      <div className="space-y-1">
        {groups.map((g) => (
          <div key={g.id} className="flex items-center justify-between py-1.5 px-2 text-sm rounded hover:bg-security-navy-50/80">
            <span>{g.name}</span>
            <button
              type="button"
              onClick={() => handleDelete(g.id)}
              className="rounded px-1.5 py-0.5 text-xs font-medium text-red-600 hover:bg-red-50 hover:text-red-700"
              aria-label={`Delete group ${g.name}`}
            >
              Delete
            </button>
          </div>
        ))}
        {groups.length === 0 && <p className="text-security-navy-400 text-xs py-1">No groups yet. Add one above.</p>}
      </div>
    </div>
  );
}

function EmployeeForm({
  token,
  defaultPlaceOfWork,
  onSuccess,
}: {
  token: string;
  defaultPlaceOfWork?: string;
  onSuccess: () => void;
}) {
  const [employeeType, setEmployeeType] = useState<"general" | "security_officer">("security_officer");
  const [employeeNumber, setEmployeeNumber] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [externalPayrollCode, setExternalPayrollCode] = useState("");
  const [groupId, setGroupId] = useState("");
  const [status, setStatus] = useState("applicant");
  const [error, setError] = useState("");

  // Labour Law (BCEA) - office staff
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [gender, setGender] = useState("");
  const [maritalStatus, setMaritalStatus] = useState("");
  const [physicalAddress, setPhysicalAddress] = useState("");
  const [postalAddress, setPostalAddress] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [taxNumber, setTaxNumber] = useState("");
  const [bankName, setBankName] = useState("");
  const [bankAccountNumber, setBankAccountNumber] = useState("");
  const [bankBranchCode, setBankBranchCode] = useState("");
  const [commencementDate, setCommencementDate] = useState("");
  const [occupation, setOccupation] = useState("");
  const [placeOfWork, setPlaceOfWork] = useState(defaultPlaceOfWork ?? "");
  const [ordinaryHours, setOrdinaryHours] = useState("");
  const [ordinaryDays, setOrdinaryDays] = useState("");
  const [leaveEntitlement, setLeaveEntitlement] = useState("");
  const [noticePeriod, setNoticePeriod] = useState("");
  const [previousService, setPreviousService] = useState("");
  const [regulatoryProfile, setRegulatoryProfile] = useState<"NBCPSS_GUARD" | "BCEA_STANDARD" | "BCEA_EXEMPT" | "">("");
  const [annualEarnings, setAnnualEarnings] = useState("");
  const [workWeekDays, setWorkWeekDays] = useState("");

  // PSIRA - security staff
  const [psiraRegistrationNumber, setPsiraNumber] = useState("");
  const [psiraRegistrationExpiry, setPsiraExpiryDate] = useState("");
  const [psiraGrade, setPsiraGrade] = useState("");
  const [securityServiceType, setSecurityServiceType] = useState("");
  const [nextOfKin1Name, setNextOfKin1Name] = useState("");
  const [nextOfKin1Phone, setNextOfKin1Phone] = useState("");
  const [nextOfKin2Name, setNextOfKin2Name] = useState("");
  const [nextOfKin2Phone, setNextOfKin2Phone] = useState("");
  const [nextOfKin3Name, setNextOfKin3Name] = useState("");
  const [nextOfKin3Phone, setNextOfKin3Phone] = useState("");
  const [residedOutsideSA, setResidedOutsideSA] = useState<boolean | "">("");
  const [militaryPoliceService, setMilitaryPoliceService] = useState<boolean | "">("");
  const [criminalInvestigation, setCriminalInvestigation] = useState<boolean | "">("");
  const [mentallyUnstable, setMentallyUnstable] = useState<boolean | "">("");
  const [trainingCompleted, setTrainingCompleted] = useState<boolean | "">("");
  const [activeTab, setActiveTab] = useState<"basic" | "labour" | "bank" | "psira">("basic");
  const [submitting, setSubmitting] = useState(false);

  // Documents can only be attached to an employee that exists, so the files are
  // held here and uploaded after the create call returns an id. `savedId` marks
  // the employee as already created, so a retry after a failed upload cannot
  // create a second one.
  const { user: currentUser } = useAuth();
  const canAttachDocuments = currentUser ? hasCapability(currentUser, "/documents", "create") : false;
  const [documents, setDocuments] = useState<File[]>([]);
  const [documentError, setDocumentError] = useState("");
  const [savedId, setSavedId] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    authFetch("/employees/next-number", token)
      .then((r) => r.json())
      .then((d) => {
        if (d?.employeeNumber) setEmployeeNumber(d.employeeNumber);
      })
      .catch(() => {});
  }, [token]);

  const addDocuments = (picked: FileList | null) => {
    if (!picked || picked.length === 0) return;
    const rejected: string[] = [];
    const accepted: File[] = [];
    for (const file of Array.from(picked)) {
      if (!DOCUMENT_MIME_TYPES.includes(file.type)) {
        rejected.push(`${file.name} (unsupported type)`);
      } else if (file.size > DOCUMENT_MAX_BYTES) {
        rejected.push(`${file.name} (over 10MB)`);
      } else if (!documents.some((existing) => existing.name === file.name && existing.size === file.size)) {
        accepted.push(file);
      }
    }
    if (accepted.length > 0) setDocuments((prev) => [...prev, ...accepted]);
    setDocumentError(rejected.length > 0 ? `Not attached: ${rejected.join(", ")}` : "");
  };

  const removeDocument = (index: number) => {
    setDocuments((prev) => prev.filter((_, i) => i !== index));
    setDocumentError("");
  };

  /** Uploads each file against a saved employee. Returns the ones that failed. */
  const uploadDocuments = async (employeeId: string, files: File[]): Promise<File[]> => {
    const failed: File[] = [];
    for (const file of files) {
      try {
        await uploadDocument(token, file, {
          title: file.name.replace(/\.[^.]+$/, ""),
          documentType: "Team member document",
          category: "EMPLOYEE",
          employeeId,
        });
      } catch {
        failed.push(file);
      }
    }
    return failed;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    // The team member already exists — this submit is only retrying uploads, so
    // it must not create a second one.
    if (savedId) {
      setSubmitting(true);
      try {
        const failed = await uploadDocuments(savedId, documents);
        setDocuments(failed);
        if (failed.length === 0) {
          onSuccess();
          return;
        }
        setError(
          `Still could not upload ${failed.length} document${failed.length === 1 ? "" : "s"}: ${failed
            .map((f) => f.name)
            .join(", ")}. You can add them later from the Documents module.`
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!employeeNumber.trim()) {
      setActiveTab("basic");
      setError("Team member ID is required. Enter it on the Basic details tab.");
      return;
    }
    if (employeeType === "security_officer" && !psiraRegistrationNumber.trim()) {
      setActiveTab("psira");
      setError("PSIRA number is required for security guards. Enter it on the PSIRA tab.");
      return;
    }
    if (!groupId) {
      setActiveTab("basic");
      setError("Every team member needs a group. Choose one on the Basic details tab.");
      return;
    }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        employeeNumber: employeeNumber.trim(),
        externalPayrollCode: externalPayrollCode.trim() || undefined,
        firstName,
        lastName,
        idNumber: idNumber || undefined,
        phone: phone.trim() === "" ? "" : phone.trim() || undefined,
        email: email || undefined,
        groupId,
        status,
        employeeType,
        dateOfBirth: dateOfBirth || undefined,
        gender: gender || undefined,
        maritalStatus: maritalStatus || undefined,
        physicalAddress: physicalAddress || undefined,
        postalAddress: postalAddress || undefined,
        postalCode: postalCode || undefined,
        taxNumber: taxNumber || undefined,
        bankName: bankName || undefined,
        bankAccountNumber: bankAccountNumber || undefined,
        bankBranchCode: bankBranchCode || undefined,
        commencementDate: commencementDate || undefined,
        occupation: occupation || undefined,
        placeOfWork: placeOfWork || undefined,
        ordinaryHours: ordinaryHours || undefined,
        ordinaryDays: ordinaryDays || undefined,
        leaveEntitlement: leaveEntitlement || undefined,
        noticePeriod: noticePeriod || undefined,
        previousService: previousService || undefined,
        regulatoryProfile: regulatoryProfile || undefined,
        annualEarnings: annualEarnings.trim() ? Number(annualEarnings) : undefined,
        workWeekDays: workWeekDays ? Number(workWeekDays) : undefined,
        psiraRegistrationNumber: psiraRegistrationNumber || undefined,
        psiraRegistrationExpiry: psiraRegistrationExpiry || undefined,
        psiraGrade: psiraGrade || undefined,
        securityServiceType: securityServiceType || undefined,
        nextOfKin1Name: nextOfKin1Name || undefined,
        nextOfKin1Phone: nextOfKin1Phone || undefined,
        nextOfKin2Name: nextOfKin2Name || undefined,
        nextOfKin2Phone: nextOfKin2Phone || undefined,
        nextOfKin3Name: nextOfKin3Name || undefined,
        nextOfKin3Phone: nextOfKin3Phone || undefined,
        residedOutsideSA: residedOutsideSA === "" ? undefined : residedOutsideSA,
        militaryPoliceService: militaryPoliceService === "" ? undefined : militaryPoliceService,
        criminalInvestigation: criminalInvestigation === "" ? undefined : criminalInvestigation,
        mentallyUnstable: mentallyUnstable === "" ? undefined : mentallyUnstable,
        trainingCompleted: trainingCompleted === "" ? undefined : trainingCompleted,
      };
      const res = await authFetch("/employees", token, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json();
        const msg = data?.message?.psiraRegistrationNumber?.[0] ?? data?.message?.externalPayrollCode?.[0] ?? data?.message?.groupId?.[0] ?? data?.message?.employeeNumber?.[0] ?? (typeof data?.message === "string" ? data.message : null) ?? "Could not save the team member. Please check the details and try again.";
        throw new Error(msg);
      }

      if (documents.length > 0) {
        const created = (await res.json()) as { id?: string };
        if (created?.id) {
          const failed = await uploadDocuments(created.id, documents);
          if (failed.length > 0) {
            // The team member is saved; only the files are outstanding. Keep the
            // form open so the user can retry rather than losing the selection.
            setSavedId(created.id);
            setDocuments(failed);
            setError(
              `Team member saved, but ${failed.length} document${failed.length === 1 ? "" : "s"} did not upload: ${failed
                .map((f) => f.name)
                .join(", ")}. Retry below, or add them later from the Documents module.`
            );
            return;
          }
        }
      }

      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the team member. Please check the details and try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="card-wireframe mb-6 p-6 max-h-[85vh] overflow-y-auto"
    >
      <div className="mb-4 pb-3 border-b-2 border-security-navy-100">
        <h3 className="text-base font-semibold text-security-navy-900 tracking-tight">Add a team member</h3>
        <p className="mt-1 text-xs text-security-navy-600">
          Fields marked with <span className="text-red-600 font-semibold">*</span> are required. You can fill in the other tabs later.
        </p>
      </div>
      {error && (
        <div className="mb-4 p-3 text-sm text-red-800 bg-red-50 border border-red-200 rounded-md" role="alert">
          {error}
        </div>
      )}

      <div className="space-y-4">
        <section className="p-4 rounded-lg bg-wireframe-accent border-2 border-security-navy-100">
          <h4 className="text-[10px] font-semibold uppercase tracking-widest text-security-navy-600 mb-2">Staff type</h4>
          <div className="flex gap-6">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                name="staffType"
                value="general"
                checked={employeeType === "general"}
                onChange={() => setEmployeeType("general")}
                className="w-3.5 h-3.5 border-2 border-security-navy-100 accent-security-navy-900"
              />
              <span className="text-sm font-medium text-security-navy-900">Office</span>
              <span className="text-xs text-security-navy-500">(salary)</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                name="staffType"
                value="security_officer"
                checked={employeeType === "security_officer"}
                onChange={() => setEmployeeType("security_officer")}
                className="w-3.5 h-3.5 border-2 border-security-navy-100 accent-security-navy-900"
              />
              <span className="text-sm font-medium text-security-navy-900">Guard</span>
              <span className="text-xs text-security-navy-500">(hourly)</span>
            </label>
          </div>
        </section>

        <div className="flex gap-1 border-b-2 border-security-navy-100 overflow-x-auto">
          {(["basic", "labour", "psira", "bank"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setActiveTab(tab)}
              className={clsx(
                "px-4 py-2.5 text-sm font-medium rounded-t-sm transition-colors -mb-px",
                activeTab === tab
                  ? "bg-white text-security-navy-900 border-2 border-security-navy-100 border-b-transparent"
                  : "text-security-navy-600 hover:text-security-navy-900"
              )}
            >
              {tab === "basic" ? "Basic details" : tab === "labour" ? "Employment (BCEA)" : tab === "bank" ? "Bank & tax" : "PSIRA"}
            </button>
          ))}
        </div>

        {activeTab === "basic" && (
        <section className="p-4 rounded-lg bg-wireframe-accent border-2 border-security-navy-100">
          <h4 className="text-[10px] font-semibold uppercase tracking-widest text-security-navy-600 mb-3">Basic details</h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="new-emp-number" className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                Team member ID <span className="text-red-600">*</span>
              </label>
              <input
                id="new-emp-number"
                placeholder="e.g. EMP-0042"
                value={employeeNumber}
                onChange={(e) => setEmployeeNumber(e.target.value)}
                className="input-compact"
                required
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="new-emp-status" className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                Employment status
              </label>
              <select id="new-emp-status" value={status} onChange={(e) => setStatus(e.target.value)} className="input-compact">
                <option value="applicant">Applicant</option>
                <option value="hired">Hired</option>
                <option value="training">Training</option>
                <option value="active">Active</option>
                <option value="reliever">Reliever</option>
                <option value="suspended">Suspended</option>
                <option value="offboarded">Offboarded</option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="new-emp-first-name" className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                First name <span className="text-red-600">*</span>
              </label>
              <input id="new-emp-first-name" placeholder="e.g. Thabo" value={firstName} onChange={(e) => setFirstName(e.target.value)} required className="input-compact" />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="new-emp-last-name" className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                Last name <span className="text-red-600">*</span>
              </label>
              <input id="new-emp-last-name" placeholder="e.g. Mokoena" value={lastName} onChange={(e) => setLastName(e.target.value)} required className="input-compact" />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="new-emp-id-number" className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                SA ID number
              </label>
              <input
                id="new-emp-id-number"
                placeholder="13-digit ID – fills in birth date & gender"
                value={idNumber}
                onChange={(e) => {
                  const v = e.target.value;
                  setIdNumber(v);
                  const parsed = parseSAIdNumber(v);
                  if (parsed) {
                    setDateOfBirth(parsed.dateOfBirth ?? "");
                    if (parsed.gender) setGender(parsed.gender);
                  }
                }}
                className="input-compact"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="new-emp-phone" className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                Phone (WhatsApp)
              </label>
              <input id="new-emp-phone" placeholder="e.g. 0821234567" value={phone} onChange={(e) => setPhone(e.target.value)} className="input-compact" title="WhatsApp number for clock-in, leave, etc." />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="new-emp-email" className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                Email
              </label>
              <input id="new-emp-email" type="email" placeholder="e.g. name@company.com" value={email} onChange={(e) => setEmail(e.target.value)} className="input-compact" />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="new-emp-sage-code" className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                External Payroll Code (Sage)
              </label>
              <input
                id="new-emp-sage-code"
                placeholder="e.g. SAGE-0001 (optional)"
                value={externalPayrollCode}
                onChange={(e) => setExternalPayrollCode(e.target.value)}
                className="input-compact"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">
                Group <span className="text-red-600">*</span>
              </label>
              <GroupSelect token={token} value={groupId} onChange={setGroupId} className="input-compact" required />
            </div>
          </div>
        </section>
        )}

        {activeTab === "labour" && (
        <section className="p-4 rounded-lg bg-wireframe-accent border-2 border-security-navy-100">
          <h4 className="text-[10px] font-semibold uppercase tracking-widest text-security-navy-600 mb-2">Labour Law (BCEA)</h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">DOB</label>
              <DateInput value={dateOfBirth} onChange={setDateOfBirth} ariaLabel="Date of birth" pastOnly showToday={false} />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">Gender</label>
              <select value={gender} onChange={(e) => setGender(e.target.value)} className="input-compact">
                <option value="">Select gender</option>
                <option value="M">Male</option>
                <option value="F">Female</option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">Marital status</label>
              <select value={maritalStatus} onChange={(e) => setMaritalStatus(e.target.value)} className="input-compact">
                <option value="">Select marital status</option>
                <option value="single">Single</option>
                <option value="married">Married</option>
                <option value="divorced">Divorced</option>
                <option value="widowed">Widowed</option>
              </select>
            </div>
            <input placeholder="Physical address" value={physicalAddress} onChange={(e) => setPhysicalAddress(e.target.value)} className="input-compact sm:col-span-2" />
            <input placeholder="Postal address" value={postalAddress} onChange={(e) => setPostalAddress(e.target.value)} className="input-compact" />
            <input placeholder="Postal code" value={postalCode} onChange={(e) => setPostalCode(e.target.value)} className="input-compact" />
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">Commencement</label>
              <DateInput value={commencementDate} onChange={setCommencementDate} ariaLabel="Commencement" />
            </div>
            <input placeholder="Occupation" value={occupation} onChange={(e) => setOccupation(e.target.value)} className="input-compact" />
            <input placeholder="Place of work" value={placeOfWork} onChange={(e) => setPlaceOfWork(e.target.value)} className="input-compact" />
            <input placeholder="Ordinary hours" value={ordinaryHours} onChange={(e) => setOrdinaryHours(e.target.value)} className="input-compact" />
            <input placeholder="Ordinary days" value={ordinaryDays} onChange={(e) => setOrdinaryDays(e.target.value)} className="input-compact" />
            <input placeholder="Leave entitlement" value={leaveEntitlement} onChange={(e) => setLeaveEntitlement(e.target.value)} className="input-compact" />
            <input placeholder="Notice period" value={noticePeriod} onChange={(e) => setNoticePeriod(e.target.value)} className="input-compact" />
            <input placeholder="Previous service" value={previousService} onChange={(e) => setPreviousService(e.target.value)} className="input-compact sm:col-span-2" />
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">Regulatory Profile</label>
              <select
                value={regulatoryProfile}
                onChange={(e) => setRegulatoryProfile(e.target.value as "NBCPSS_GUARD" | "BCEA_STANDARD" | "BCEA_EXEMPT" | "")}
                className="input-compact"
              >
                <option value="">Auto ({employeeType === "general" ? "BCEA Standard" : "NBCPSS Guard"})</option>
                <option value="NBCPSS_GUARD">NBCPSS Guard (48h/wk cap)</option>
                <option value="BCEA_STANDARD">BCEA Standard (45h/wk cap)</option>
                <option value="BCEA_EXEMPT">BCEA Exempt (&gt;= R269,900.90/yr)</option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">Annual Earnings (ZAR)</label>
              <input
                type="number"
                min={0}
                step="0.01"
                placeholder="e.g. 280000 (optional)"
                value={annualEarnings}
                onChange={(e) => {
                  const val = e.target.value;
                  setAnnualEarnings(val);
                  if (Number(val) >= 269900.9 && !regulatoryProfile) {
                    setRegulatoryProfile("BCEA_EXEMPT");
                  }
                }}
                className="input-compact"
              />
              {Number(annualEarnings) >= 269900.9 && (
                <span className="text-[10px] text-amber-700">
                  Exceeds May 2026 BCEA threshold (R269,900.90/yr) — OT/Sunday rules exempt.
                </span>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">Work Week Days (BCEA)</label>
              <select
                value={workWeekDays}
                onChange={(e) => setWorkWeekDays(e.target.value)}
                className="input-compact"
              >
                <option value="">Default (9h/day for 5d, 12h guard)</option>
                <option value="5">5-day week (9h daily cap)</option>
                <option value="6">6-day week (8h daily cap)</option>
              </select>
            </div>
          </div>
        </section>
        )}

        {activeTab === "bank" && (
        <section className="p-4 rounded-lg bg-wireframe-accent border-2 border-security-navy-100">
          <h4 className="text-[10px] font-semibold uppercase tracking-widest text-security-navy-600 mb-1.5">Bank Details</h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input placeholder="Tax number" value={taxNumber} onChange={(e) => setTaxNumber(e.target.value)} className="input-compact py-1.5 text-sm" />
            <div>
              <label className="block text-[10px] font-medium uppercase tracking-wider text-security-navy-600 mb-0.5">Bank</label>
              <select
                value={SA_MAJOR_BANKS.includes(bankName) ? bankName : "Other"}
                onChange={(e) => setBankName(e.target.value === "Other" ? "" : e.target.value)}
                className="input-compact py-1.5 text-sm"
              >
                <option value="">Select bank</option>
                {SA_MAJOR_BANKS.map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
                <option value="Other">Other</option>
              </select>
            </div>
            {!SA_MAJOR_BANKS.includes(bankName) && (
              <input
                placeholder="Bank name (if Other)"
                value={bankName}
                onChange={(e) => setBankName(e.target.value)}
                className="input-compact py-1.5 text-sm sm:col-span-2"
              />
            )}
            <input placeholder="Account number" value={bankAccountNumber} onChange={(e) => setBankAccountNumber(e.target.value)} className="input-compact py-1.5 text-sm" />
            <input placeholder="Branch code" value={bankBranchCode} onChange={(e) => setBankBranchCode(e.target.value)} className="input-compact py-1.5 text-sm" />
          </div>
        </section>
        )}

        {activeTab === "psira" && (
        <section className="p-4 rounded-lg bg-wireframe-accent border-2 border-security-navy-100">
          <h4 className="text-[10px] font-semibold uppercase tracking-widest text-security-navy-600 mb-2">PSIRA</h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[10px] font-medium uppercase tracking-wider text-security-navy-600 mb-1">PSIRA <span className="text-red-600">*</span></label>
              <input placeholder="PSIRA number" value={psiraRegistrationNumber} onChange={(e) => setPsiraNumber(e.target.value)} className="input-compact" required={employeeType === "security_officer"} />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600">PSIRA expiry</label>
              <DateInput value={psiraRegistrationExpiry} onChange={setPsiraExpiryDate} ariaLabel="PSIRA expiry" futureOnly />
            </div>
            <div>
              <label className="block text-[10px] font-medium uppercase tracking-wider text-security-navy-600 mb-1">PSIRA grade</label>
              <select value={psiraGrade} onChange={(e) => setPsiraGrade(e.target.value)} className="input-compact">
                <option value="">—</option>
                <option value="E">E</option>
                <option value="D">D</option>
                <option value="C">C</option>
                <option value="B">B</option>
                <option value="A">A</option>
              </select>
            </div>
            <select value={securityServiceType} onChange={(e) => setSecurityServiceType(e.target.value)} className="input-compact sm:col-span-2">
              <option value="">Security service type</option>
              <option value="guarding">Guarding / Patrolling</option>
              <option value="close_protection">Close protection / Bodyguard</option>
              <option value="reaction">Reaction / Response</option>
              <option value="control_room">Control room / Monitoring</option>
              <option value="other">Other</option>
            </select>
            <input placeholder="Next of kin 1 – Name" value={nextOfKin1Name} onChange={(e) => setNextOfKin1Name(e.target.value)} className="input-compact" />
            <input placeholder="Next of kin 1 – Phone" value={nextOfKin1Phone} onChange={(e) => setNextOfKin1Phone(e.target.value)} className="input-compact" />
            <input placeholder="Next of kin 2 – Name" value={nextOfKin2Name} onChange={(e) => setNextOfKin2Name(e.target.value)} className="input-compact" />
            <input placeholder="Next of kin 2 – Phone" value={nextOfKin2Phone} onChange={(e) => setNextOfKin2Phone(e.target.value)} className="input-compact" />
            <input placeholder="Next of kin 3 – Name" value={nextOfKin3Name} onChange={(e) => setNextOfKin3Name(e.target.value)} className="input-compact" />
            <input placeholder="Next of kin 3 – Phone" value={nextOfKin3Phone} onChange={(e) => setNextOfKin3Phone(e.target.value)} className="input-compact" />
            <div className="sm:col-span-2 p-4 rounded-lg border-2 border-security-navy-100 bg-white space-y-2">
              <p className="text-[10px] font-medium uppercase tracking-wider text-security-navy-600 mb-1">Declaration</p>
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input type="checkbox" checked={residedOutsideSA === true} onChange={(e) => setResidedOutsideSA(e.target.checked ? true : "")} className="w-3.5 h-3.5 rounded-sm border-2 border-security-navy-100 accent-security-navy-900" />
                Resided outside SA 1+ year (last 10 years)
              </label>
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input type="checkbox" checked={militaryPoliceService === true} onChange={(e) => setMilitaryPoliceService(e.target.checked ? true : "")} className="w-3.5 h-3.5 rounded-sm border-2 border-security-navy-100 accent-security-navy-900" />
                Military / Police / Intelligence
              </label>
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input type="checkbox" checked={criminalInvestigation === true} onChange={(e) => setCriminalInvestigation(e.target.checked ? true : "")} className="w-3.5 h-3.5 rounded-sm border-2 border-security-navy-100 accent-security-navy-900" />
                Criminal investigation pending
              </label>
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input type="checkbox" checked={mentallyUnstable === true} onChange={(e) => setMentallyUnstable(e.target.checked ? true : "")} className="w-3.5 h-3.5 rounded-sm border-2 border-security-navy-100 accent-security-navy-900" />
                Ever declared mentally unstable
              </label>
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input type="checkbox" checked={trainingCompleted === true} onChange={(e) => setTrainingCompleted(e.target.checked ? true : "")} className="w-3.5 h-3.5 rounded-sm border-2 border-security-navy-100 accent-security-navy-900" />
                Accredited training completed
              </label>
            </div>
          </div>
        </section>
        )}
      </div>

      {canAttachDocuments && (
        <section className="mt-4 p-4 rounded-lg bg-wireframe-accent border-2 border-security-navy-100">
          <h4 className="text-[10px] font-semibold uppercase tracking-widest text-security-navy-600 mb-1">
            Documents
          </h4>
          <p className="mb-3 text-xs text-security-navy-600">
            Optional. Attach a PDF, Word or Excel file, a scan or a photo — ID copy, contract,
            PSIRA certificate. Files upload once the team member is saved and appear under
            Documents. Max 10MB each.
          </p>

          <label className="inline-flex cursor-pointer items-center gap-2 rounded-security border-2 border-security-navy-200 bg-white px-3 py-2 text-sm font-medium text-security-navy-900 transition-colors hover:border-security-navy-300 hover:bg-security-navy-50">
            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden>
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M12 4v12m0-12l-4 4m4-4l4 4M4 17v1a3 3 0 003 3h10a3 3 0 003-3v-1"
              />
            </svg>
            Choose files
            <input
              type="file"
              multiple
              accept={DOCUMENT_ACCEPT}
              className="sr-only"
              onChange={(e) => {
                addDocuments(e.target.files);
                // Clear the input so re-picking the same file still fires change.
                e.target.value = "";
              }}
            />
          </label>

          {documentError && (
            <p className="mt-2 text-xs font-medium text-red-700">{documentError}</p>
          )}

          {documents.length > 0 && (
            <ul className="mt-3 flex flex-col gap-2">
              {documents.map((file, index) => (
                <li
                  key={`${file.name}-${file.size}-${index}`}
                  className="flex items-center gap-3 rounded-security border-2 border-security-navy-100 bg-white px-3 py-2"
                >
                  <svg
                    className="h-4 w-4 shrink-0 text-security-navy-500"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.8}
                    viewBox="0 0 24 24"
                    aria-hidden
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                    />
                  </svg>
                  <span className="min-w-0 flex-1 truncate text-sm text-security-navy-900">{file.name}</span>
                  <span className="shrink-0 text-xs text-security-navy-500">{formatFileSize(file.size)}</span>
                  <button
                    type="button"
                    onClick={() => removeDocument(index)}
                    aria-label={`Remove ${file.name}`}
                    className="shrink-0 rounded-full p-1 text-security-navy-500 transition-colors hover:bg-red-50 hover:text-red-600"
                  >
                    <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <div className="mt-4 flex items-center gap-3 pt-4 border-t-2 border-security-navy-100">
        <button type="submit" disabled={submitting} className="btn-primary text-sm py-2">
          {submitting
            ? savedId
              ? "Uploading..."
              : "Saving..."
            : savedId
              ? "Retry document upload"
              : "Save team member"}
        </button>
        {savedId && (
          <button type="button" onClick={onSuccess} className="btn-secondary text-sm py-2">
            Skip and close
          </button>
        )}
      </div>
    </form>
  );
}

function EditModal({
  employeeId,
  token,
  defaultPlaceOfWork,
  canDeleteEmployees,
  onClose,
  onSuccess,
}: {
  employeeId: string;
  token: string;
  defaultPlaceOfWork?: string;
  canDeleteEmployees: boolean;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const { confirm, confirmDialog } = useConfirmDialog();
  const [employeeType, setEmployeeType] = useState<"general" | "security_officer">("security_officer");
  const [employeeNumber, setEmployeeNumber] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [externalPayrollCode, setExternalPayrollCode] = useState("");
  const [groupId, setGroupId] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  const [dateOfBirth, setDateOfBirth] = useState("");
  const [gender, setGender] = useState("");
  const [maritalStatus, setMaritalStatus] = useState("");
  const [physicalAddress, setPhysicalAddress] = useState("");
  const [postalAddress, setPostalAddress] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [taxNumber, setTaxNumber] = useState("");
  const [bankName, setBankName] = useState("");
  const [bankAccountNumber, setBankAccountNumber] = useState("");
  const [bankBranchCode, setBankBranchCode] = useState("");
  const [commencementDate, setCommencementDate] = useState("");
  const [occupation, setOccupation] = useState("");
  const [placeOfWork, setPlaceOfWork] = useState("");
  const [ordinaryHours, setOrdinaryHours] = useState("");
  const [ordinaryDays, setOrdinaryDays] = useState("");
  const [leaveEntitlement, setLeaveEntitlement] = useState("");
  const [noticePeriod, setNoticePeriod] = useState("");
  const [previousService, setPreviousService] = useState("");
  const [regulatoryProfile, setRegulatoryProfile] = useState<"NBCPSS_GUARD" | "BCEA_STANDARD" | "BCEA_EXEMPT" | "">("");
  const [annualEarnings, setAnnualEarnings] = useState("");
  const [workWeekDays, setWorkWeekDays] = useState("");

  const [psiraRegistrationNumber, setPsiraNumber] = useState("");
  const [psiraRegistrationExpiry, setPsiraExpiryDate] = useState("");
  const [psiraGrade, setPsiraGrade] = useState("");
  const [securityServiceType, setSecurityServiceType] = useState("");
  const [nextOfKin1Name, setNextOfKin1Name] = useState("");
  const [nextOfKin1Phone, setNextOfKin1Phone] = useState("");
  const [nextOfKin2Name, setNextOfKin2Name] = useState("");
  const [nextOfKin2Phone, setNextOfKin2Phone] = useState("");
  const [nextOfKin3Name, setNextOfKin3Name] = useState("");
  const [nextOfKin3Phone, setNextOfKin3Phone] = useState("");
  const [residedOutsideSA, setResidedOutsideSA] = useState<boolean | "">("");
  const [militaryPoliceService, setMilitaryPoliceService] = useState<boolean | "">("");
  const [criminalInvestigation, setCriminalInvestigation] = useState<boolean | "">("");
  const [mentallyUnstable, setMentallyUnstable] = useState<boolean | "">("");
  const [trainingCompleted, setTrainingCompleted] = useState<boolean | "">("");
  const [activeTab, setActiveTab] = useState<"basic" | "labour" | "bank" | "psira" | "documents">("basic");

  // Documents tab. The team member already exists here, so files upload as soon
  // as they are chosen rather than waiting for "Save changes" — the tab shows
  // what is already on file too.
  const { user: currentUser } = useAuth();
  const canViewDocuments = Boolean(currentUser && hasCapability(currentUser, "/documents", "view"));
  const canUploadDocuments = Boolean(currentUser && hasCapability(currentUser, "/documents", "create"));
  const canDownloadDocuments = Boolean(currentUser && hasCapability(currentUser, "/documents", "export"));
  const [docs, setDocs] = useState<ManagedDocument[]>([]);
  const [docsLoading, setDocsLoading] = useState(false);
  const [docsError, setDocsError] = useState("");
  const [uploadingDocs, setUploadingDocs] = useState(false);

  const refreshDocuments = useCallback(async () => {
    if (!canViewDocuments) return;
    setDocsLoading(true);
    try {
      const result = await listDocuments(token, { employeeId, limit: 50 });
      setDocs(result.items);
      setDocsError("");
    } catch (err) {
      setDocsError(err instanceof Error ? err.message : "Could not load documents");
    } finally {
      setDocsLoading(false);
    }
  }, [token, employeeId, canViewDocuments]);

  useEffect(() => {
    if (activeTab === "documents") void refreshDocuments();
  }, [activeTab, refreshDocuments]);

  const handleDocumentUpload = async (picked: FileList | null) => {
    if (!picked || picked.length === 0) return;
    const rejected: string[] = [];
    const queue: File[] = [];
    for (const file of Array.from(picked)) {
      if (!DOCUMENT_MIME_TYPES.includes(file.type)) rejected.push(`${file.name} (unsupported type)`);
      else if (file.size > DOCUMENT_MAX_BYTES) rejected.push(`${file.name} (over 10MB)`);
      else queue.push(file);
    }
    const failed: string[] = [];
    if (queue.length > 0) {
      setUploadingDocs(true);
      for (const file of queue) {
        try {
          await uploadDocument(token, file, {
            title: file.name.replace(/\.[^.]+$/, ""),
            documentType: "Team member document",
            category: "EMPLOYEE",
            employeeId,
          });
        } catch (err) {
          // Keep the server's reason — "upload failed" alone is undiagnosable.
          failed.push(`${file.name} (${err instanceof Error ? err.message : "upload failed"})`);
        }
      }
      setUploadingDocs(false);
      await refreshDocuments();
    }
    const problems = [...rejected, ...failed];
    setDocsError(problems.length > 0 ? `Not uploaded: ${problems.join(", ")}` : "");
  };

  useEffect(() => {
    authFetch(`/employees/${employeeId}`, token)
      .then((r) => r.json())
      .then((emp) => {
        setEmployeeType((emp.employeeType || "security_officer") as "general" | "security_officer");
        setEmployeeNumber(emp.employeeNumber || "");
        setFirstName(emp.firstName);
        setLastName(emp.lastName);
        setIdNumber(emp.idNumber || "");
        setPhone(emp.phone || "");
        setEmail(emp.email || "");
        setExternalPayrollCode(emp.externalPayrollCode || "");
        setGroupId(emp.groupId || "");
        setDateOfBirth(toDateStr(emp.dateOfBirth));
        setGender(emp.gender || "");
        setMaritalStatus(emp.maritalStatus || "");
        setPhysicalAddress(emp.physicalAddress || "");
        setPostalAddress(emp.postalAddress || "");
        setPostalCode(emp.postalCode || "");
        setTaxNumber(emp.taxNumber || "");
        setBankName(emp.bankName || "");
        setBankAccountNumber(emp.bankAccountNumber || "");
        setBankBranchCode(emp.bankBranchCode || "");
        setCommencementDate(toDateStr(emp.commencementDate));
        setOccupation(emp.occupation || "");
        setPlaceOfWork(emp.placeOfWork || defaultPlaceOfWork || "");
        setOrdinaryHours(emp.ordinaryHours || "");
        setOrdinaryDays(emp.ordinaryDays || "");
        setLeaveEntitlement(emp.leaveEntitlement || "");
        setNoticePeriod(emp.noticePeriod || "");
        setPreviousService(emp.previousService || "");
        setRegulatoryProfile((emp.regulatoryProfile || "") as "NBCPSS_GUARD" | "BCEA_STANDARD" | "BCEA_EXEMPT" | "");
        setAnnualEarnings(emp.annualEarnings != null ? String(emp.annualEarnings) : "");
        setWorkWeekDays(emp.workWeekDays != null ? String(emp.workWeekDays) : "");
        setPsiraNumber(emp.psiraRegistrationNumber || "");
        setPsiraExpiryDate(toDateStr(emp.psiraRegistrationExpiry));
        setPsiraGrade(emp.psiraGrade || "");
        setSecurityServiceType(emp.securityServiceType || "");
        setNextOfKin1Name(emp.nextOfKin1Name || "");
        setNextOfKin1Phone(emp.nextOfKin1Phone || "");
        setNextOfKin2Name(emp.nextOfKin2Name || "");
        setNextOfKin2Phone(emp.nextOfKin2Phone || "");
        setNextOfKin3Name(emp.nextOfKin3Name || "");
        setNextOfKin3Phone(emp.nextOfKin3Phone || "");
        setResidedOutsideSA(emp.residedOutsideSA ?? "");
        setMilitaryPoliceService(emp.militaryPoliceService ?? "");
        setCriminalInvestigation(emp.criminalInvestigation ?? "");
        setMentallyUnstable(emp.mentallyUnstable ?? "");
        setTrainingCompleted(emp.trainingCompleted ?? "");
      })
      .catch(() => setError("Failed to load team member"))
      .finally(() => setLoading(false));
  }, [employeeId, token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (employeeType === "security_officer" && !psiraRegistrationNumber.trim()) {
      setActiveTab("psira");
      setError("PSIRA number is required for security guards. Enter it on the PSIRA tab.");
      return;
    }
    if (!groupId) {
      setActiveTab("basic");
      setError("Every team member needs a group. Choose one on the Basic details tab.");
      return;
    }
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        employeeNumber: employeeNumber.trim() || undefined,
        externalPayrollCode: externalPayrollCode.trim() === "" ? null : externalPayrollCode.trim(),
        firstName,
        lastName,
        idNumber: idNumber || undefined,
        phone: phone.trim() === "" ? "" : phone.trim() || undefined,
        email: email || undefined,
        groupId,
        employeeType,
        dateOfBirth: dateOfBirth || undefined,
        gender: gender || undefined,
        maritalStatus: maritalStatus || undefined,
        physicalAddress: physicalAddress || undefined,
        postalAddress: postalAddress || undefined,
        postalCode: postalCode || undefined,
        taxNumber: taxNumber || undefined,
        bankName: bankName || undefined,
        bankAccountNumber: bankAccountNumber || undefined,
        bankBranchCode: bankBranchCode || undefined,
        commencementDate: commencementDate || undefined,
        occupation: occupation || undefined,
        placeOfWork: placeOfWork || undefined,
        ordinaryHours: ordinaryHours || undefined,
        ordinaryDays: ordinaryDays || undefined,
        leaveEntitlement: leaveEntitlement || undefined,
        noticePeriod: noticePeriod || undefined,
        previousService: previousService || undefined,
        regulatoryProfile: regulatoryProfile === "" ? null : regulatoryProfile,
        annualEarnings: annualEarnings.trim() === "" ? null : Number(annualEarnings),
        workWeekDays: workWeekDays === "" ? null : Number(workWeekDays),
        psiraRegistrationNumber: psiraRegistrationNumber || undefined,
        psiraRegistrationExpiry: psiraRegistrationExpiry || undefined,
        psiraGrade: psiraGrade || undefined,
        securityServiceType: securityServiceType || undefined,
        nextOfKin1Name: nextOfKin1Name || undefined,
        nextOfKin1Phone: nextOfKin1Phone || undefined,
        nextOfKin2Name: nextOfKin2Name || undefined,
        nextOfKin2Phone: nextOfKin2Phone || undefined,
        nextOfKin3Name: nextOfKin3Name || undefined,
        nextOfKin3Phone: nextOfKin3Phone || undefined,
        residedOutsideSA: residedOutsideSA === "" ? undefined : residedOutsideSA,
        militaryPoliceService: militaryPoliceService === "" ? undefined : militaryPoliceService,
        criminalInvestigation: criminalInvestigation === "" ? undefined : criminalInvestigation,
        mentallyUnstable: mentallyUnstable === "" ? undefined : mentallyUnstable,
        trainingCompleted: trainingCompleted === "" ? undefined : trainingCompleted,
      };
      const res = await authFetch(`/employees/${employeeId}`, token, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json();
        const msg = data?.message?.psiraRegistrationNumber?.[0] ?? data?.message?.externalPayrollCode?.[0] ?? data?.message?.groupId?.[0] ?? data?.message?.employeeNumber?.[0] ?? data?.message ?? "Failed to update";
        throw new Error(typeof msg === "string" ? msg : "Failed to update");
      }
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update team member");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {confirmDialog}
      <Modal
        open={true}
        onClose={() => { if (!saving && !deleting) onClose(); }}
        title="Edit Team Member"
        size="lg"
        closeOnBackdrop={!saving && !deleting}
      >
        {loading ? (
          <div className="p-8 text-center text-security-navy-500">Loading...</div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-6">
            {error && <AlertBanner variant="error">{error}</AlertBanner>}

            <section className="p-4 rounded-lg bg-wireframe-accent border-2 border-security-navy-100">
              <h4 className="text-sm font-semibold text-security-navy-700 mb-3">Staff type</h4>
              <div className="flex gap-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="editStaffType"
                    value="general"
                    checked={employeeType === "general"}
                    onChange={() => setEmployeeType("general")}
                    className="w-4 h-4"
                  />
                  <span className="font-medium">Office Staff</span>
                  <span className="text-sm text-security-navy-500">(monthly salary)</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="editStaffType"
                    value="security_officer"
                    checked={employeeType === "security_officer"}
                    onChange={() => setEmployeeType("security_officer")}
                    className="w-4 h-4"
                  />
                  <span className="font-medium">Guard</span>
                  <span className="text-sm text-security-navy-500">(hourly rate)</span>
                </label>
              </div>
            </section>

            <div className="flex gap-1 border-b-2 border-security-navy-100 overflow-x-auto">
              {(["basic", "labour", "psira", "bank", ...(canViewDocuments ? ["documents" as const] : [])] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setActiveTab(tab)}
                  className={clsx(
                    "px-4 py-2.5 text-sm font-medium rounded-t-sm transition-colors -mb-px whitespace-nowrap",
                      activeTab === tab
                        ? "bg-white text-security-navy-900 border-2 border-security-navy-100 border-b-transparent"
                      : "text-security-navy-600 hover:text-security-navy-900"
                  )}
                >
                  {tab === "basic"
                    ? "Basic details"
                    : tab === "labour"
                      ? "Employment (BCEA)"
                      : tab === "bank"
                        ? "Bank & tax"
                        : tab === "documents"
                          ? "Documents & Compliance"
                          : "PSIRA"}
                </button>
              ))}
            </div>

            {activeTab === "documents" && (
              <EmployeeDocumentsSection
                employeeId={employeeId}
                token={token}
                onProfileUpdated={onSuccess}
              />
            )}

            {activeTab === "basic" && (
            <section>
              <h4 className="text-sm font-semibold text-security-navy-700 mb-3">Basic Information</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <input
                  placeholder="Team Member ID *"
                  value={employeeNumber}
                  onChange={(e) => setEmployeeNumber(e.target.value)}
                  required
                  className="input-modern"
                  title="Unique ID – must not match any other team member"
                />
                <input placeholder="First name *" value={firstName} onChange={(e) => setFirstName(e.target.value)} required className="input-modern" />
                <input placeholder="Last name *" value={lastName} onChange={(e) => setLastName(e.target.value)} required className="input-modern" />
                <input
                  placeholder="ID number (13-digit RSA ID)"
                  value={idNumber}
                  onChange={(e) => {
                    const v = e.target.value;
                    setIdNumber(v);
                    const parsed = parseSAIdNumber(v);
                    if (parsed) {
                      setDateOfBirth(parsed.dateOfBirth ?? "");
                      if (parsed.gender) setGender(parsed.gender);
                    }
                  }}
                  className="input-modern"
                  title="Enter 13-digit SA ID – date of birth and gender will auto-fill"
                />
                <div>
                  <input placeholder="Phone (e.g. 0821234567 or +27821234567)" value={phone} onChange={(e) => setPhone(e.target.value)} className="input-modern" title="WhatsApp number for clock-in, leave, etc." />
                  <p className="text-xs text-security-navy-500 mt-0.5">Saved in WhatsApp-compatible format for clock-in and leave commands.</p>
                </div>
                <input type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} className="input-modern" />
                <input
                  placeholder="External Payroll Code (Sage, optional)"
                  value={externalPayrollCode}
                  onChange={(e) => setExternalPayrollCode(e.target.value)}
                  className="input-modern"
                />
                <GroupSelect token={token} value={groupId} onChange={setGroupId} required />
              </div>
            </section>
            )}

            {activeTab === "labour" && (
            <section>
              <h4 className="text-sm font-semibold text-security-navy-700 mb-3">Labour Law (BCEA)</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-security-navy-600">Date of birth</label>
                  <DateInput value={dateOfBirth} onChange={setDateOfBirth} className="input-modern" ariaLabel="Date of birth" pastOnly showToday={false} />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-security-navy-600">Gender</label>
                  <select value={gender} onChange={(e) => setGender(e.target.value)} className="input-modern">
                    <option value="">Select gender</option>
                    <option value="M">Male</option>
                    <option value="F">Female</option>
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-security-navy-600">Marital status</label>
                  <select value={maritalStatus} onChange={(e) => setMaritalStatus(e.target.value)} className="input-modern">
                    <option value="">Select marital status</option>
                    <option value="single">Single</option>
                    <option value="married">Married</option>
                    <option value="divorced">Divorced</option>
                    <option value="widowed">Widowed</option>
                  </select>
                </div>
                <input placeholder="Physical address" value={physicalAddress} onChange={(e) => setPhysicalAddress(e.target.value)} className="input-modern sm:col-span-2" />
                <input placeholder="Postal address" value={postalAddress} onChange={(e) => setPostalAddress(e.target.value)} className="input-modern" />
                <input placeholder="Postal code" value={postalCode} onChange={(e) => setPostalCode(e.target.value)} className="input-modern" />
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-security-navy-600">Employment commencement date</label>
                  <DateInput value={commencementDate} onChange={setCommencementDate} className="input-modern" ariaLabel="Commencement" />
                </div>
                <input placeholder="Occupation" value={occupation} onChange={(e) => setOccupation(e.target.value)} className="input-modern" />
                <input placeholder="Place of work" value={placeOfWork} onChange={(e) => setPlaceOfWork(e.target.value)} className="input-modern" />
                <input placeholder="Ordinary hours" value={ordinaryHours} onChange={(e) => setOrdinaryHours(e.target.value)} className="input-modern" />
                <input placeholder="Ordinary days" value={ordinaryDays} onChange={(e) => setOrdinaryDays(e.target.value)} className="input-modern" />
                <input placeholder="Leave entitlement" value={leaveEntitlement} onChange={(e) => setLeaveEntitlement(e.target.value)} className="input-modern" />
                <input placeholder="Notice period" value={noticePeriod} onChange={(e) => setNoticePeriod(e.target.value)} className="input-modern" />
                <input placeholder="Previous service" value={previousService} onChange={(e) => setPreviousService(e.target.value)} className="input-modern sm:col-span-2" />
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-security-navy-600">Regulatory Profile</label>
                  <select
                    value={regulatoryProfile}
                    onChange={(e) => setRegulatoryProfile(e.target.value as "NBCPSS_GUARD" | "BCEA_STANDARD" | "BCEA_EXEMPT" | "")}
                    className="input-modern"
                  >
                    <option value="">Auto ({employeeType === "general" ? "BCEA Standard" : "NBCPSS Guard"})</option>
                    <option value="NBCPSS_GUARD">NBCPSS Guard (48h/wk cap)</option>
                    <option value="BCEA_STANDARD">BCEA Standard (45h/wk cap)</option>
                    <option value="BCEA_EXEMPT">BCEA Exempt (&gt;= R269,900.90/yr)</option>
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-security-navy-600">Annual Earnings (ZAR)</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder="e.g. 280000 (optional)"
                    value={annualEarnings}
                    onChange={(e) => {
                      const val = e.target.value;
                      setAnnualEarnings(val);
                      if (Number(val) >= 269900.9 && !regulatoryProfile) {
                        setRegulatoryProfile("BCEA_EXEMPT");
                      }
                    }}
                    className="input-modern"
                  />
                  {Number(annualEarnings) >= 269900.9 && (
                    <span className="text-xs text-amber-700">
                      Exceeds May 2026 BCEA threshold (R269,900.90/yr) — OT/Sunday rules exempt.
                    </span>
                  )}
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-security-navy-600">Work Week Days (BCEA Standard)</label>
                  <select
                    value={workWeekDays}
                    onChange={(e) => setWorkWeekDays(e.target.value)}
                    className="input-modern"
                  >
                    <option value="">Default (9h/day for 5d, 12h guard)</option>
                    <option value="5">5-day week (9h daily cap)</option>
                    <option value="6">6-day week (8h daily cap)</option>
                  </select>
                </div>
              </div>
            </section>
            )}

            {activeTab === "bank" && (
            <section className="p-4 rounded-lg bg-wireframe-accent border-2 border-security-navy-100">
              <h4 className="text-[10px] font-semibold uppercase tracking-widest text-security-navy-600 mb-1.5">Bank Details</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input placeholder="Tax number" value={taxNumber} onChange={(e) => setTaxNumber(e.target.value)} className="input-modern py-2 text-sm" />
                <div>
                  <label className="block text-[10px] font-medium uppercase tracking-wider text-security-navy-600 mb-0.5">Bank</label>
                  <select
                    value={SA_MAJOR_BANKS.includes(bankName) ? bankName : "Other"}
                    onChange={(e) => setBankName(e.target.value === "Other" ? "" : e.target.value)}
                    className="input-modern py-2 text-sm"
                  >
                    <option value="">Select bank</option>
                    {SA_MAJOR_BANKS.map((b) => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                    <option value="Other">Other</option>
                  </select>
                </div>
                {!SA_MAJOR_BANKS.includes(bankName) && (
                  <input
                    placeholder="Bank name (if Other)"
                    value={bankName}
                    onChange={(e) => setBankName(e.target.value)}
                    className="input-modern py-2 text-sm sm:col-span-2"
                  />
                )}
                <input placeholder="Account number" value={bankAccountNumber} onChange={(e) => setBankAccountNumber(e.target.value)} className="input-modern py-2 text-sm" />
                <input placeholder="Branch code" value={bankBranchCode} onChange={(e) => setBankBranchCode(e.target.value)} className="input-modern py-2 text-sm" />
              </div>
            </section>
            )}

            {activeTab === "psira" && (
            <section>
              <h4 className="text-sm font-semibold text-security-navy-700 mb-3">PSIRA – Security Staff</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-security-navy-600 mb-1">PSIRA number <span className="text-red-600">*</span></label>
                  <input placeholder="PSIRA number" value={psiraRegistrationNumber} onChange={(e) => setPsiraNumber(e.target.value)} className="input-modern" required={employeeType === "security_officer"} />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-security-navy-600">PSIRA expiry</label>
                  <DateInput value={psiraRegistrationExpiry} onChange={setPsiraExpiryDate} className="input-modern" ariaLabel="PSIRA expiry" futureOnly />
                </div>
                <div>
                  <label className="block text-sm font-medium text-security-navy-600 mb-1">PSIRA grade</label>
                  <select value={psiraGrade} onChange={(e) => setPsiraGrade(e.target.value)} className="input-modern">
                    <option value="">—</option>
                    <option value="E">E</option>
                    <option value="D">D</option>
                    <option value="C">C</option>
                    <option value="B">B</option>
                    <option value="A">A</option>
                  </select>
                </div>
                <select value={securityServiceType} onChange={(e) => setSecurityServiceType(e.target.value)} className="input-modern sm:col-span-2">
                  <option value="">Nature of security service</option>
                  <option value="guarding">Guarding / Patrolling</option>
                  <option value="close_protection">Close protection / Bodyguard</option>
                  <option value="reaction">Reaction / Response</option>
                  <option value="control_room">Control room / Monitoring</option>
                  <option value="other">Other</option>
                </select>
                <input placeholder="Next of kin 1 – Name" value={nextOfKin1Name} onChange={(e) => setNextOfKin1Name(e.target.value)} className="input-modern" />
                <input placeholder="Next of kin 1 – Phone" value={nextOfKin1Phone} onChange={(e) => setNextOfKin1Phone(e.target.value)} className="input-modern" />
                <input placeholder="Next of kin 2 – Name" value={nextOfKin2Name} onChange={(e) => setNextOfKin2Name(e.target.value)} className="input-modern" />
                <input placeholder="Next of kin 2 – Phone" value={nextOfKin2Phone} onChange={(e) => setNextOfKin2Phone(e.target.value)} className="input-modern" />
                <input placeholder="Next of kin 3 – Name" value={nextOfKin3Name} onChange={(e) => setNextOfKin3Name(e.target.value)} className="input-modern" />
                <input placeholder="Next of kin 3 – Phone" value={nextOfKin3Phone} onChange={(e) => setNextOfKin3Phone(e.target.value)} className="input-modern" />
                <div className="sm:col-span-2 space-y-2">
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={residedOutsideSA === true} onChange={(e) => setResidedOutsideSA(e.target.checked ? true : "")} />
                    Resided outside SA 1+ year in last 10 years
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={militaryPoliceService === true} onChange={(e) => setMilitaryPoliceService(e.target.checked ? true : "")} />
                    Military / Police / Intelligence service
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={criminalInvestigation === true} onChange={(e) => setCriminalInvestigation(e.target.checked ? true : "")} />
                    Criminal investigation pending
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={mentallyUnstable === true} onChange={(e) => setMentallyUnstable(e.target.checked ? true : "")} />
                    Ever declared mentally unstable
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={trainingCompleted === true} onChange={(e) => setTrainingCompleted(e.target.checked ? true : "")} />
                    Accredited training completed
                  </label>
                </div>
              </div>
            </section>
            )}

            <div className={clsx("flex gap-3 pt-2", !canDeleteEmployees && "flex-wrap")}>
              <button
                type="button"
                onClick={onClose}
                className="flex-1 btn-secondary"
              >
                Cancel
              </button>
              <button type="submit" disabled={saving} className="flex-1 btn-primary">
                {saving ? "Saving..." : "Save changes"}
              </button>
              {canDeleteEmployees && (
                <button
                  type="button"
                  onClick={async () => {
                    const confirmed = await confirm({
                      title: "Offboard and archive team member?",
                      message: `${firstName} ${lastName} will be marked offboarded and removed from active assignments. Payroll, attendance, leave, and audit history will be preserved.`,
                      confirmLabel: "Offboard and archive",
                    });
                    if (!confirmed) return;
                    setError("");
                    setDeleting(true);
                    try {
                      const res = await authFetch(`/employees/${employeeId}`, token, { method: "DELETE" });
                      if (!res.ok) {
                        const data = await res.json();
                        throw new Error(data?.message || data?.error || "Failed to archive");
                      }
                      onSuccess();
                      onClose();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Failed to archive team member");
                    } finally {
                      setDeleting(false);
                    }
                  }}
                  disabled={deleting}
                  className="flex-1 btn-destructive"
                >
                  {deleting ? "Archiving..." : "Offboard and archive"}
                </button>
              )}
            </div>
          </form>
        )}
      </Modal>
    </>
  );
}

function StatusModal({
  employee,
  token,
  onClose,
  onSuccess,
}: {
  employee: Employee;
  token: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [selectedStatus, setSelectedStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const validNext = VALID_TRANSITIONS[employee.status] || [];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStatus) return;
    setError("");
    setSaving(true);
    try {
      const res = await authFetch(`/employees/${employee.id}/status`, token, {
        method: "POST",
        body: JSON.stringify({ status: selectedStatus }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.message || "Invalid transition");
      }
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed");
    } finally {
      setSaving(false);
    }
  };

  if (validNext.length === 0) {
    return (
      <Modal
        open={true}
        onClose={onClose}
        title="Employment status"
        size="sm"
        footer={<Button variant="primary" onClick={onClose} className="w-full">Close</Button>}
      >
        <p className="text-sm text-security-navy-600">
          No status transitions available for offboarded team members.
        </p>
      </Modal>
    );
  }

  return (
    <Modal
      open={true}
      onClose={() => { if (!saving) onClose(); }}
      title="Change employment status"
      description={`${employee.firstName} ${employee.lastName}`}
      size="sm"
      closeOnBackdrop={!saving}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && <AlertBanner variant="error">{error}</AlertBanner>}
        <p className="text-sm text-security-navy-600">
          Current: <StatusBadge status={employee.status} />
        </p>
        <select
          value={selectedStatus}
          onChange={(e) => setSelectedStatus(e.target.value)}
          required
          className="input-modern"
        >
          <option value="">Select new status</option>
          {validNext.map((s) => (
            <option key={s} value={s}>
              {s.charAt(0).toUpperCase() + s.slice(1)}
            </option>
          ))}
        </select>
        <div className="flex gap-3">
          <Button variant="secondary" onClick={onClose} disabled={saving} className="flex-1">
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} className="flex-1">
            Update status
          </Button>
        </div>
      </form>
    </Modal>
  );
}
