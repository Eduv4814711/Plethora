import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Prisma } from "@prisma/client";
import type { BillingPartyDetails } from "./billing-pdf.service.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
let cachedQuickBophaDataUri: string | null | undefined;

function getQuickBophaLogoDataUri(): string | null {
  if (cachedQuickBophaDataUri !== undefined) return cachedQuickBophaDataUri;
  const candidates = [
    join(__dirname, "..", "templates", "quick-bopha-logo.jpg"),
    join(__dirname, "..", "..", "src", "templates", "quick-bopha-logo.jpg"),
  ];
  for (const filePath of candidates) {
    try {
      const buf = readFileSync(filePath);
      cachedQuickBophaDataUri = `data:image/jpeg;base64,${buf.toString("base64")}`;
      return cachedQuickBophaDataUri;
    } catch {
      // try next path
    }
  }
  cachedQuickBophaDataUri = null;
  return null;
}

export interface BillingBrandTheme {
  primaryColor: string;
  accentColor: string;
  mutedColor: string;
}

export const QUICK_BOPHA_THEME: BillingBrandTheme = {
  primaryColor: "#0B1445", // Deep Shield Navy
  accentColor: "#DC1414",  // Crimson Banner Red
  mutedColor: "#64748B",   // Metallic Slate
};

/** The company columns every branded PDF header needs. */
export type BrandingCompanyRow = {
  name: string;
  legalName: string | null;
  address: string | null;
  email: string | null;
  phone: string | null;
  vatNumber: string | null;
  registrationNumber: string | null;
  logoUrl: string | null;
  settings: Prisma.JsonValue | null;
};

export const BRANDING_COMPANY_SELECT = {
  name: true,
  legalName: true,
  address: true,
  email: true,
  phone: true,
  vatNumber: true,
  registrationNumber: true,
  logoUrl: true,
  settings: true,
} as const;

export function resolvePdfLogoUrl(company: Pick<BrandingCompanyRow, "name" | "logoUrl">): string | null {
  const raw = company.logoUrl?.trim();
  if (raw) {
    if (raw === "/brand/quick-bopha-logo.jpg") {
      return getQuickBophaLogoDataUri() ?? raw;
    }
    return raw;
  }
  if (/quick\s*bopha/i.test(company.name)) {
    return getQuickBophaLogoDataUri();
  }
  return null;
}

export function brandThemeFrom(company: Pick<BrandingCompanyRow, "settings">): BillingBrandTheme {
  const settings = company.settings as {
    billing?: { brandTheme?: Partial<BillingBrandTheme> };
  } | null;
  const custom = settings?.billing?.brandTheme;
  return {
    primaryColor:
      typeof custom?.primaryColor === "string" && /^#[0-9a-fA-F]{6}$/.test(custom.primaryColor)
        ? custom.primaryColor
        : QUICK_BOPHA_THEME.primaryColor,
    accentColor:
      typeof custom?.accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(custom.accentColor)
        ? custom.accentColor
        : QUICK_BOPHA_THEME.accentColor,
    mutedColor:
      typeof custom?.mutedColor === "string" && /^#[0-9a-fA-F]{6}$/.test(custom.mutedColor)
        ? custom.mutedColor
        : QUICK_BOPHA_THEME.mutedColor,
  };
}

export function issuerFrom(company: BrandingCompanyRow): BillingPartyDetails {
  return {
    name: company.name,
    legalName: company.legalName,
    address: company.address,
    email: company.email,
    phone: company.phone,
    vatNumber: company.vatNumber,
    registrationNumber: company.registrationNumber,
    logoUrl: resolvePdfLogoUrl(company),
  };
}

/** Currency symbol/code from company settings; the templates prefix amounts with it. */
export function currencyFrom(company: Pick<BrandingCompanyRow, "settings">): string {
  const settings = company.settings as { currency?: unknown } | null;
  return typeof settings?.currency === "string" && settings.currency.trim()
    ? settings.currency.trim()
    : "R";
}

/** Filenames end up in a Content-Disposition header — keep them boring. */
export function safeFilenamePart(value: string, fallback: string): string {
  return value.replace(/[^a-zA-Z0-9-_ ]/g, "").trim() || fallback;
}
