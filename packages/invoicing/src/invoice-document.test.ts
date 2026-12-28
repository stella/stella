import { describe, expect, test } from "bun:test";

import { cents } from "@stll/money";

import {
  calculateDocumentTotals,
  createInvoiceDocument,
  createSingleLineDocument,
} from "./invoice-document";

const DOCUMENT = {
  documentType: "invoice",
  number: "2026-0148",
  issueDate: "2026-04-30",
  dueDate: "2026-05-14",
  currency: "CZK",
  seller: { name: "Advokátní kancelář Hrubeš a partneři s.r.o." },
  buyer: { name: "Stavby Lužnice a.s." },
  notes: "Spis 14/2026",
} as const;

describe("invoice document totals", () => {
  test("checks measured lines before signing and snapshots their pricing", () => {
    const measurement = {
      quantity: "1.50",
      unit: "h",
      unitPriceMinor: cents(101),
    };
    const line = {
      description: "Consultation",
      measurement,
      netAmountMinor: cents(152),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
    } as const;
    const input = {
      documentType: "credit_note",
      advanceDeductions: [],
      lines: [line],
    } as const;
    const credit = calculateDocumentTotals(input).unwrap();
    expect(credit.lines.at(0)?.netAmountMinor).toBe(cents(-152));
    const original = { ...measurement };
    measurement.quantity = "2";
    expect(credit.lines.at(0)?.measurement).toEqual(original);
    expect(calculateDocumentTotals(input).isErr()).toBe(true);
    for (const invalid of [
      { ...original, unit: "  " },
      { ...original, quantity: "1,5" },
      { ...original, unitPriceMinor: cents(100) },
    ]) {
      expect(
        calculateDocumentTotals({
          ...input,
          lines: [{ ...line, measurement: invalid }],
        }).isErr(),
      ).toBe(true);
    }
  });

  test("calculates Czech 21%, 12%, and 0% VAT rates", () => {
    const result = calculateDocumentTotals({
      documentType: "invoice",
      advanceDeductions: [],
      lines: [
        {
          description: "21%",
          netAmountMinor: cents(10_005),
          vatRateBps: 2100,
          vatTreatment: "domestic_vat",
        },
        {
          description: "12%",
          netAmountMinor: cents(10_005),
          vatRateBps: 1200,
          vatTreatment: "domestic_vat",
        },
        {
          description: "0%",
          netAmountMinor: cents(10_005),
          vatRateBps: 0,
          vatTreatment: "domestic_vat",
        },
      ],
    }).unwrap();

    expect(result.lines.map(({ vatAmountMinor }) => vatAmountMinor)).toEqual([
      cents(2101),
      cents(1201),
      cents(0),
    ]);
    expect(result.totals.grossAmountMinor).toBe(cents(33_317));
  });

  test("rounds VAT on each line before summing by rate", () => {
    const result = calculateDocumentTotals({
      documentType: "invoice",
      advanceDeductions: [],
      lines: [
        {
          description: "First",
          netAmountMinor: cents(1),
          vatRateBps: 5000,
          vatTreatment: "domestic_vat",
        },
        {
          description: "Second",
          netAmountMinor: cents(1),
          vatRateBps: 5000,
          vatTreatment: "domestic_vat",
        },
      ],
    }).unwrap();

    expect(result.totals).toEqual({
      netAmountMinor: cents(2),
      vatAmountMinor: cents(2),
      grossAmountMinor: cents(4),
      vatBreakdown: [
        {
          vatRateBps: 5000,
          vatTreatment: "domestic_vat",
          netAmountMinor: cents(2),
          vatAmountMinor: cents(2),
          grossAmountMinor: cents(4),
        },
      ],
    });
  });

  test("does not add VAT for reverse charge lines", () => {
    const result = calculateDocumentTotals({
      documentType: "invoice",
      advanceDeductions: [],
      lines: [
        {
          description: "Service",
          netAmountMinor: cents(50_000),
          vatRateBps: 2100,
          vatTreatment: "reverse_charge",
        },
      ],
    }).unwrap();

    expect(result.totals.grossAmountMinor).toBe(cents(50_000));
    expect(result.totals.vatAmountMinor).toBe(cents(0));
  });

  test("accepts zero lines and accumulates per-line rounding across many lines", () => {
    const result = calculateDocumentTotals({
      documentType: "invoice",
      advanceDeductions: [],
      lines: [
        {
          description: "Zero",
          netAmountMinor: cents(0),
          vatRateBps: 2100,
          vatTreatment: "domestic_vat",
        },
        ...Array.from({ length: 100 }, (_, index) => ({
          description: `Small ${index}`,
          netAmountMinor: cents(5),
          vatRateBps: 2100,
          vatTreatment: "domestic_vat" as const,
        })),
      ],
    }).unwrap();

    expect(result.totals).toMatchObject({
      netAmountMinor: cents(500),
      vatAmountMinor: cents(100),
      grossAmountMinor: cents(600),
    });
  });

  test("an advance has positive totals and a credit note reverses them", () => {
    const input = {
      number: "DOC-1",
      issueDate: "2026-04-30",
      currency: "CZK",
      seller: { name: "Seller" },
      buyer: { name: "Buyer" },
      description: "Service",
      netAmountMinor: cents(10_000),
      vatRateBps: 2100,
    };
    const advance = createSingleLineDocument({
      ...input,
      documentType: "advance",
    }).unwrap();
    const credit = createSingleLineDocument({
      ...input,
      documentType: "credit_note",
    }).unwrap();

    expect(advance.totals.grossAmountMinor).toBe(cents(12_100));
    expect(credit.totals.grossAmountMinor).toBe(cents(-12_100));
    expect(credit.lines[0]?.grossAmountMinor).toBe(cents(-12_100));
  });

  test("a document keeps its own fields and what each line says", () => {
    const line = {
      description: "Zastoupení před Městským soudem v Praze",
      netAmountMinor: cents(100),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
    } as const;
    const { totals, lines, ...fields } = createInvoiceDocument({
      ...DOCUMENT,
      lines: [line, { ...line, vatTreatment: "reverse_charge" }],
    }).unwrap();
    expect(fields).toEqual(DOCUMENT);
    expect(lines).toEqual([
      { ...line, vatAmountMinor: cents(21), grossAmountMinor: cents(121) },
      {
        ...line,
        vatTreatment: "reverse_charge",
        vatAmountMinor: cents(0),
        grossAmountMinor: cents(100),
      },
    ]);
    expect(totals.grossAmountMinor).toBe(cents(221));
  });

  test("refuses a negative line amount and a VAT rate that is not whole basis points", () => {
    for (const { net, vatRateBps } of [
      { net: -1, vatRateBps: 2100 },
      { net: 100, vatRateBps: -1 },
      { net: 100, vatRateBps: 21.5 },
    ]) {
      expect(
        createSingleLineDocument({
          ...DOCUMENT,
          description: "Porada",
          netAmountMinor: cents(net),
          vatRateBps,
        }).isErr(),
      ).toBe(true);
    }
  });

  test("rejects documents without lines", () => {
    const result = createInvoiceDocument({
      documentType: "invoice",
      number: "INV-1",
      issueDate: "2026-04-30",
      currency: "CZK",
      seller: { name: "Seller" },
      buyer: { name: "Buyer" },
      lines: [],
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe(
        "Invoice document requires at least one line",
      );
    }
  });

  test("rejects a total that exceeds safe minor units", () => {
    expect(() =>
      calculateDocumentTotals({
        documentType: "invoice",
        advanceDeductions: [],
        lines: [
          {
            description: "Large",
            netAmountMinor: cents(Number.MAX_SAFE_INTEGER),
            vatRateBps: 0,
            vatTreatment: "exempt",
          },
          {
            description: "Extra",
            netAmountMinor: cents(1),
            vatRateBps: 0,
            vatTreatment: "exempt",
          },
        ],
      }),
    ).toThrow("safe integer minor units");
  });
});

describe("final invoices with paid advances", () => {
  const invoice = {
    documentType: "invoice",
    number: "INV-1",
    issueDate: "2026-04-30",
    currency: "CZK",
    seller: { name: "Seller" },
    buyer: { name: "Buyer" },
    description: "Service",
    netAmountMinor: cents(10_000),
    vatRateBps: 2100,
  } as const;
  const paid = {
    advanceNumber: "ADV-1",
    advanceIssueDate: "2026-04-01",
    vatRateBps: 2100,
    vatTreatment: "domestic_vat",
    netAmountMinor: cents(5000),
    vatAmountMinor: cents(1050),
    grossAmountMinor: cents(6050),
  } as const;

  test("keeps the original lines and takes each advance bucket off its own rate", () => {
    const reduced = {
      ...paid,
      vatRateBps: 1200,
      vatAmountMinor: cents(600),
      grossAmountMinor: cents(5600),
    };
    const advanceDeductions = [paid, reduced];
    const document = createInvoiceDocument({
      ...invoice,
      lines: [
        {
          description: "A",
          netAmountMinor: cents(10_000),
          vatRateBps: 2100,
          vatTreatment: "domestic_vat",
        },
        {
          description: "B",
          netAmountMinor: cents(5000),
          vatRateBps: 1200,
          vatTreatment: "domestic_vat",
        },
      ],
      advanceDeductions,
    }).unwrap();
    advanceDeductions.pop();
    expect(document.advanceDeductions).toEqual([paid, reduced]);
    expect(document.lines.map((line) => line.grossAmountMinor)).toEqual([
      cents(12_100),
      cents(5600),
    ]);
    expect(document.totals).toMatchObject({
      netAmountMinor: cents(5000),
      vatAmountMinor: cents(1050),
      grossAmountMinor: cents(6050),
    });
    expect(
      document.totals.vatBreakdown.map((row) => row.grossAmountMinor),
    ).toEqual([cents(6050), cents(0)]);
  });

  test("two paid advances settle a single line without changing the original charge", () => {
    const ordinary = createSingleLineDocument(invoice).unwrap();
    expect(ordinary).not.toHaveProperty("advanceDeductions");
    const advanceDeductions = [paid, { ...paid, advanceNumber: "ADV-2" }];
    const settled = createSingleLineDocument({
      ...invoice,
      advanceDeductions,
    }).unwrap();
    expect(settled.lines).toEqual(ordinary.lines);
    expect(settled.advanceDeductions).toEqual(advanceDeductions);
    expect(settled.totals.grossAmountMinor).toBe(cents(0));
  });

  test("rejects deductions on other documents and outside the available VAT bucket", () => {
    for (const documentType of ["advance", "credit_note"] as const) {
      expect(
        createSingleLineDocument({
          ...invoice,
          documentType,
          advanceDeductions: [paid],
        }).isErr(),
      ).toBe(true);
    }
    for (const advanceDeductions of [
      [{ ...paid, vatRateBps: 1200 }],
      [{ ...paid, grossAmountMinor: cents(6051) }],
      [
        paid,
        { ...paid, advanceNumber: "ADV-2" },
        { ...paid, advanceNumber: "ADV-3" },
      ],
    ]) {
      expect(
        createSingleLineDocument({ ...invoice, advanceDeductions }).isErr(),
      ).toBe(true);
    }
  });
});
