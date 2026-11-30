"use client";

import { formatCurrency } from "@/lib/currency";

export interface TotalsPreview {
  subtotal: number;
  discount: number;
  taxable: number;
  vatAmount: number;
  total: number;
}

/**
 * Parses a decimal string or number into an exact scaled integer at `scale` decimal places.
 * Avoids IEEE-754 floating-point fraction drift (e.g. 100.10 * 15 / 100 === 15.014999...).
 */
function toScaledInt(raw: string | number | null | undefined, scale: number): number {
  const str = String(raw ?? "0").trim();
  if (!str || !/^-?\d+(?:\.\d+)?$/.test(str)) return 0;
  const neg = str.startsWith("-");
  const unsigned = neg ? str.slice(1) : str;
  const [intPart = "0", fracPart = ""] = unsigned.split(".");
  const paddedFrac = (fracPart + "0".repeat(scale)).slice(0, scale);
  const val = Number(intPart + paddedFrac);
  return neg ? -val : val;
}

/** Divides integer `numerator` by `denominator` using South African ROUND_HALF_UP. */
function divRoundHalfUp(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  const neg = (numerator < 0) !== (denominator < 0);
  const absNum = Math.abs(numerator);
  const absDen = Math.abs(denominator);
  const q = Math.floor(absNum / absDen);
  const r = absNum % absDen;
  const rounded = r * 2 >= absDen ? q + 1 : q;
  return neg ? -rounded : rounded;
}

/** Exact line total rounded half-up to ZAR cents (matches Prisma.Decimal ROUND_HALF_UP). */
export function computeLineTotalCents(
  quantity: string | number,
  unitAmount: string | number
): number {
  // quantity (scale 2) * unitAmount (scale 2) -> scale 4; round half-up to scale 2 (cents)
  const qty = toScaledInt(quantity, 2);
  const price = toScaledInt(unitAmount, 2);
  return divRoundHalfUp(qty * price, 100);
}

/**
 * Client-side preview of a document's totals using exact integer-cent arithmetic
 * matching the API's Prisma.Decimal ROUND_HALF_UP rules (SARS VAT Act 89 of 1991).
 */
export function computeTotalsPreview(
  lines: readonly { quantity: string | number; unitAmount: string | number }[],
  discountAmount: string | number,
  vatRate: string | number,
  taxMode: "exclusive" | "inclusive" = "exclusive"
): TotalsPreview {
  let subtotalCents = 0;
  for (const line of lines) {
    subtotalCents += computeLineTotalCents(line.quantity, line.unitAmount);
  }
  const discountCents = toScaledInt(discountAmount, 2);
  const netAfterDiscountCents = subtotalCents - discountCents;
  const vatRateBps = toScaledInt(vatRate, 2); // 15.00% -> 1500

  let taxableCents: number;
  let vatCents: number;
  let totalCents: number;

  if (taxMode === "inclusive") {
    totalCents = netAfterDiscountCents;
    if (vatRateBps <= 0) {
      vatCents = 0;
      taxableCents = totalCents;
    } else {
      vatCents = divRoundHalfUp(totalCents * vatRateBps, 10_000 + vatRateBps);
      taxableCents = totalCents - vatCents;
    }
  } else {
    taxableCents = netAfterDiscountCents;
    vatCents = divRoundHalfUp(taxableCents * vatRateBps, 10_000);
    totalCents = taxableCents + vatCents;
  }

  return {
    subtotal: subtotalCents / 100,
    discount: discountCents / 100,
    taxable: taxableCents / 100,
    vatAmount: vatCents / 100,
    total: totalCents / 100,
  };
}

export function DocumentTotals({
  totals,
  currency,
  vatRate,
  amountPaid,
  amountDue,
}: {
  totals: TotalsPreview;
  currency?: string;
  vatRate: string | number;
  amountPaid?: string | null;
  amountDue?: string | null;
}) {
  const row = (label: string, value: string, strong = false) => (
    <div
      className={
        strong
          ? "flex justify-between border-t border-security-navy-200 pt-2 text-base font-bold text-security-navy-900"
          : "flex justify-between text-sm text-security-navy-700"
      }
    >
      <span>{label}</span>
      <span className="font-mono tabular-nums">{value}</span>
    </div>
  );

  return (
    <div className="ml-auto w-full max-w-xs space-y-1.5">
      {row("Subtotal (Excl. VAT)", formatCurrency(totals.subtotal, { currency }))}
      {totals.discount !== 0 && row("Less: Discount", `-${formatCurrency(totals.discount, { currency })}`)}
      {totals.discount !== 0 && row("Taxable Value (Excl. VAT)", formatCurrency(totals.taxable, { currency }))}
      {row(`VAT (${vatRate}%)`, formatCurrency(totals.vatAmount, { currency }))}
      {row("Total (Incl. VAT)", formatCurrency(totals.total, { currency }), true)}
      {amountPaid != null && row("Paid", formatCurrency(amountPaid, { currency }))}
      {amountDue != null && row("Balance due", formatCurrency(amountDue, { currency }))}
    </div>
  );
}
