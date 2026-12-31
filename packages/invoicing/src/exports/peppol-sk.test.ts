import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { INVOICE_PAYMENT_INSTRUCTIONS } from "@stll/api-contract/billing";
import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { exportRecord } from "./exports.fixtures";
import { buildIsdocFiles } from "./isdoc";
import { buildPeppolSkFiles } from "./peppol-sk";
import { buildUblFiles } from "./ubl";

const seller = {
  name: "Stella Legal s. r. o.",
  registrationNumber: "12345678",
  taxId: "2120123456",
  vatId: "SK2120123456",
  addressLine1: "Dunajská 1",
  city: "Bratislava",
  postalCode: "811 08",
  country: "SK",
  iban: "SK3112000000198742637541",
  bic: "TATRSKBX",
  homeCurrency: "EUR",
};

const buyer = {
  name: "Klient s. r. o.",
  registrationNumber: "87654321",
  taxId: "2020876543",
  vatId: "SK2020876543",
  addressLine1: "Hlavná 2",
  city: "Košice",
  postalCode: "040 01",
  country: "SK",
};

const peppolRecord = (seed: Parameters<typeof exportRecord>[0]) =>
  exportRecord({
    currency: "EUR",
    seller,
    buyer,
    scope: {
      type: "matter",
      matter: { id: "matter", name: "Advice", reference: null },
    },
    ...seed,
  });

const contentOf = (record: ReturnType<typeof peppolRecord>): string =>
  buildPeppolSkFiles([record]).unwrap().at(0)?.content ?? "";

const values = (xml: string, tag: string): number[] =>
  [
    ...xml.matchAll(new RegExp(`<${tag}[^>]*>(-?\\d+\\.\\d+)</${tag}>`, "gu")),
  ].map((match) => Number(match[1]));

describe("Peppol BIS Billing 3.0 for Slovak sellers", () => {
  test("golden: domestic invoice carries identifiers, payment, units, VAT, and balanced totals", () => {
    const xml = contentOf(
      peppolRecord({
        number: "2027-001",
        reference: "PO-7",
        lines: [
          {
            description: "Legal advice",
            quantity: "2.5000",
            unit: "hours",
            unitPriceMinor: cents(10_000),
            netAmountMinor: cents(25_000),
            vatRateBps: 2300,
          },
          {
            description: "Fixed fee",
            unit: "service",
            netAmountMinor: cents(10_000),
            vatRateBps: 2300,
          },
        ],
      }),
    );
    expect(xml).toMatchSnapshot();
    expect(xml).toContain('schemeID="0245">2120123456');
    expect(xml).toContain('schemeID="0245">2020876543');
    expect(xml).not.toContain('schemeID="9950"');
    expect(xml).toContain("<cbc:BuyerReference>PO-7</cbc:BuyerReference>");
    expect(xml).toContain("<cbc:PaymentMeansCode>58</cbc:PaymentMeansCode>");
    expect(xml).toContain('unitCode="HUR"');
    expect(xml).toContain('unitCode="C62"');
    expect(xml).toContain("<cbc:ID>S</cbc:ID>");
    const declaredLineTotal = values(xml, "cbc:LineExtensionAmount").at(-3);
    expect(declaredLineTotal).toBeDefined();
    if (declaredLineTotal !== undefined) {
      expect(
        values(xml, "cbc:LineExtensionAmount")
          .slice(-2)
          .reduce((a, b) => a + b, 0),
      ).toBe(declaredLineTotal);
    }
  });

  test("keeps the Slovak profile's variable symbol with a foreign account", () => {
    const xml = contentOf(
      peppolRecord({
        number: "2027-001",
        reference: "PO-7",
        seller: { ...seller, iban: "DE89370400440532013000" },
        lines: [
          {
            description: "Advice",
            netAmountMinor: cents(10_000),
            vatRateBps: 2300,
          },
        ],
      }),
    );
    expect(xml).toContain("<cbc:PaymentID>2027001</cbc:PaymentID>");
    expect(xml).toContain("<cbc:BuyerReference>PO-7</cbc:BuyerReference>");
  });

  test("golden: reverse charge carries AE and its VATEX code", () => {
    const xml = contentOf(
      peppolRecord({
        number: "2027-002",
        // Domestic reverse charge (zákon 222/2004 Z. z. § 69): both parties are Slovak.
        buyer: { ...buyer, name: "Domestic reverse-charge buyer" },
        lines: [
          {
            description: "EU advice",
            netAmountMinor: cents(20_000),
            vatTreatment: "reverse_charge",
            vatRateBps: 0,
          },
        ],
      }),
    );
    expect(xml).toMatchSnapshot();
    expect(xml).toContain("<cbc:ID>AE</cbc:ID>");
    expect(xml).toContain(
      "<cbc:TaxExemptionReasonCode>VATEX-EU-AE</cbc:TaxExemptionReasonCode>",
    );
  });

  test("golden: exemption carries the stored statutory basis", () => {
    const xml = contentOf(
      peppolRecord({
        number: "2027-003",
        lines: [
          {
            description: "Exempt service",
            netAmountMinor: cents(5000),
            vatTreatment: "exempt",
            vatRateBps: 0,
            exemptionReason: "§ 38 zákona o DPH",
          },
        ],
      }),
    );
    expect(xml).toMatchSnapshot();
    expect(xml).toContain("<cbc:ID>E</cbc:ID>");
    expect(xml).toContain(
      "<cbc:TaxExemptionReason>§ 38 zákona o DPH</cbc:TaxExemptionReason>",
    );
  });

  test("golden: credit note references the corrected invoice and date", () => {
    const xml = contentOf(
      peppolRecord({
        number: "2027-004",
        documentType: "credit_note",
        originalNumber: "2027-001",
        originalIssueDate: "2027-01-05",
        dueDate: null,
        lines: [
          {
            description: "Correction",
            netAmountMinor: cents(-10_000),
            vatRateBps: 2300,
          },
        ],
      }),
    );
    expect(xml).toMatchSnapshot();
    expect(xml).toStartWith(
      '<?xml version="1.0" encoding="UTF-8"?>\n<CreditNote ',
    );
    expect(xml).toContain(
      "<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>",
    );
    expect(xml).toContain(
      "<cac:InvoiceDocumentReference><cbc:ID>2027-001</cbc:ID><cbc:IssueDate>2027-01-05</cbc:IssueDate>",
    );
  });

  const { taxId: _sellerTaxId, ...sellerWithoutTaxId } = seller;
  const { taxId: _buyerTaxId, ...buyerWithoutTaxId } = buyer;
  const { iban: _sellerIban, ...sellerWithoutIban } = seller;
  const { vatId: _sellerVatId, ...sellerWithoutVatId } = seller;
  const { country: _buyerCountry, ...buyerWithoutCountry } = buyer;
  const {
    registrationNumber: _sellerRegistration,
    ...sellerWithoutRegistration
  } = seller;
  const {
    vatId: _buyerVatId,
    registrationNumber: _buyerRegistration,
    ...buyerWithoutIdentifiers
  } = buyer;
  const invalidRecords: readonly (readonly [
    string,
    () => ReturnType<typeof peppolRecord>,
  ])[] = [
    [
      "seller DIČ",
      () =>
        peppolRecord({
          number: "invalid",
          seller: sellerWithoutTaxId,
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "buyer DIČ",
      () =>
        peppolRecord({
          number: "invalid",
          buyer: buyerWithoutTaxId,
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "seller IBAN",
      () =>
        peppolRecord({
          number: "invalid",
          seller: sellerWithoutIban,
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "EUR",
      () =>
        peppolRecord({
          number: "invalid",
          currency: "CZK",
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "advance invoices",
      () =>
        peppolRecord({
          number: "invalid",
          documentType: "advance",
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "cannot be mixed",
      () =>
        peppolRecord({
          number: "invalid",
          lines: [
            {
              description: "Outside",
              netAmountMinor: cents(100),
              vatTreatment: "outside_scope" as const,
            },
            { description: "VAT", netAmountMinor: cents(100) },
          ],
        }),
    ],
    [
      "non-VAT-payer",
      () =>
        peppolRecord({
          number: "invalid",
          seller: sellerWithoutVatId,
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "buyer name is required",
      () =>
        peppolRecord({
          number: "invalid",
          buyer: { ...buyer, name: "" },
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "buyer country is required",
      () =>
        peppolRecord({
          number: "invalid",
          buyer: buyerWithoutCountry,
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "needs the buyer's IČ DPH or IČO",
      () =>
        peppolRecord({
          number: "invalid",
          buyer: buyerWithoutIdentifiers,
          lines: [
            {
              description: "Reverse charge",
              netAmountMinor: cents(100),
              vatTreatment: "reverse_charge" as const,
            },
          ],
        }),
    ],
    [
      "seller IČO",
      () =>
        peppolRecord({
          number: "invalid",
          seller: sellerWithoutRegistration,
          lines: [
            {
              description: "Outside the scope",
              netAmountMinor: cents(100),
              vatTreatment: "outside_scope" as const,
            },
          ],
        }),
    ],
    [
      "covers buyers in Slovakia",
      () =>
        peppolRecord({
          number: "invalid",
          buyer: { ...buyer, country: "DE", vatId: "DE123456789" },
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
    [
      "different exemption bases",
      () =>
        peppolRecord({
          number: "invalid",
          lines: [
            {
              description: "Exempt one",
              netAmountMinor: cents(100),
              vatTreatment: "exempt" as const,
              exemptionReason: "§ 37",
            },
            {
              description: "Exempt two",
              netAmountMinor: cents(100),
              vatTreatment: "exempt" as const,
              exemptionReason: "§ 39",
            },
          ],
        }),
    ],
    ["at least one line", () => peppolRecord({ number: "invalid", lines: [] })],
    [
      "only for sellers in Slovakia",
      () =>
        peppolRecord({
          number: "invalid",
          seller: { ...seller, country: "CZ" },
          lines: [{ description: "Work", netAmountMinor: cents(100) }],
        }),
    ],
  ];

  test.each(invalidRecords)(
    "refuses invalid input: %s",
    (message, makeRecord) => {
      const record = makeRecord();
      const result = buildPeppolSkFiles([record]);
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error.message).toContain(message);
      }
    },
  );

  test("carries the due date at document level only, as Peppol BIS expects", () => {
    const xml = contentOf(
      peppolRecord({
        number: "2027-010",
        lines: [{ description: "Work", netAmountMinor: cents(100) }],
      }),
    );
    expect(xml).toContain("<cbc:DueDate>");
    expect(xml).not.toContain("<cbc:PaymentDueDate>");
  });

  test("exports a supply taxed at the pre-2025 20 % rate and its correction", () => {
    const invoice = contentOf(
      peppolRecord({
        number: "2024-090",
        lines: [
          {
            description: "Advice in 2024",
            netAmountMinor: cents(10_000),
            vatRateBps: 2000,
          },
        ],
      }),
    );
    expect(invoice).toContain("<cbc:Percent>20</cbc:Percent>");
    const credit = contentOf(
      peppolRecord({
        number: "2027-CN-001",
        documentType: "credit_note",
        originalNumber: "2024-090",
        originalIssueDate: "2024-12-10",
        dueDate: null,
        lines: [
          {
            description: "Correction of 2024 advice",
            netAmountMinor: cents(-10_000),
            vatRateBps: 2000,
          },
        ],
      }),
    );
    expect(credit).toContain("<cbc:Percent>20</cbc:Percent>");
  });

  test("generated line sets keep document line totals equal at two decimals", async () => {
    await assertProperty(
      "generated line sets keep document line totals equal at two decimals",
      fc.property(
        fc.array(fc.integer({ min: 1, max: 1_000_000 }), {
          minLength: 1,
          maxLength: 20,
        }),
        (amounts) => {
          const xml = contentOf(
            peppolRecord({
              number: "property",
              lines: amounts.map((amount, index) => ({
                description: `Line ${String(index + 1)}`,
                netAmountMinor: cents(amount),
                vatRateBps: 2300,
              })),
            }),
          );
          const extensions = values(xml, "cbc:LineExtensionAmount");
          const total = extensions.at(-amounts.length - 1);
          const lineSum = extensions
            .slice(-amounts.length)
            .reduce((sum, amount) => sum + amount, 0);
          expect(total).toBeDefined();
          if (total !== undefined) {
            expect(lineSum.toFixed(2)).toBe(total.toFixed(2));
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("Peppol BIS Billing 3.0 final invoices after advances", () => {
  test("deducts a paid advance as an allowance in its VAT category and references it", () => {
    const xml = contentOf(
      peppolRecord({
        number: "2027-014",
        lines: [
          {
            description: "Právne služby za október",
            netAmountMinor: cents(100_000),
            vatRateBps: 2300,
          },
        ],
        advanceDeductions: [
          {
            advanceNumber: "ZF-2027-003",
            advanceIssueDate: "2027-09-01",
            vatRateBps: 2300,
            vatTreatment: "domestic_vat",
            netAmountMinor: cents(40_000),
            vatAmountMinor: cents(9200),
            grossAmountMinor: cents(49_200),
          },
        ],
      }),
    );
    expect(xml).toContain(
      "<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>ZF-2027-003</cbc:ID><cbc:IssueDate>2027-09-01</cbc:IssueDate>",
    );
    expect(xml).toContain("<cbc:ChargeIndicator>false</cbc:ChargeIndicator>");
    // BR-CO-13: tax exclusive is the lines less the allowances; BR-CO-15:
    // tax inclusive is tax exclusive plus the VAT.
    expect(values(xml, "cbc:LineExtensionAmount").at(0)).toBe(1000);
    expect(values(xml, "cbc:AllowanceTotalAmount")).toEqual([400]);
    expect(values(xml, "cbc:TaxExclusiveAmount")).toEqual([600]);
    expect(values(xml, "cbc:TaxableAmount")).toEqual([600]);
    expect(values(xml, "cbc:TaxAmount")).toEqual([138, 138]);
    expect(values(xml, "cbc:TaxInclusiveAmount")).toEqual([738]);
    expect(values(xml, "cbc:PayableAmount")).toEqual([738]);
  });

  test("still refuses the advance document itself", () => {
    const result = buildPeppolSkFiles([
      peppolRecord({
        number: "ZF-2027-003",
        documentType: "advance",
        lines: [
          {
            description: "Záloha na právne služby",
            netAmountMinor: cents(40_000),
            vatRateBps: 2300,
          },
        ],
      }),
    ]);
    expect(result.isErr() ? result.error.message : "").toContain(
      "advance invoices are not supported",
    );
  });
});

// From the ordinary invoices before payment requests. The two S+O UBL
// files failed BR-O-02, BR-O-11 and BR-O-12. Peppol already refused S+O.
// ISDOC represents the fee as a zero rate in all three cases.
const ordinaryFiles = {
  CZ: {
    isdoc: "355abeae93a270842828ed907e387847c8487c33df866db7190edcb9732ae964",
    ubl: {
      E: "a6a729db0a1cf36824a0523201637f16b9fe3a0b5dc5ce887b0a78574934dcb8",
      Z: "709e24ce934badbd8d381c41b7f272b896a4fd85577d11aa8d465622f994149f",
      O: null,
    },
  },
  SK: {
    isdoc: "7773cc2aa499b55df8afd367412e786adae1dbf0c632721cf0fff7aaa8824b04",
    ubl: {
      E: "26863aa58f859f6c38fac9eaddb688549815351f938ed3ccf9d338e248ed0587",
      Z: "4688f907bfadd14615161d97ffe0699fd99db540846e3c0385f7665747c1fa95",
      O: null,
    },
    peppol_sk: {
      E: "b7f4818bb29370c0237a33b88e25552553e7e7a6b3d1940966a98c0da97c2f77",
      Z: "4a99959bbf45cf9bf225d8494165c69620aa26ec2decede4c72fee3211f2328c",
      O: null,
    },
  },
} as const;

const feeCategories = [
  ["E", "exempt"],
  ["Z", "domestic_vat"],
  ["O", "outside_scope"],
] as const;

describe("work and a court fee on the same invoice", () => {
  for (const country of ["CZ", "SK"] as const) {
    const slovak = country === "SK";
    const currency = slovak ? "EUR" : "CZK";
    const gross = slovak ? "6450.00" : "6350.00";
    const fee = slovak ? "Súdny poplatok" : "Soudní poplatek";
    for (const [category, vatTreatment] of feeCategories) {
      const lines = [
        {
          source: "manual",
          description: slovak ? "Právne služby" : "Právní služby",
          netAmountMinor: cents(500_000),
          vatRateBps: slovak ? 2300 : 2100,
          vatTreatment: "domestic_vat",
        },
        {
          source: "expense",
          description: fee,
          netAmountMinor: cents(30_000),
          vatRateBps: 0,
          vatTreatment,
          exemptionReason: category === "E" ? "EXEMPT EXAMPLE" : null,
        },
      ] satisfies Parameters<typeof exportRecord>[0]["lines"];
      const record = exportRecord({
        ...(slovak ? { seller, buyer } : {}),
        number: "20260924",
        currency,
        scope: {
          type: "matter",
          matter: { id: "matter", name: "Advice", reference: null },
        },
        lines,
      });
      const formats = [
        {
          format: "isdoc",
          build: buildIsdocFiles,
          prior: ordinaryFiles[country].isdoc,
        },
        {
          format: "ubl",
          build: buildUblFiles,
          prior: ordinaryFiles[country].ubl[category],
        },
        ...(slovak
          ? [
              {
                format: "peppol_sk",
                build: buildPeppolSkFiles,
                prior: ordinaryFiles.SK.peppol_sk[category],
              },
            ]
          : []),
      ];
      for (const { format, build, prior } of formats) {
        describe(`${country} S+${category} ${format}`, () => {
          test("keeps every conforming original byte for byte", () => {
            const result = build([record]);
            if (prior === null) {
              expect(result.isErr()).toBe(true);
              return;
            }
            const xml = result.unwrap().at(0)?.content ?? "";
            expect(sha256Hex(xml)).toBe(prior);
          });
          // Only a domestic Czech invoice in CZK can request cash or card.
          for (const paymentInstruction of [
            null,
            ...(slovak ? [] : INVOICE_PAYMENT_INSTRUCTIONS),
          ]) {
            test(`keeps both lines and the issued amount for ${paymentInstruction ?? "regular terms"}`, () => {
              const result = build([{ ...record, paymentInstruction }]);
              if (category === "O" && format !== "isdoc") {
                expect(result.isErr() && result.error.message).toMatch(
                  /outside(?:-| the )scope/iu,
                );
                return;
              }
              const xml = result.unwrap().at(0)?.content ?? "";
              expect(xml).toContain(fee);
              if (format === "isdoc") {
                expect(xml).toContain(
                  `<PayableAmount>${gross}</PayableAmount>`,
                );
                expect(xml).toContain("<Percent>0</Percent>");
              } else {
                expect(xml).toContain(
                  `<cbc:PayableAmount currencyID="${currency}">${gross}</cbc:PayableAmount>`,
                );
                expect(xml).toContain("<cbc:ID>S</cbc:ID>");
                expect(xml).toContain(`<cbc:ID>${category}</cbc:ID>`);
              }
              if (paymentInstruction) {
                const tag =
                  format === "isdoc"
                    ? "PaymentMeansCode"
                    : "cbc:PaymentMeansCode";
                expect(xml).toContain(
                  `<${tag}>${paymentInstruction === "cash" ? "10" : "48"}</${tag}>`,
                );
                expect(xml).not.toMatch(
                  /<Details>|<cac:PayeeFinancialAccount>|<cbc:PaymentID>/u,
                );
              }
            });
          }
        });
      }
    }
  }
});
