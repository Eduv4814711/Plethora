import { Prisma } from "@prisma/client";

/**
 * South African Tax & Financial Rules (SARS Value-Added Tax Act 89 of 1991).
 *
 * All monetary arithmetic uses Prisma.Decimal with ROUND_HALF_UP to 2 decimal
 * places (ZAR cents) to eliminate IEEE-754 floating-point rounding drift.
 */

/** Standard South African VAT rate (15% since 1 April 2018, VAT Act §7(1)(a)). */
export const SA_STANDARD_VAT_RATE = new Prisma.Decimal("15.00");

/**
 * SARS VAT Act §20(4) vs §20(5):
 * Consideration >= R5,000 (incl. VAT) requires a Full Tax Invoice containing
 * the recipient's name, address, and VAT registration number (if registered).
 */
export const SA_FULL_TAX_INVOICE_THRESHOLD_ZAR = new Prisma.Decimal("5000.00");

export type TaxPricingMode = "exclusive" | "inclusive";

export function toMoneyDecimal(
  value: Prisma.Decimal | string | number | null | undefined
): Prisma.Decimal {
  return new Prisma.Decimal(value ?? 0);
}

export function roundZarCents(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/**
 * Validates a South African SARS VAT registration number:
 * 10 digits starting with "4" (ignoring spaces or hyphens).
 */
export function isValidSouthAfricanVatNumber(vatNumber: string | null | undefined): boolean {
  if (!vatNumber) return false;
  const digits = vatNumber.replace(/[\s-]+/g, "");
  return /^4\d{9}$/.test(digits);
}

/**
 * Calculates VAT on a VAT-exclusive taxable amount:
 *   vat = round2(taxable * rate / 100)
 *   total = round2(taxable + vat)
 */
export function computeVatFromExclusive(
  taxableAmount: Prisma.Decimal | string | number,
  vatRate: Prisma.Decimal | string | number
): { taxableAmount: Prisma.Decimal; vatAmount: Prisma.Decimal; totalAmount: Prisma.Decimal } {
  const taxable = roundZarCents(toMoneyDecimal(taxableAmount));
  const rate = toMoneyDecimal(vatRate);
  const vatAmount = roundZarCents(taxable.mul(rate).div(100));
  return {
    taxableAmount: taxable,
    vatAmount,
    totalAmount: roundZarCents(taxable.add(vatAmount)),
  };
}

/**
 * Extracts VAT from a VAT-inclusive amount using the SARS tax fraction:
 *   vat = round2(inclusive * rate / (100 + rate))   [e.g. 15 / 115]
 *   taxable = round2(inclusive - vat)
 */
export function extractVatFromInclusive(
  inclusiveAmount: Prisma.Decimal | string | number,
  vatRate: Prisma.Decimal | string | number
): { taxableAmount: Prisma.Decimal; vatAmount: Prisma.Decimal; totalAmount: Prisma.Decimal } {
  const gross = roundZarCents(toMoneyDecimal(inclusiveAmount));
  const rate = toMoneyDecimal(vatRate);
  if (rate.lte(0)) {
    return { taxableAmount: gross, vatAmount: new Prisma.Decimal(0), totalAmount: gross };
  }
  const divisor = new Prisma.Decimal(100).add(rate);
  const vatAmount = roundZarCents(gross.mul(rate).div(divisor));
  return {
    taxableAmount: roundZarCents(gross.sub(vatAmount)),
    vatAmount,
    totalAmount: gross,
  };
}

/**
 * Pro-rates a monthly contract rate for partial-month service delivery
 * (e.g. guard or site starting/ending mid-month).
 */
export function prorateMonthlyAmount(
  monthlyRate: Prisma.Decimal | string | number,
  activeDays: number,
  totalDaysInMonth: number
): Prisma.Decimal {
  if (totalDaysInMonth <= 0 || activeDays <= 0) return new Prisma.Decimal(0);
  if (activeDays >= totalDaysInMonth) return roundZarCents(toMoneyDecimal(monthlyRate));
  return roundZarCents(
    toMoneyDecimal(monthlyRate).mul(activeDays).div(totalDaysInMonth)
  );
}

/**
 * Under SARS VAT Act §20(1) & §68, only a VAT-registered vendor may issue a
 * "TAX INVOICE". Non-VAT-registered suppliers must issue a plain "INVOICE".
 */
export function resolveInvoiceDocumentTitle(params: {
  supplierVatNumber?: string | null;
}): "TAX INVOICE" | "INVOICE" {
  return params.supplierVatNumber?.trim() ? "TAX INVOICE" : "INVOICE";
}

export interface SaTaxComplianceReport {
  compliant: boolean;
  isFullTaxInvoiceRequired: boolean;
  supplierVatRegistered: boolean;
  warnings: string[];
}

/**
 * Evaluates an invoice against SARS VAT Act §20 requirements.
 */
export function evaluateSaTaxInvoiceCompliance(params: {
  supplierVatNumber?: string | null;
  supplierAddress?: string | null;
  clientVatNumber?: string | null;
  clientAddress?: string | null;
  vatRate: Prisma.Decimal | string | number;
  totalAmount: Prisma.Decimal | string | number;
}): SaTaxComplianceReport {
  const warnings: string[] = [];
  const rate = toMoneyDecimal(params.vatRate);
  const total = toMoneyDecimal(params.totalAmount);
  const supplierVat = params.supplierVatNumber?.trim() ?? "";
  const supplierVatRegistered = supplierVat.length > 0;
  const isFullTaxInvoiceRequired = total.gte(SA_FULL_TAX_INVOICE_THRESHOLD_ZAR);

  if (rate.gt(0) && !supplierVatRegistered) {
    warnings.push(
      "VAT is charged without a supplier SARS VAT registration number configured on the company profile (VAT Act §20)."
    );
  } else if (supplierVatRegistered && !isValidSouthAfricanVatNumber(supplierVat)) {
    warnings.push(
      `Supplier VAT number "${supplierVat}" does not match the 10-digit SARS format (4xxxxxxxxx).`
    );
  }

  if (supplierVatRegistered && !params.supplierAddress?.trim()) {
    warnings.push("Supplier physical/postal address is required on a SARS Tax Invoice (§20(4)(b)).");
  }

  if (supplierVatRegistered && isFullTaxInvoiceRequired) {
    if (!params.clientAddress?.trim()) {
      warnings.push(
        "Full Tax Invoice (>= R5,000): Client billing address is required under SARS VAT Act §20(4)(c)."
      );
    }
    if (!params.clientVatNumber?.trim()) {
      warnings.push(
        "Full Tax Invoice (>= R5,000): Client VAT number should be recorded if the client is VAT-registered (§20(4)(c))."
      );
    } else if (!isValidSouthAfricanVatNumber(params.clientVatNumber)) {
      warnings.push(
        `Client VAT number "${params.clientVatNumber}" does not match the 10-digit SARS format (4xxxxxxxxx).`
      );
    }
  }

  return {
    compliant: warnings.length === 0,
    isFullTaxInvoiceRequired,
    supplierVatRegistered,
    warnings,
  };
}
