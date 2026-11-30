import { describe, expect, it } from "vitest";
import {
  computeVatFromExclusive,
  evaluateSaTaxInvoiceCompliance,
  extractVatFromInclusive,
  isValidSouthAfricanVatNumber,
  prorateMonthlyAmount,
  resolveInvoiceDocumentTitle,
  SA_STANDARD_VAT_RATE,
} from "../sa-tax-rules.js";
import { computeDocumentTotals } from "../../services/client-billing.service.js";

describe("South African Tax & Financial Rules (SARS VAT Act 89 of 1991)", () => {
  it("uses 15% as standard South African VAT rate", () => {
    expect(SA_STANDARD_VAT_RATE.toString()).toBe("15");
  });

  it("validates 10-digit SARS VAT numbers starting with 4", () => {
    expect(isValidSouthAfricanVatNumber("4123456789")).toBe(true);
    expect(isValidSouthAfricanVatNumber("412-345-6789")).toBe(true);
    expect(isValidSouthAfricanVatNumber("3123456789")).toBe(false);
    expect(isValidSouthAfricanVatNumber("412345")).toBe(false);
    expect(isValidSouthAfricanVatNumber(null)).toBe(false);
  });

  it("calculates exclusive VAT with ROUND_HALF_UP to ZAR cents", () => {
    const res = computeVatFromExclusive("100.10", "15.00");
    expect(res.taxableAmount.toString()).toBe("100.1");
    expect(res.vatAmount.toString()).toBe("15.02"); // 15.015 -> 15.02
    expect(res.totalAmount.toString()).toBe("115.12");
  });

  it("extracts inclusive VAT using the SARS 15/115 tax fraction", () => {
    const res = extractVatFromInclusive("1150.00", "15.00");
    expect(res.taxableAmount.toString()).toBe("1000");
    expect(res.vatAmount.toString()).toBe("150");
    expect(res.totalAmount.toString()).toBe("1150");

    const totals = computeDocumentTotals([{ lineTotal: "115.00" }], 0, "15.00", "inclusive");
    expect(totals.taxableAmount.toString()).toBe("100");
    expect(totals.vatAmount.toString()).toBe("15");
    expect(totals.totalAmount.toString()).toBe("115");
  });

  it("pro-rates partial-month guarding contracts accurately", () => {
    expect(prorateMonthlyAmount("12500.00", 15, 30).toString()).toBe("6250");
    expect(prorateMonthlyAmount("10000.00", 10, 31).toString()).toBe("3225.81");
    expect(prorateMonthlyAmount("10000.00", 31, 31).toString()).toBe("10000");
  });

  it("titles document TAX INVOICE only when supplier has a VAT number", () => {
    expect(resolveInvoiceDocumentTitle({ supplierVatNumber: "4123456789" })).toBe("TAX INVOICE");
    expect(resolveInvoiceDocumentTitle({ supplierVatNumber: "" })).toBe("INVOICE");
    expect(resolveInvoiceDocumentTitle({ supplierVatNumber: null })).toBe("INVOICE");
  });

  it("flags SARS §20 compliance warnings for missing VAT numbers or >= R5,000 Full Tax Invoice gaps", () => {
    const nonVatChargingVat = evaluateSaTaxInvoiceCompliance({
      supplierVatNumber: null,
      vatRate: 15,
      totalAmount: 1150,
    });
    expect(nonVatChargingVat.compliant).toBe(false);
    expect(nonVatChargingVat.warnings[0]).toMatch(/without a supplier SARS VAT/i);

    const fullInvoiceMissingClientVat = evaluateSaTaxInvoiceCompliance({
      supplierVatNumber: "4123456789",
      supplierAddress: "123 Rivonia Rd, Sandton",
      clientAddress: "45 West St, Durban",
      clientVatNumber: null,
      vatRate: 15,
      totalAmount: 5000,
    });
    expect(fullInvoiceMissingClientVat.isFullTaxInvoiceRequired).toBe(true);
    expect(fullInvoiceMissingClientVat.compliant).toBe(false);
    expect(fullInvoiceMissingClientVat.warnings[0]).toMatch(/Client VAT number/i);

    const fullyCompliant = evaluateSaTaxInvoiceCompliance({
      supplierVatNumber: "4123456789",
      supplierAddress: "123 Rivonia Rd, Sandton",
      clientAddress: "45 West St, Durban",
      clientVatNumber: "4987654321",
      vatRate: 15,
      totalAmount: 17250,
    });
    expect(fullyCompliant.compliant).toBe(true);
    expect(fullyCompliant.warnings).toHaveLength(0);
  });
});
