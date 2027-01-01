import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { INVOICE_PAYMENT_INSTRUCTIONS } from "@stll/api-contract/billing";
import {
  cents,
  currencyMinorUnitDigits,
  tryToExactMinorUnits,
} from "@stll/money";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { allocateAdvanceDeduction } from "../advance-deduction";
import { calculateDocumentTotals } from "../invoice-document";
import {
  ADVANCE_INVOICE,
  CREDIT_NOTE,
  DOMESTIC_INVOICE,
  EURO_INVOICE,
  exportRecord,
  MIXED_RATES_INVOICE,
} from "./exports.fixtures";
import { buildFlexibeeXml } from "./flexibee";
import { buildIsdocFiles } from "./isdoc";
import { issuedAmounts } from "./issued-amounts";
import { buildLedes1998b } from "./ledes";
import { buildMoneyS3Xml } from "./money-s3";
import { buildPeppolSkFiles } from "./peppol-sk";
import { buildPohodaXml } from "./pohoda";
import {
  amountText,
  effectiveVatRateBps,
  type InvoiceExportRecord,
  invoiceXmlExportConflicts,
  quantityText,
  splitCzechAccountNumber,
  variableSymbolOf,
} from "./record";
import {
  buildEso9Table,
  buildInvoiceLinesTable,
  buildInvoicePaymentsTable,
  buildInvoiceSummaryTable,
  type InvoiceTableCell,
  invoiceWorkbookAmount,
  invoiceWorkbookQuantity,
} from "./tables";
import { buildUblFiles } from "./ubl";

const between = (xml: string, tag: string): string[] =>
  [
    ...xml.matchAll(new RegExp(`<${tag}(?: [^>]*)?>([^<]*)</${tag}>`, "gu")),
  ].map((match) => match[1] ?? "");

describe("issued payment instructions", () => {
  test.each(INVOICE_PAYMENT_INSTRUCTIONS)(
    "a %s request carries the chosen method and the amount at issue",
    (method) => {
      const explicit = {
        ...DOMESTIC_INVOICE,
        paymentInstruction: method,
      };
      const records = [explicit];
      const isdoc = buildIsdocFiles(records).unwrap()[0]?.content ?? "";
      const ubl = buildUblFiles(records).unwrap()[0]?.content ?? "";
      const pohoda = buildPohodaXml(records, "export-1").unwrap();
      const money = buildMoneyS3Xml(records).unwrap();
      const code = method === "cash" ? "10" : "48";
      expect(between(isdoc, "PaymentMeansCode")).toEqual([code]);
      expect(between(isdoc, "PaidAmount")).toEqual(["18335.00"]);
      expect(between(isdoc, "PayableAmount")).toEqual(["18335.00"]);
      expect(between(ubl, "cbc:PaymentMeansCode")).toEqual([code]);
      expect(between(ubl, "cbc:PayableAmount")).toEqual(["18335.00"]);
      expect(between(pohoda, "typ:paymentType")).toEqual([
        method === "cash" ? "cash" : "creditcard",
      ]);
      expect(between(money, "Uhrada")).toEqual([
        method === "cash" ? "hotově" : "platební kartou",
      ]);
      expect(between(money, "Celkem")).toEqual(["18335.00"]);
      expect([isdoc, ubl, pohoda, money].join("")).not.toMatch(
        /<Details>|<VariableSymbol>|<cbc:PaymentID>|<cac:PayeeFinancialAccount>|<cac:CardAccount>|<inv:account>|<inv:symVar>|<VarSymbol>|<Uhrazeno>|GIBACZPX|2000145399|převodem/u,
      );
    },
  );

  test.each(INVOICE_PAYMENT_INSTRUCTIONS)(
    "one unsupported %s request refuses the whole selection in either order",
    (method) => {
      const explicit = {
        ...DOMESTIC_INVOICE,
        number: "20260017",
        paymentInstruction: method,
      };
      for (const records of [
        [DOMESTIC_INVOICE, explicit],
        [explicit, DOMESTIC_INVOICE],
        [explicit, DOMESTIC_INVOICE, { ...explicit, number: "20260018" }],
      ]) {
        const results = [
          [
            buildPeppolSkFiles(records),
            "euro invoices between Slovak sellers and buyers",
          ],
          [buildFlexibeeXml(records), "ABRA Flexi"],
        ] as const;
        for (const [result, reason] of results) {
          expect(result.isErr()).toBe(true);
          if (result.isErr()) {
            expect(result.error.message).toContain(reason);
            expect(result.error.message).not.toContain(explicit.number);
            expect(result.error.message).not.toContain("20260018");
          }
        }
      }
    },
  );

  test("the selection keeps only the affected invoices in order, even with repeated numbers", () => {
    const cash = "cash" as const;
    const other = {
      ...DOMESTIC_INVOICE,
      number: "01",
      paymentInstruction: cash,
      reference: "0000026",
    };
    const referenced = {
      ...DOMESTIC_INVOICE,
      number: "01",
      reference: "A-01",
      paymentInstruction: cash,
    };
    const documents = [other, DOMESTIC_INVOICE, referenced];
    expect(invoiceXmlExportConflicts("isdoc", documents)).toEqual([
      { document: other, reason: "reference" },
      { document: referenced, reason: "reference" },
    ]);
    expect(invoiceXmlExportConflicts("ubl", documents)).toEqual([]);
    for (const rows of [documents, documents.toReversed()]) {
      expect(buildIsdocFiles(rows).isErr()).toBe(true);
      expect(buildMoneyS3Xml(rows).isErr()).toBe(true);
      expect(buildPohodaXml(rows, "export-1").isErr()).toBe(true);
    }
    const files = buildUblFiles(documents).unwrap();
    const first = files.at(0)?.content ?? "";
    expect(between(first, "cbc:PrepaidAmount")).toEqual([]);
    expect(between(first, "cbc:PayableAmount")).toEqual(["18335.00"]);
    expect(between(first, "cbc:BuyerReference")).toEqual(["0000026"]);
    expect(between(files.at(2)?.content ?? "", "cbc:BuyerReference")).toEqual([
      "A-01",
    ]);
  });

  test("a request never substitutes, clips or normalizes a printed identifier", () => {
    const row = { ...DOMESTIC_INVOICE, paymentInstruction: "card" } as const;
    for (const [format, limit] of [
      ["pohoda", 32],
      ["money_s3", 10],
    ] as const) {
      const printed = "1".repeat(limit);
      const exact = { ...row, number: printed };
      const tooLong = { ...row, number: `${printed}0` };
      expect(invoiceXmlExportConflicts(format, [exact, tooLong])).toEqual([
        { document: tooLong, reason: "number" },
      ]);
      const build = (record: InvoiceExportRecord) =>
        format === "pohoda"
          ? buildPohodaXml([record], "cmd")
          : buildMoneyS3Xml([record]);
      expect(build(exact).unwrap()).toContain(`>${printed}<`);
      expect(build(tooLong).isErr()).toBe(true);
    }
    // The PDF treats an empty reference as absent.
    const emptyReference = { ...row, reference: "" };
    expect(buildUblFiles([emptyReference]).unwrap()).toEqual(
      buildUblFiles([row]).unwrap(),
    );
    expect(buildIsdocFiles([emptyReference]).unwrap()).toEqual(
      buildIsdocFiles([row]).unwrap(),
    );
    expect(buildIsdocFiles([{ ...row, number: "" }]).isErr()).toBe(true);
    for (const value of ["   ", "A\rB", "A\u0003B", "A\uFFFFB"]) {
      expect(buildUblFiles([{ ...row, reference: value }]).isErr()).toBe(true);
      expect(buildIsdocFiles([{ ...row, number: value }]).isErr()).toBe(true);
    }
    const packageXml = buildPohodaXml(
      ["A B", "A\tB", "A\nB"].map((number) => ({ ...row, number })),
      "cmd",
    ).unwrap();
    expect(packageXml).toContain('id="A B"');
    expect(packageXml).toContain('id="A&#9;B"');
    expect(packageXml).toContain('id="A&#10;B"');
    const {
      accountNumber: _accountNumber,
      iban: _iban,
      bic: _bic,
      ...seller
    } = row.seller;
    const withoutBank = {
      ...row,
      dueDate: null,
      seller: { ...seller, country: "Czechia" },
    };
    expect(
      between(
        buildIsdocFiles([withoutBank]).unwrap().at(0)?.content ?? "",
        "IdentificationCode",
      ),
    ).toEqual(["CZ", "CZ"]);
    expect(
      between(
        buildIsdocFiles([withoutBank]).unwrap().at(0)?.content ?? "",
        "PaymentMeansCode",
      ),
    ).toEqual(["48"]);
    const xml = buildUblFiles([withoutBank]).unwrap().at(0)?.content ?? "";
    expect(between(xml, "cbc:PaymentMeansCode")).toEqual(["48"]);
    expect(between(xml, "cbc:BuyerReference")).toEqual([]);
  });

  test("an unset instruction preserves existing XML and seller details", () => {
    const standard = [{ ...DOMESTIC_INVOICE, paymentInstruction: null }];
    const original = [DOMESTIC_INVOICE];
    expect(buildIsdocFiles(standard).unwrap()).toEqual(
      buildIsdocFiles(original).unwrap(),
    );
    expect(buildUblFiles(standard).unwrap()).toEqual(
      buildUblFiles(original).unwrap(),
    );
    expect(buildMoneyS3Xml(standard).unwrap()).toEqual(
      buildMoneyS3Xml(original).unwrap(),
    );
    expect(buildPohodaXml(standard, "export-1").unwrap()).toEqual(
      buildPohodaXml(original, "export-1").unwrap(),
    );
    expect(buildFlexibeeXml(standard).unwrap()).toEqual(
      buildFlexibeeXml(original).unwrap(),
    );
  });
});

describe("export record helpers", () => {
  test("variable symbol prefers a numeric reference, else the number's digits", () => {
    expect(variableSymbolOf({ number: "FV-2026/0016", reference: null })).toBe(
      "20260016",
    );
    expect(variableSymbolOf({ number: "20260016", reference: "777" })).toBe(
      "777",
    );
    expect(
      variableSymbolOf({ number: "2026000000016", reference: "PO-1" }),
    ).toBeNull();
  });

  test("quantity drops the stored trailing zeros", () => {
    expect(quantityText("4.5000")).toBe("4.5");
    expect(quantityText("2.0000")).toBe("2");
    expect(quantityText(null)).toBe("1");
  });

  test("a Czech account number splits into account and bank code", () => {
    expect(splitCzechAccountNumber("19-2000145399/0800")).toEqual({
      account: "19-2000145399",
      bankCode: "0800",
    });
    expect(splitCzechAccountNumber("CZ6508000000192000145399")).toBeNull();
  });
});

describe("accounting document numbers", () => {
  // The receiving schemas count Unicode code points. Preserve the bytes of
  // a complete invoice and credit note at both limits.
  const atLimit = (limit: number) => `${"7".repeat(limit - 1)}𐐀`;
  for (const [format, limit, originalLimit, digest] of [
    [
      "pohoda",
      32,
      32,
      "2c1adefb27c0069c68db17a1be68b9a29d1e3eb151ae429e2e042463cd5fa250",
    ],
    [
      "money_s3",
      10,
      50,
      "6be86593951e0280a9fa0fa168c8bcc53077436d69af5ec3a99e44e67a6e58de",
    ],
  ] as const) {
    test(`${format} keeps complete identifiers or lists the affected documents`, () => {
      const printed = atLimit(limit);
      const original = atLimit(originalLimit);
      const invoice = { ...DOMESTIC_INVOICE, number: printed };
      const credit = { ...CREDIT_NOTE, originalNumber: original };
      const build = (records: readonly InvoiceExportRecord[]) =>
        format === "pohoda"
          ? buildPohodaXml(records, "ids")
          : buildMoneyS3Xml(records);
      const xml = build([invoice, credit]).unwrap();
      expect(xml).toContain(`>${printed}<`);
      expect(xml).toContain(`>${original}<`);
      expect(sha256Hex(xml)).toBe(digest);
      for (const method of [null, ...INVOICE_PAYMENT_INSTRUCTIONS]) {
        const exact = { ...invoice, paymentInstruction: method };
        const longer = { ...invoice, number: `${printed}1` };
        const longerOriginal = { ...credit, originalNumber: `${original}1` };
        for (const items of [
          [longer, longerOriginal],
          [longerOriginal, longer],
        ] as const) {
          const selected = [items[0], exact, items[1]];
          expect(invoiceXmlExportConflicts(format, selected)).toEqual(
            items.map((document) => ({ document, reason: "number" })),
          );
          expect(build(selected).isErr()).toBe(true);
        }
        expect(build([exact]).isOk()).toBe(true);
      }
    });
  }
});

describe("POHODA XML", () => {
  test("types each document and escapes text", () => {
    const xml = buildPohodaXml(
      [DOMESTIC_INVOICE, CREDIT_NOTE, ADVANCE_INVOICE],
      "export-1",
    ).unwrap();
    expect(between(xml, "inv:invoiceType")).toEqual([
      "issuedInvoice",
      "issuedCreditNotice",
      "issuedAdvanceInvoice",
    ]);
    expect(between(xml, "inv:originalDocument")).toEqual(["20260016"]);
    expect(xml).toContain("&amp; due diligence &lt;A&gt;");
    expect(xml).toContain('ico="12345678"');
    // The buyer is the partner, the seller the package's own identity.
    expect(xml.indexOf("<inv:partnerIdentity>")).toBeLessThan(
      xml.indexOf("<inv:myIdentity>"),
    );
  });

  test("maps Czech VAT rates onto POHODA's rate slots", () => {
    const xml = buildPohodaXml([MIXED_RATES_INVOICE], "export-1").unwrap();
    expect(between(xml, "inv:rateVAT")).toEqual(["high", "third", "low"]);
  });

  test("states a foreign-currency invoice in its currency", () => {
    const xml = buildPohodaXml([EURO_INVOICE], "export-1").unwrap();
    expect(xml).toContain("<inv:foreignCurrency>");
    expect(xml).toContain("<typ:ids>EUR</typ:ids>");
    expect(xml).not.toContain("<inv:homeCurrency>");
  });

  test("refuses a package without the seller's company ID", () => {
    const { registrationNumber: _omitted, ...seller } = DOMESTIC_INVOICE.seller;
    const record = exportRecord({
      number: "1",
      seller,
      lines: [{ description: "Work", netAmountMinor: cents(100) }],
    });
    expect(buildPohodaXml([record], "export-1").isErr()).toBe(true);
  });
});

describe("Money S3 XML", () => {
  test("sums bases and VAT by Czech rate band", () => {
    const xml = buildMoneyS3Xml([MIXED_RATES_INVOICE]).unwrap();
    expect(between(xml, "Zaklad22")).toEqual(["1000.00"]);
    expect(between(xml, "DPH22")).toEqual(["210.00"]);
    expect(between(xml, "Zaklad5")).toEqual(["800.00"]);
    expect(between(xml, "DPH5")).toEqual(["120.00"]);
    expect(between(xml, "SazbaDPH1")).toEqual(["15"]);
    expect(between(xml, "Sazba")).toEqual(["10"]);
    expect(between(xml, "Uhrazeno")).toEqual(["2023-12-10"]);
  });

  test("flags credit notes and advance invoices", () => {
    const xml = buildMoneyS3Xml([CREDIT_NOTE, ADVANCE_INVOICE]).unwrap();
    expect(between(xml, "Dobropis")).toEqual(["1", "0"]);
    expect(between(xml, "Druh")).toEqual(["N", "L"]);
    expect(between(xml, "PuvDoklad")).toEqual(["20260016"]);
    expect(between(xml, "Celkem")).toEqual(["-1210.00", "6050.00"]);
  });

  test("refuses what Money S3 cannot hold", () => {
    expect(buildMoneyS3Xml([EURO_INVOICE]).isErr()).toBe(true);
    const longNumber = exportRecord({
      number: "FV-2026-000016",
      lines: [{ description: "Work", netAmountMinor: cents(100) }],
    });
    expect(buildMoneyS3Xml([longNumber]).isErr()).toBe(true);
  });
});

describe("ABRA Flexi XML", () => {
  test("lists each buyer once and keys records for re-import", () => {
    const xml = buildFlexibeeXml([
      DOMESTIC_INVOICE,
      CREDIT_NOTE,
      EURO_INVOICE,
    ]).unwrap();
    expect(xml.match(/<adresar>/gu)).toHaveLength(2);
    expect(between(xml, "typDokl")).toEqual([
      "code:FAKTURA",
      "code:DOBROPIS",
      "code:FAKTURA",
    ]);
    expect(between(xml, "mena")).toEqual(["code:CZK", "code:CZK", "code:EUR"]);
    expect(xml).toContain(
      "<id>ext:STELLA:invoice:0192d6a4-7c1e-7b55-9a3e-2f1b6c8d4e01</id>",
    );
  });
});

describe("ISDOC", () => {
  test("preserves every minor unit across currency scales in both XML formats", () => {
    const maximum = Number.MAX_SAFE_INTEGER;
    for (const [currency, value, text] of [
      ["JPY", maximum, "9007199254740991"],
      ["CZK", maximum - 1, "90071992547409.90"],
      ["KWD", maximum - 1, "9007199254740.990"],
    ] as const) {
      for (const documentType of ["invoice", "credit_note"] as const) {
        const credit = documentType === "credit_note";
        const record = exportRecord({
          currency,
          documentType,
          number: "1001",
          seller: { ...DOMESTIC_INVOICE.seller, homeCurrency: currency },
          lines: [
            {
              description: "Consultation",
              netAmountMinor: cents(credit ? -value : value),
              vatRateBps: 0,
            },
          ],
        });
        const [isdoc] = buildIsdocFiles([record]).unwrap();
        const [ubl] = buildUblFiles([record]).unwrap();
        expect(between(isdoc?.content ?? "", "PayableAmount")).toEqual([
          credit ? `-${text}` : text,
        ]);
        expect(between(ubl?.content ?? "", "cbc:PayableAmount")).toEqual([
          text,
        ]);
      }
    }
  });

  test("the gross price of one unit matches the issued amount on both sides of a credit", async () => {
    await assertProperty(
      "the gross price of one unit matches the issued amount on both sides of a credit",
      fc.property(
        fc.oneof(fc.constant(50), fc.integer({ min: 1, max: 1_000_000 })),
        fc.constantFrom(0, 1200, 1500, 2100, 2300),
        (net, vatRateBps) => {
          for (const documentType of ["invoice", "credit_note"] as const) {
            const record = exportRecord({
              documentType,
              number: "1002",
              lines: [
                {
                  description: "Consultation",
                  unitPriceMinor: null,
                  netAmountMinor: cents(
                    documentType === "invoice" ? net : -net,
                  ),
                  vatRateBps,
                },
              ],
            });
            const [file] = buildIsdocFiles([record]).unwrap();
            const xml = file?.content ?? "";
            const prices = between(xml, "UnitPriceTaxInclusive");
            expect(prices).toHaveLength(1);
            expect(prices).toEqual(between(xml, "PayableAmount"));
          }
        },
      ),
    );
  });

  test("rounds a measured unit separately and refuses an unrepresentable price", () => {
    const measured = exportRecord({
      number: "1003",
      lines: [
        {
          description: "Consultation",
          quantity: "3.0000",
          unit: "h",
          unitPriceMinor: cents(50),
          netAmountMinor: cents(150),
          vatRateBps: 1500,
        },
      ],
    });
    const credit = exportRecord({
      number: "1005",
      documentType: "credit_note",
      originalNumber: "1001",
      lines: [
        {
          description: "Consultation",
          unitPriceMinor: null,
          netAmountMinor: cents(-50),
          vatRateBps: 2100,
        },
      ],
    });
    const [file, reversal] = buildIsdocFiles([measured, credit]).unwrap();
    expect(between(reversal?.content ?? "", "UnitPriceTaxInclusive")).toEqual([
      "-0.61",
    ]);
    expect(between(file?.content ?? "", "UnitPriceTaxInclusive")).toEqual([
      "0.58",
    ]);
    expect(
      between(file?.content ?? "", "LineExtensionAmountTaxInclusive"),
    ).toEqual(["1.73"]);
    const fractional = exportRecord({
      number: "1004",
      lines: [
        {
          description: "Consultation",
          quantity: "0.1000",
          unit: "h",
          unitPriceMinor: cents(Number.MAX_SAFE_INTEGER),
          netAmountMinor: cents(900_719_925_474_099),
          vatRateBps: 2100,
        },
      ],
    });
    expect(buildIsdocFiles([measured, fractional]).isErr()).toBe(true);
  });

  test("writes one document per invoice with matching totals", () => {
    const files = buildIsdocFiles([DOMESTIC_INVOICE, CREDIT_NOTE]).unwrap();
    expect(files.map((file) => file.fileName)).toEqual([
      "20260016.isdoc",
      "20260017.isdoc",
    ]);
    const [invoice, creditNote] = files.map((file) => file.content);
    expect(between(invoice ?? "", "DocumentType")).toEqual(["1"]);
    expect(between(invoice ?? "", "PayableAmount")).toEqual(["18335.00"]);
    expect(between(invoice ?? "", "VariableSymbol")).toEqual(["20260016"]);
    expect(between(creditNote ?? "", "DocumentType")).toEqual(["2"]);
    expect(creditNote).toContain("<OriginalDocumentReferences>");
    expect(creditNote).not.toContain("<PaymentMeans>");
  });

  test("refuses an invoice outside the local currency", () => {
    expect(buildIsdocFiles([EURO_INVOICE]).isErr()).toBe(true);
  });

  test("states a reverse charge at 0 % in its line and its subtotal", () => {
    const reverseCharge = {
      ...DOMESTIC_INVOICE,
      lines: DOMESTIC_INVOICE.lines.map((line) => ({
        ...line,
        vatTreatment: "reverse_charge" as const,
        vatRateBps: 2100,
        vatAmountMinor: cents(0),
        grossAmountMinor: line.netAmountMinor,
      })),
    };
    const [file] = buildIsdocFiles([reverseCharge]).unwrap();
    const percents = between(file?.content ?? "", "Percent");
    expect(percents.length).toBeGreaterThan(1);
    expect(new Set(percents)).toEqual(new Set(["0"]));
  });
});

describe("UBL 2.1 (EN 16931)", () => {
  test.each(["outside_scope", "not_vat_payer"] as const)(
    "category O keeps registration numbers without VAT identifiers for %s",
    (vatTreatment) => {
      const record = exportRecord({
        number: "2026-002",
        lines: [
          {
            description: "Service",
            netAmountMinor: cents(100_000),
            vatRateBps: 0,
            vatTreatment,
          },
        ],
      });
      for (const paymentInstruction of [
        null,
        ...INVOICE_PAYMENT_INSTRUCTIONS,
      ]) {
        const [file] = buildUblFiles([
          { ...record, paymentInstruction },
        ]).unwrap();
        const xml = file?.content ?? "";
        expect(xml).not.toContain("<cac:PartyTaxScheme>");
        expect(between(xml, "cbc:CompanyID")).toEqual(["12345678", "87654321"]);
        expect(xml).toContain("<cbc:ID>O</cbc:ID>");
      }
      for (const registrationNumber of ["", "  ", "\u0001", "12\u000334"]) {
        expect(
          buildUblFiles([
            { ...record, seller: { ...record.seller, registrationNumber } },
          ]).isErr(),
        ).toBe(true);
      }
      expect(
        buildUblFiles([
          { ...record, lines: [...record.lines, ...DOMESTIC_INVOICE.lines] },
        ]).isErr(),
      ).toBe(true);
    },
  );

  test.each([
    ["PL61 1090 1014 0000 0712 1981 2874", "PLN", "2026-001"],
    ["PL61 1090 1014 0000 0712 1981 2874", "EUR", "RF602026001"],
    ["DE89 3704 0044 0532 0130 00", "EUR", "RF602026001"],
    ["DE89 3704 0044 0532 0130 00", "USD", "00042"],
    ["DE00 3704 0044 0532 0130 00", "EUR", "00042"],
    ["CZ6508000000192000145399", "EUR", "00042"],
    ["SK3112000000198742637541", "EUR", "00042"],
  ] as const)(
    "keeps buyer and transfer references distinct for %s in %s",
    (iban, currency, paymentId) => {
      const [invoice] = buildUblFiles([
        {
          ...DOMESTIC_INVOICE,
          seller: { ...DOMESTIC_INVOICE.seller, iban, vatId: "PL3607739190" },
          currency,
          reference: "00042",
          number: "2026-001",
        },
      ]).unwrap();
      expect(between(invoice?.content ?? "", "cbc:BuyerReference")).toEqual([
        "00042",
      ]);
      expect(between(invoice?.content ?? "", "cbc:PaymentID")).toEqual([
        paymentId,
      ]);
    },
  );

  test("keeps a matter reference separate even without a numeric payment symbol", () => {
    const [invoice] = buildUblFiles([
      {
        ...DOMESTIC_INVOICE,
        seller: { ...DOMESTIC_INVOICE.seller, iban: "DE89370400440532013000" },
        currency: "EUR",
        number: "Legal & Advisory",
        reference: null,
      },
    ]).unwrap();
    expect(between(invoice?.content ?? "", "cbc:BuyerReference")).toEqual([
      "2026-0042",
    ]);
    expect(between(invoice?.content ?? "", "cbc:PaymentID")).toEqual([
      "Legal &amp; Advisory",
    ]);
  });

  test("writes UK sort code and US routing number as FinancialInstitutionBranch IDs in generic UBL", () => {
    const { iban: _iban, bic: _bic, ...baseSeller } = DOMESTIC_INVOICE.seller;
    const [ukInvoice] = buildUblFiles([
      {
        ...DOMESTIC_INVOICE,
        currency: "GBP",
        seller: {
          ...baseSeller,
          accountNumber: "12345678",
          sortCode: "200000",
          bankName: "Barclays",
        },
      },
    ]).unwrap();
    expect(ukInvoice?.content).toContain(
      "<cac:PayeeFinancialAccount><cbc:ID>12345678</cbc:ID><cac:FinancialInstitutionBranch><cbc:ID>200000</cbc:ID><cac:FinancialInstitution><cbc:Name>Barclays</cbc:Name></cac:FinancialInstitution></cac:FinancialInstitutionBranch></cac:PayeeFinancialAccount>",
    );

    const [usInvoice] = buildUblFiles([
      {
        ...DOMESTIC_INVOICE,
        currency: "USD",
        seller: {
          ...baseSeller,
          accountNumber: "000123456789",
          routingNumber: "021000021",
          bankName: "JPMorgan Chase",
        },
      },
    ]).unwrap();
    expect(usInvoice?.content).toContain(
      "<cac:PayeeFinancialAccount><cbc:ID>000123456789</cbc:ID><cac:FinancialInstitutionBranch><cbc:ID>021000021</cbc:ID><cac:FinancialInstitution><cbc:Name>JPMorgan Chase</cbc:Name></cac:FinancialInstitution></cac:FinancialInstitutionBranch></cac:PayeeFinancialAccount>",
    );
  });

  test("preserves an explicit RF reference on a Polish PLN UBL invoice", () => {
    const [plInvoice] = buildUblFiles([
      {
        ...DOMESTIC_INVOICE,
        currency: "PLN",
        number: "FV/2026/001",
        reference: "RF18 5390 0754 7034",
        seller: {
          ...DOMESTIC_INVOICE.seller,
          country: "PL",
          iban: "PL61109010140000071219812874",
          bic: "WBKPPLPP",
        },
      },
    ]).unwrap();
    expect(between(plInvoice?.content ?? "", "cbc:PaymentID")).toEqual([
      "RF18539007547034",
    ]);
  });

  test("writes credit notes as positive CreditNote documents", () => {
    const [invoice, creditNote] = buildUblFiles([DOMESTIC_INVOICE, CREDIT_NOTE])
      .unwrap()
      .map((file) => file.content);
    expect(invoice).toContain("<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>");
    expect(between(invoice ?? "", "cbc:PayableAmount")).toEqual(["18335.00"]);
    expect(between(invoice ?? "", "cbc:PaymentID")).toEqual(["20260016"]);
    expect(between(creditNote ?? "", "cbc:PaymentID")).toEqual([]);
    expect(creditNote).toStartWith(
      '<?xml version="1.0" encoding="UTF-8"?>\n<CreditNote ',
    );
    expect(between(creditNote ?? "", "cbc:PayableAmount")).toEqual(["1210.00"]);
    expect(creditNote).toContain(
      "<cac:InvoiceDocumentReference><cbc:ID>20260016</cbc:ID>",
    );
  });

  test("refuses a party without a two-letter country code", () => {
    const result = buildUblFiles([
      { ...MIXED_RATES_INVOICE, buyer: { name: "Bez adresy" } },
    ]);
    expect(result.isErr()).toBe(true);
  });

  test("classifies VAT and bills hours in hours", () => {
    const [invoice] = buildUblFiles([DOMESTIC_INVOICE])
      .unwrap()
      .map((file) => file.content);
    expect(invoice).toContain('<cbc:InvoicedQuantity unitCode="HUR">4.5<');
    expect(between(invoice ?? "", "cbc:TaxExemptionReason")).toEqual([
      "Exempt from VAT",
    ]);
    const [blankBasis] = buildUblFiles([
      {
        ...DOMESTIC_INVOICE,
        lines: DOMESTIC_INVOICE.lines.map((line) => ({
          ...line,
          exemptionReason: line.vatTreatment === "exempt" ? " " : null,
        })),
      },
    ])
      .unwrap()
      .map((file) => file.content);
    expect(between(blankBasis ?? "", "cbc:TaxExemptionReason")).toEqual([
      "Exempt from VAT",
    ]);
    const [euro] = buildUblFiles([EURO_INVOICE])
      .unwrap()
      .map((file) => file.content);
    expect(euro).toContain("<cbc:ID>AE</cbc:ID>");
    expect(euro).toContain('currencyID="EUR"');
  });
});

describe("LEDES 1998B", () => {
  const file = buildLedes1998b([DOMESTIC_INVOICE, CREDIT_NOTE]).unwrap();
  const records = file.trimEnd().split("\r\n");

  test("writes the 24-field header and one record per line", () => {
    expect(records[0]).toBe("LEDES1998B[]");
    expect(records[1]?.split("|")).toHaveLength(24);
    expect(records).toHaveLength(5);
    for (const record of records.slice(1)) {
      expect(record.endsWith("[]")).toBe(true);
      expect(record.split("|")).toHaveLength(24);
    }
  });

  test("types fees, expenses and adjustments with their codes", () => {
    const [fee, expense, adjustment] = records
      .slice(2)
      .map((record) => record.split("|"));
    expect(fee?.slice(9, 17)).toEqual([
      "F",
      "4.5",
      "0",
      "13500.00",
      "20260912",
      "L120",
      "",
      "A103",
    ]);
    expect(fee?.[21]).toBe("Jana Nováková");
    expect(expense?.[9]).toBe("E");
    expect(expense?.[15]).toBe("E112");
    expect(adjustment?.[9]).toBe("IF");
    expect(adjustment?.[4]).toBe("-1000.00");
  });

  test("keeps delimiters out of field values", () => {
    const record = exportRecord({
      number: "1",
      lines: [
        {
          description: "Call | follow-up\nwith client []",
          netAmountMinor: cents(100),
        },
      ],
    });
    const line = buildLedes1998b([record]).unwrap().split("\r\n")[2] ?? "";
    expect(line.split("|")).toHaveLength(24);
    expect(line).toContain("Call follow-up with client [ ]");
  });
});

describe("invoice summary settlement", () => {
  const amount = (amountMinor: number, currency = "CZK"): InvoiceTableCell => ({
    type: "amount",
    currency,
    amountMinor,
  });
  const text = (value: string): InvoiceTableCell => ({ type: "text", value });

  const receipt = {
    origin: "recorded",
    method: "bank_transfer",
    amount: 1250,
    paidOn: "2026-10-04",
    voidedAt: null,
  } as const;

  test("keeps payment evidence distinct from paid marks, credits and legacy settlements", () => {
    const marked = {
      ...CREDIT_NOTE,
      status: "paid" as const,
      paidDate: "2026-11-20",
    };
    const ledger = new Map([
      [
        DOMESTIC_INVOICE.id,
        { payments: [receipt, receipt], creditedAmount: 0 },
      ],
      [
        EURO_INVOICE.id,
        {
          payments: [{ ...receipt, origin: "legacy" as const }],
          creditedAmount: 0,
        },
      ],
      [marked.id, { payments: [], creditedAmount: 0 }],
      [
        ADVANCE_INVOICE.id,
        {
          payments: [],
          creditedAmount: ADVANCE_INVOICE.totals.grossAmountMinor,
        },
      ],
    ]);
    const records = [DOMESTIC_INVOICE, EURO_INVOICE, marked, ADVANCE_INVOICE];
    const { rows } = buildInvoicePaymentsTable({ records, ledger }, "en");
    const recorded = [
      text("Recorded"),
      text(receipt.paidOn),
      text("Bank transfer"),
      amount(receipt.amount),
    ];
    expect(rows.map((row) => row.slice(-4))).toEqual([
      recorded,
      recorded,
      [
        text("Legacy settlement"),
        text(""),
        text(""),
        amount(receipt.amount, "EUR"),
      ],
      [text("Unverified"), text(""), text(""), text("")],
    ]);
    expect(
      buildInvoicePaymentsTable(
        { records: [{ ...DOMESTIC_INVOICE, status: "void" }], ledger },
        "cs",
      ).rows,
    ).toEqual([]);
    expect(
      buildInvoicePaymentsTable(
        { records: [DOMESTIC_INVOICE], ledger: new Map() },
        "cs",
      ).rows[0]?.slice(-4),
    ).toEqual([text("Neověřeno"), text(""), text(""), text("")]);
  });

  test("only a witnessed Other payment supplies a day and method", () => {
    const other = { ...receipt, method: "other" as const };
    const ledger = new Map([
      [
        DOMESTIC_INVOICE.id,
        {
          payments: [other, { ...other, origin: "legacy" as const }],
          creditedAmount: 0,
        },
      ],
    ]);
    const { rows } = buildInvoicePaymentsTable(
      { records: [DOMESTIC_INVOICE], ledger },
      "en",
    );
    expect(rows.map((row) => row.slice(-4))).toEqual([
      [
        text("Recorded"),
        text(receipt.paidOn),
        text("Other"),
        amount(receipt.amount),
      ],
      [text("Legacy settlement"), text(""), text(""), amount(receipt.amount)],
    ]);
  });

  test("invoice payment rows conserve signed cash by document", async () => {
    await assertProperty(
      "invoice payment rows conserve signed cash by document",
      fc.property(
        fc.constantFrom(DOMESTIC_INVOICE, CREDIT_NOTE, ADVANCE_INVOICE),
        fc.array(
          fc.record({
            amount: fc.integer({ min: 1, max: 100_000 }),
            voidedAt: fc.constantFrom(null, new Date(0)),
          }),
          { maxLength: 30 },
        ),
        (record, entries) => {
          const payments = entries.map((entry) => ({ ...receipt, ...entry }));
          const ledger = new Map([
            [record.id, { payments, creditedAmount: 0 }],
          ]);
          const input = { records: [record], ledger };
          const { rows } = buildInvoicePaymentsTable(input, "cs");
          const active = entries.filter((entry) => entry.voidedAt === null);
          const sign = record.documentType === "credit_note" ? -1 : 1;
          expect(rows.map((row) => row.at(-1))).toEqual(
            active.map((entry) => amount(sign * entry.amount)),
          );
          const total = active.reduce(
            (sum, entry) => sum + sign * entry.amount,
            0,
          );
          expect(buildInvoiceSummaryTable(input, "cs").rows[0]?.at(24)).toEqual(
            amount(total),
          );
        },
      ),
    );
  });

  test("matches payments by document, excludes voids and keeps refunds out of receivables", () => {
    const records = [DOMESTIC_INVOICE, CREDIT_NOTE];
    const ledger = new Map([
      [
        CREDIT_NOTE.id,
        { payments: [{ amount: 40_000, voidedAt: null }], creditedAmount: 0 },
      ],
      [
        DOMESTIC_INVOICE.id,
        {
          payments: [
            { amount: 10_000, voidedAt: null },
            { amount: 30_000, voidedAt: null },
            { amount: 60_000, voidedAt: new Date("2026-10-10") },
          ],
          creditedAmount: 121_000,
        },
      ],
    ]);
    const plain = buildInvoiceSummaryTable(records, "cs");
    const table = buildInvoiceSummaryTable({ records, ledger }, "cs");
    expect(table.headers.slice(23, 28)).toEqual([
      "Aktuální vypořádání",
      "Úhrady (+) / vratky (−)",
      "Uplatněné dobropisy",
      "Pohledávka za klientem",
      "Přeplatek na dokladu",
    ]);
    expect(table.rows.map((row) => row.toSpliced(23, 5))).toEqual(plain.rows);
    expect(table.rows.map((row) => row.slice(23, 28))).toEqual([
      [
        text("Otevřeno"),
        amount(40_000),
        amount(121_000),
        amount(1_672_500),
        amount(0),
      ],
      [text("Otevřeno"), amount(-40_000), amount(0), amount(0), amount(0)],
    ]);
  });

  test("distinguishes credits from cash and missing history from zero", () => {
    const records = [DOMESTIC_INVOICE, MIXED_RATES_INVOICE, EURO_INVOICE];
    const ledger = new Map([
      [DOMESTIC_INVOICE.id, { payments: [], creditedAmount: 1_833_500 }],
      [MIXED_RATES_INVOICE.id, { payments: [], creditedAmount: 0 }],
    ]);
    const { headers, rows } = buildInvoiceSummaryTable(
      { records, ledger },
      "en",
    );
    expect(headers.at(23)).toBe("Current settlement");
    const unverified = [
      text("Unverified"),
      text(""),
      text(""),
      text(""),
      text(""),
    ];
    expect(rows.map((row) => row.slice(23, 28))).toEqual([
      [text("Credited"), amount(0), amount(1_833_500), amount(0), amount(0)],
      unverified,
      unverified,
    ]);
  });

  test("keeps a later credit distinct from an actual refund", () => {
    const gross = DOMESTIC_INVOICE.totals.grossAmountMinor;
    const records = [DOMESTIC_INVOICE, CREDIT_NOTE];
    const ledger = new Map([
      [
        DOMESTIC_INVOICE.id,
        {
          payments: [{ amount: gross, voidedAt: null }],
          creditedAmount: 121_000,
        },
      ],
      [
        CREDIT_NOTE.id,
        { payments: [{ amount: 121_000, voidedAt: null }], creditedAmount: 0 },
      ],
    ]);
    const { rows } = buildInvoiceSummaryTable({ records, ledger }, "en");
    expect(rows.map((row) => row.slice(23, 28))).toEqual([
      [
        text("Overpaid"),
        amount(gross),
        amount(121_000),
        amount(0),
        amount(121_000),
      ],
      [text("Settled"), amount(-121_000), amount(0), amount(0), amount(0)],
    ]);
  });

  test("receivables and overpayments reconcile to the issued total", async () => {
    const gross = DOMESTIC_INVOICE.totals.grossAmountMinor;
    await assertProperty(
      "receivables and overpayments reconcile to the issued total",
      fc.property(
        fc.integer({ min: 0, max: gross }),
        fc.integer({ min: 0, max: gross * 2 }),
        (creditedAmount, paid) => {
          const payments = paid === 0 ? [] : [{ amount: paid, voidedAt: null }];
          const ledger = new Map([
            [DOMESTIC_INVOICE.id, { payments, creditedAmount }],
          ]);
          const { rows } = buildInvoiceSummaryTable(
            { records: [DOMESTIC_INVOICE], ledger },
            "en",
          );
          const remaining = gross - paid - creditedAmount;
          expect(rows[0]?.slice(24, 28)).toEqual([
            amount(paid),
            amount(creditedAmount),
            amount(Math.max(0, remaining)),
            amount(Math.max(0, -remaining)),
          ]);
        },
      ),
    );
  });
});

describe("spreadsheets", () => {
  test.each([
    ["en", "Seller", "Seller company ID", "Invoice", "Credit note"],
    ["cs", "Dodavatel", "IČO dodavatele", "Faktura", "Dobropis"],
  ] as const)(
    "keeps repeated numbers and seller names separate in %s",
    (lang, seller, registration, invoice, credit) => {
      const { number } = DOMESTIC_INVOICE;
      const records = [
        DOMESTIC_INVOICE,
        { ...CREDIT_NOTE, number, originalNumber: "20260015" },
        {
          ...EURO_INVOICE,
          number,
          seller: {
            ...DOMESTIC_INVOICE.seller,
            registrationNumber: "00001234",
          },
        },
        {
          ...MIXED_RATES_INVOICE,
          number,
          seller: { name: "Office", homeCurrency: "CZK" },
        },
      ];
      const summary = buildInvoiceSummaryTable(records, lang);
      const lines = buildInvoiceLinesTable(records, lang);
      const payments = buildInvoicePaymentsTable(
        { records, ledger: new Map() },
        lang,
      );
      expect(summary.headers.slice(23)).toEqual([seller, registration]);
      expect(lines.headers.slice(16)).toEqual([
        ...payments.headers.slice(1, 4),
        registration,
      ]);
      const name = DOMESTIC_INVOICE.seller.name;
      const expected = [
        [invoice, DOMESTIC_INVOICE.issueDate, name, "12345678"],
        [credit, CREDIT_NOTE.issueDate, name, "12345678"],
        [invoice, EURO_INVOICE.issueDate, name, "00001234"],
        [invoice, MIXED_RATES_INVOICE.issueDate, "Office", ""],
      ].map((cells) =>
        cells.map((value) => ({ type: "text" as const, value })),
      );
      expect(
        summary.rows.map((row) => [row[1], row[8], ...row.slice(23)]),
      ).toEqual(expected);
      expect(lines.rows.map((row) => row.slice(16))).toEqual(
        records.flatMap((record, i) => {
          const cells = expected[i];
          if (!cells) {
            throw new TypeError("Missing expected invoice columns");
          }
          return record.lines.map(() => cells);
        }),
      );
    },
  );

  test("summarises one row per invoice in the chosen language", () => {
    const table = buildInvoiceSummaryTable([DOMESTIC_INVOICE], "cs");
    expect(table.headers[0]).toBe("Číslo faktury");
    expect(table.rows[0]?.[15]).toEqual({
      type: "amount",
      amountMinor: 1_833_500,
      currency: "CZK",
    });
  });

  test.each([
    [null, "1"],
    ["0.0000", "0"],
    ["0.0001", "0.0001"],
    ["99999999999.9999", "99999999999.9999"],
    ["12345678901234.5000", "12345678901234.5"],
    ["123456789012.3456", null],
    ["12345678901234.5678", null],
  ] as const)(
    "checks the original quantity %s at workbook precision",
    (quantity, expected) => {
      const record = exportRecord({
        number: "20260001",
        lines: [{ description: "Storage", quantity, netAmountMinor: cents(0) }],
      });
      const cell = buildInvoiceLinesTable([record], "en").rows.at(0)?.at(4);
      if (cell?.type !== "quantity") {
        throw new TypeError("Expected a decimal quantity");
      }
      const result = invoiceWorkbookQuantity(cell);
      if (expected === null) {
        expect(result).toBeNull();
        return;
      }
      expect(result).toMatchObject({
        value: Number(expected),
        displayValue: expected,
      });
    },
  );

  test("lists invoice lines with their work date and timekeeper", () => {
    const table = buildInvoiceLinesTable([DOMESTIC_INVOICE], "en");
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]?.[2]).toEqual({ type: "text", value: "2026-09-12" });
    expect(table.rows[0]?.[13]).toEqual({
      type: "text",
      value: "Jana Nováková",
    });
  });

  test("buckets ESO9 amounts by VAT band and supply type", () => {
    const table = buildEso9Table([MIXED_RATES_INVOICE, EURO_INVOICE]);
    expect(table.headers).toHaveLength(20);
    const [mixed, euro] = table.rows;
    const amount = (cell: InvoiceTableCell | undefined) =>
      cell?.type === "amount" ? cell.amountMinor : undefined;
    expect(amount(mixed?.[5])).toBe(80_000);
    expect(amount(mixed?.[7])).toBe(100_000);
    expect(amount(mixed?.[9])).toBe(50_000);
    // A foreign-currency invoice leaves the home columns to ESO9's rate list.
    expect(euro?.[11]).toEqual({ type: "text", value: "" });
    expect(amount(euro?.[15])).toBe(120_000);
  });

  test("keeps a domestic reverse charge out of the export columns", () => {
    const domestic = {
      ...MIXED_RATES_INVOICE,
      lines: MIXED_RATES_INVOICE.lines.map((line) => ({
        ...line,
        vatTreatment: "reverse_charge" as const,
        vatAmountMinor: cents(0),
      })),
    };
    const [row] = buildEso9Table([domestic]).rows;
    const amount = (cell: InvoiceTableCell | undefined) =>
      cell?.type === "amount" ? cell.amountMinor : undefined;
    expect(amount(row?.[11])).toBe(0);
    expect(amount(row?.[12])).toBe(0);
  });

  test("reads a seller without a country code as Czech", () => {
    const domestic = {
      ...MIXED_RATES_INVOICE,
      seller: { ...MIXED_RATES_INVOICE.seller, country: "Česká republika" },
      buyer: { ...MIXED_RATES_INVOICE.buyer, country: "CZ" },
      lines: MIXED_RATES_INVOICE.lines.map((line) => ({
        ...line,
        vatTreatment: "reverse_charge" as const,
        vatAmountMinor: cents(0),
      })),
    };
    const [row] = buildEso9Table([domestic]).rows;
    const amount = (cell: InvoiceTableCell | undefined) =>
      cell?.type === "amount" ? cell.amountMinor : undefined;
    expect(amount(row?.[11])).toBe(0);
    expect(amount(row?.[12])).toBe(0);
  });
});

describe("client invoice export attribution", () => {
  test("every exported line retains its own matter and the complete invoice total", async () => {
    await assertProperty(
      "every exported line retains its own matter and the complete invoice total",
      fc.property(
        fc.array(
          fc.record({
            matterIndex: fc.integer({ min: 0, max: 5 }),
            amount: fc.integer({ min: 1, max: 100_000 }),
          }),
          { minLength: 2, maxLength: 30 },
        ),
        (items) => {
          const lines = items.map(({ matterIndex, amount }, index) => ({
            matter: {
              id: `matter-${matterIndex}`,
              name: `Matter ${matterIndex}`,
              reference: `REF-${matterIndex}`,
            },
            description: `Work ${index}`,
            netAmountMinor: cents(amount),
          }));
          const record = exportRecord({
            number: "20260017",
            scope: {
              type: "client",
              clientId: "client",
              matters: [
                ...new Map(
                  lines.map((line) => [line.matter.id, line.matter]),
                ).values(),
              ],
            },
            lines,
          });
          const ledes = buildLedes1998b([record])
            .unwrap()
            .trimEnd()
            .split("\r\n")
            .slice(2);
          const table = buildInvoiceLinesTable([record], "en");
          expect(ledes).toHaveLength(lines.length);
          expect(table.rows).toHaveLength(lines.length);
          for (const [index, line] of lines.entries()) {
            expect(ledes.at(index)?.split("|").at(3)).toBe(
              line.matter.reference,
            );
            expect(ledes.at(index)?.split("|").at(4)).toBe(
              (record.totals.netAmountMinor / 100).toFixed(2),
            );
            expect(table.rows.at(index)?.at(14)).toEqual({
              type: "text",
              value: line.matter.name,
            });
            expect(table.rows.at(index)?.at(15)).toEqual({
              type: "text",
              value: line.matter.reference,
            });
          }
          const summary = buildInvoiceSummaryTable([record], "en");
          expect(summary.rows.at(0)?.at(3)).toEqual({
            type: "text",
            value: [
              ...new Map(
                lines.map((line) => [line.matter.id, line.matter.name]),
              ).values(),
            ].join(", "),
          });
        },
      ),
    );
  });
});

describe("final invoices after paid advances", () => {
  const FINAL = exportRecord({
    number: "FV-2026-0031",
    lines: [
      {
        description: "Právní služby za září 2026",
        netAmountMinor: cents(10_000_000),
        vatRateBps: 2100,
      },
    ],
    advanceDeductions: [
      {
        advanceNumber: "ZF-2026-0007",
        advanceIssueDate: "2026-08-31",
        vatRateBps: 2100,
        vatTreatment: "domestic_vat",
        netAmountMinor: cents(4_000_000),
        vatAmountMinor: cents(840_000),
        grossAmountMinor: cents(4_840_000),
      },
    ],
  });

  test("ISDOC states the advance as already claimed in its band", () => {
    const [file] = buildIsdocFiles([FINAL]).unwrap();
    const xml = file?.content ?? "";
    expect(between(xml, "TaxableAmount")).toEqual(["100000.00"]);
    // The document's tax total is the sum of its bands' tax.
    expect(between(xml, "TaxAmount")).toEqual(["21000.00", "21000.00"]);
    expect(between(xml, "AlreadyClaimedTaxableAmount")).toEqual(["40000.00"]);
    expect(between(xml, "AlreadyClaimedTaxAmount")).toEqual(["8400.00"]);
    expect(between(xml, "DifferenceTaxableAmount")).toEqual(["60000.00"]);
    expect(between(xml, "DifferenceTaxAmount")).toEqual(["12600.00"]);
    expect(between(xml, "TaxExclusiveAmount")).toEqual(["100000.00"]);
    expect(between(xml, "AlreadyClaimedTaxExclusiveAmount")).toEqual([
      "40000.00",
    ]);
    expect(between(xml, "DifferenceTaxInclusiveAmount")).toEqual([
      "72600.00",
      "72600.00",
    ]);
    expect(between(xml, "PaidDepositsAmount")).toEqual(["0.00"]);
    expect(between(xml, "PayableAmount")).toEqual(["72600.00"]);
    expect(between(xml, "PaidAmount")).toEqual(["72600.00"]);
  });

  test("ISDOC states an advance without VAT as a paid deposit", () => {
    const record = exportRecord({
      number: "FV-2026-0032",
      seller: {
        name: "JUDr. Hana Dvořáková, advokátka",
        registrationNumber: "71234567",
        addressLine1: "Údolní 15",
        city: "Brno",
        postalCode: "602 00",
        country: "CZ",
        accountNumber: "2401234567/2010",
        homeCurrency: "CZK",
      },
      lines: [
        {
          description: "Právní služby",
          netAmountMinor: cents(3_000_000),
          vatRateBps: 0,
          vatTreatment: "not_vat_payer",
        },
      ],
      advanceDeductions: [
        {
          advanceNumber: "ZF-2026-0003",
          advanceIssueDate: "2026-07-01",
          vatRateBps: 0,
          vatTreatment: "not_vat_payer",
          netAmountMinor: cents(1_000_000),
          vatAmountMinor: cents(0),
          grossAmountMinor: cents(1_000_000),
        },
      ],
    });
    const [file] = buildIsdocFiles([record]).unwrap();
    const xml = file?.content ?? "";
    expect(between(xml, "AlreadyClaimedTaxableAmount")).toEqual(["0.00"]);
    expect(between(xml, "PaidDepositsAmount")).toEqual(["10000.00"]);
    expect(between(xml, "PayableAmount")).toEqual(["20000.00"]);
  });

  test("UBL deducts the advance as a document-level allowance", () => {
    const [file] = buildUblFiles([FINAL]).unwrap();
    const xml = file?.content ?? "";
    expect(xml).toContain(
      "<cbc:AllowanceChargeReason>Paid advance invoice ZF-2026-0007</cbc:AllowanceChargeReason>",
    );
    expect(between(xml, "cbc:Amount")).toEqual(["40000.00"]);
    expect(between(xml, "cbc:TaxableAmount")).toEqual(["60000.00"]);
    expect(between(xml, "cbc:TaxAmount")).toEqual(["12600.00", "12600.00"]);
    expect(between(xml, "cbc:AllowanceTotalAmount")).toEqual(["40000.00"]);
    expect(between(xml, "cbc:PayableAmount")).toEqual(["72600.00"]);
    // The allowance sits after the payment means and before the tax total.
    expect(xml.indexOf("<cac:AllowanceCharge>")).toBeGreaterThan(
      xml.indexOf("<cac:PaymentMeans>"),
    );
    expect(xml.indexOf("<cac:AllowanceCharge>")).toBeLessThan(
      xml.indexOf("<cac:TaxTotal>"),
    );
  });

  test("formats that cannot state a deduction refuse it with a typed error", () => {
    for (const [format, result] of [
      ["pohoda", buildPohodaXml([FINAL], "export-1")],
      ["money_s3", buildMoneyS3Xml([FINAL])],
      ["flexibee", buildFlexibeeXml([FINAL])],
      ["ledes", buildLedes1998b([FINAL])],
    ] as const) {
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error._tag).toBe("InvoiceExportUnsupportedError");
        if (result.error._tag === "InvoiceExportUnsupportedError") {
          expect(result.error.format).toBe(format);
          expect(result.error.reason).toBe("advance_deduction");
          expect(result.error.invoiceNumber).toBe("FV-2026-0031");
        }
      }
    }
  });

  test.each([
    [
      "en",
      ["Deducted advances", "Net deducted", "VAT deducted", "Total deducted"],
    ],
    [
      "cs",
      [
        "Odečtené zálohy",
        "Odečteno bez DPH",
        "Odečtená DPH",
        "Odečteno celkem",
      ],
    ],
  ] as const)(
    "the %s summary names the advance and keeps issued totals separate",
    (lang, labels) => {
      const summary = buildInvoiceSummaryTable(
        [FINAL, CREDIT_NOTE, EURO_INVOICE],
        lang,
      );
      expect(summary.headers.slice(19, 23)).toEqual([...labels]);
      expect(summary.rows.map((row) => row.length)).toEqual([25, 25, 25]);
      const [final, credit, foreign] = summary.rows;
      expect(final?.at(15)).toMatchObject({
        type: "amount",
        amountMinor: 7_260_000,
      });
      expect(final?.slice(19, 23)).toEqual([
        { type: "text", value: "ZF-2026-0007 (2026-08-31)" },
        { type: "amount", amountMinor: 4_000_000, currency: "CZK" },
        { type: "amount", amountMinor: 840_000, currency: "CZK" },
        { type: "amount", amountMinor: 4_840_000, currency: "CZK" },
      ]);
      expect(credit?.at(15)).toMatchObject({
        type: "amount",
        amountMinor: -121_000,
      });
      expect(credit?.at(19)).toEqual({ type: "text", value: "" });
      expect(credit?.at(22)).toEqual({
        type: "amount",
        amountMinor: 0,
        currency: "CZK",
      });
      expect(foreign?.at(22)).toEqual({
        type: "amount",
        amountMinor: 0,
        currency: "EUR",
      });
    },
  );

  test("deducted amounts reconcile the summary to work lines across VAT bands", async () => {
    await assertProperty(
      "deducted amounts reconcile the summary to work lines across VAT bands",
      fc.property(
        fc.tuple(
          fc.integer({ min: 100, max: 90_000 }),
          fc.integer({ min: 100, max: 90_000 }),
        ),
        (amounts) => {
          const advanceDeductions = amounts.flatMap((amount, index) =>
            allocateAdvanceDeduction({
              advance: MIXED_RATES_INVOICE.totals.vatBreakdown,
              alreadyDeducted: [],
              amountMinor: cents(amount),
            })
              .unwrap("Each partial advance fits the billed amounts")
              .map((band) => ({
                ...band,
                advanceNumber: index === 0 ? "001" : "002",
                advanceIssueDate: index === 0 ? "2023-10-12" : "2023-10-24",
              })),
          );
          const record = exportRecord({
            number: "20230019",
            lines: MIXED_RATES_INVOICE.lines,
            advanceDeductions,
          });
          const [row] = buildInvoiceSummaryTable([record], "en").rows;
          const lines = buildInvoiceLinesTable([record], "en").rows;
          expect(lines).toHaveLength(record.lines.length);
          expect(row?.at(19)).toEqual({
            type: "text",
            value: "001 (2023-10-12), 002 (2023-10-24)",
          });
          const amount = (cell: InvoiceTableCell | undefined) => {
            if (cell?.type !== "amount") {
              throw new TypeError("Expected an amount in the invoice currency");
            }
            return cell.amountMinor;
          };
          const [file] = buildUblFiles([record]).unwrap();
          const xml = file?.content ?? "";
          expect(between(xml, "cbc:Amount")).toEqual(
            advanceDeductions.map((part) =>
              amountText(part.netAmountMinor, record.currency),
            ),
          );
          expect(between(xml, "cbc:AllowanceTotalAmount")).toEqual([
            amountText(amount(row?.at(20)), record.currency),
          ]);
          expect(between(xml, "cbc:PrepaidAmount")).toEqual([]);
          // Several VAT bands may belong to one preceding invoice.
          const references = xml.match(
            /<cac:InvoiceDocumentReference>.*?<\/cac:InvoiceDocumentReference>/gsu,
          );
          expect(
            references?.map((reference) => [
              ...between(reference, "cbc:ID"),
              ...between(reference, "cbc:IssueDate"),
            ]),
          ).toEqual([
            ["001", "2023-10-12"],
            ["002", "2023-10-24"],
          ]);
          const [isdoc] = buildIsdocFiles([record]).unwrap();
          const contents = isdoc?.content ?? "";
          expect(between(contents, "AlreadyClaimedTaxExclusiveAmount")).toEqual(
            [amountText(amount(row?.at(20)), record.currency)],
          );
          expect(
            between(contents, "AlreadyClaimedTaxInclusiveAmount").at(-1),
          ).toBe(amountText(amount(row?.at(22)), record.currency));
          expect(between(contents, "PayableAmount")).toEqual([
            amountText(amount(row?.at(15)), record.currency),
          ]);
          const rates = new Set(record.lines.map(effectiveVatRateBps));
          expect(between(contents, "AlreadyClaimedTaxAmount")).toEqual(
            Array.from(rates, (vatRateBps) =>
              amountText(
                advanceDeductions
                  .filter(
                    (part) =>
                      part.vatTreatment === "domestic_vat" &&
                      part.vatRateBps === vatRateBps,
                  )
                  .reduce((sum, part) => sum + part.vatAmountMinor, 0),
                record.currency,
              ),
            ),
          );
          for (const index of [0, 1, 2]) {
            expect(
              amount(row?.at(13 + index)) + amount(row?.at(20 + index)),
            ).toBe(
              lines.reduce((sum, line) => sum + amount(line.at(8 + index)), 0),
            );
          }
        },
      ),
    );
  });

  test("issued sums retain a credit's sign and an empty deduction list is zero", () => {
    expect(issuedAmounts(CREDIT_NOTE, "lines")).toEqual({
      netAmountMinor: cents(-100_000),
      vatAmountMinor: cents(-21_000),
      grossAmountMinor: cents(-121_000),
    });
    expect(issuedAmounts(CREDIT_NOTE, "advanceDeductions")).toEqual({
      netAmountMinor: cents(0),
      vatAmountMinor: cents(0),
      grossAmountMinor: cents(0),
    });
  });

  test("two independently rounded advances keep both cents of VAT", () => {
    const advanceDeductions = ["001", "002"].flatMap((advanceNumber) => {
      const advance = exportRecord({
        documentType: "advance",
        number: advanceNumber,
        lines: [{ description: "Consultation", netAmountMinor: cents(3) }],
      });
      return advance.totals.vatBreakdown.map((part) => ({
        ...part,
        advanceNumber,
        advanceIssueDate: advance.issueDate,
      }));
    });
    const final = exportRecord({
      number: "20260020",
      advanceDeductions,
      lines: [
        { description: "Consultation", netAmountMinor: cents(100) },
        { description: "Books", netAmountMinor: cents(25), vatRateBps: 0 },
      ],
    });
    const [file] = buildIsdocFiles([final]).unwrap();
    const xml = file?.content ?? "";
    expect(between(xml, "AlreadyClaimedTaxableAmount")).toEqual([
      "0.06",
      "0.00",
    ]);
    expect(between(xml, "AlreadyClaimedTaxAmount")).toEqual(["0.02", "0.00"]);
    expect(between(xml, "AlreadyClaimedTaxInclusiveAmount")).toEqual([
      "0.08",
      "0.00",
      "0.08",
    ]);
    expect(between(xml, "DifferenceTaxAmount")).toEqual(["0.19", "0.00"]);
    expect(between(xml, "PayableAmount")).toEqual(["1.38"]);
  });

  test("a plain deposit larger than the final invoice is refused before export", () => {
    const plain = { vatRateBps: 0, vatTreatment: "not_vat_payer" } as const;
    const result = calculateDocumentTotals({
      documentType: "invoice",
      lines: [
        { ...plain, description: "Consultation", netAmountMinor: cents(100) },
      ],
      advanceDeductions: [
        {
          ...plain,
          netAmountMinor: cents(101),
          vatAmountMinor: cents(0),
          grossAmountMinor: cents(101),
        },
      ],
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toContain("exceeds the invoice");
    }
  });
});

test("workbook amounts keep every signed minor unit within 15 digits", async () => {
  await assertProperty(
    "workbook amounts keep every signed minor unit within 15 digits",
    fc.property(
      fc.integer({ min: -999_999_999_999_999, max: 999_999_999_999_999 }),
      fc.constantFrom("JPY", "EUR", "KWD", "CLF"),
      (amountMinor, currency) => {
        const cell = invoiceWorkbookAmount({
          type: "amount",
          amountMinor,
          currency,
        });
        return (
          cell !== null &&
          cell.fractionDigits === currencyMinorUnitDigits(currency) &&
          cell.currency === currency &&
          tryToExactMinorUnits({ amount: cell.value, currency }) ===
            amountMinor &&
          tryToExactMinorUnits({ amount: cell.displayValue, currency }) ===
            amountMinor
        );
      },
    ),
  );
});

test.each([
  Number.MAX_SAFE_INTEGER,
  -Number.MAX_SAFE_INTEGER,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
])(
  "a workbook cannot represent %s EUR minor units faithfully",
  (amountMinor) => {
    expect(
      invoiceWorkbookAmount({ type: "amount", amountMinor, currency: "EUR" }),
    ).toBeNull();
  },
);
