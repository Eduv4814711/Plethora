import { describe, expect, it } from "vitest";
import { computeTotalsPreview } from "../../app/(dashboard)/billing/_components/document-totals";

describe("Frontend DocumentTotals exact ZAR cent rounding", () => {
  it("rounds 100.10 @ 15% VAT half-up to 15.02 (matching server Prisma.Decimal, avoiding IEEE-754 15.01 bug)", () => {
    const totals = computeTotalsPreview([{ quantity: "1", unitAmount: "100.10" }], "0", "15.00");
    expect(totals.subtotal).toBe(100.1);
    expect(totals.vatAmount).toBe(15.02);
    expect(totals.total).toBe(115.12);
  });

  it("applies discount before VAT in exclusive mode", () => {
    const totals = computeTotalsPreview(
      [
        { quantity: "2", unitAmount: "500.00" },
        { quantity: "1", unitAmount: "500.00" },
      ],
      "500.00",
      "15.00"
    );
    expect(totals.subtotal).toBe(1500);
    expect(totals.discount).toBe(500);
    expect(totals.taxable).toBe(1000);
    expect(totals.vatAmount).toBe(150);
    expect(totals.total).toBe(1150);
  });

  it("extracts VAT accurately in inclusive mode (15/115)", () => {
    const totals = computeTotalsPreview([{ quantity: "1", unitAmount: "1150.00" }], "0", "15.00", "inclusive");
    expect(totals.taxable).toBe(1000);
    expect(totals.vatAmount).toBe(150);
    expect(totals.total).toBe(1150);
  });
});
