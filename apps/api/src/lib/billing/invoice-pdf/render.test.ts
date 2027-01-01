import { afterAll, describe, expect, test } from "bun:test";

import { DEFAULT_INVOICE_LAYOUT, INVOICE_LAYOUTS } from "@stll/api-contract";
import type { InvoiceLayout } from "@stll/api-contract";
import { cents, formatMoneyCents } from "@stll/money";

import { inspectPdfPages } from "@/api/tests/helpers/pdf-pages";

import { rasterizeSvgLogo } from "../seller-logo/rasterize-svg";
import { buildInvoicePaymentPayload } from "./render-helpers";
import type { RenderInvoicePdfOptions } from "./render-helpers";
import { amountDueOf } from "./typst/fixtures";
import { renderInvoiceWithTypst } from "./typst/render-typst";
import { openTypstSession } from "./typst/renderer-host";

const session = openTypstSession();
afterAll(async () => {
  await session.close();
});

const sampleLine = {
  workspaceId: "matter-one",
  workspaceName: "Contract review",
  description: "Příprava právního stanoviska",
  quantity: "2.5000",
  unit: "h",
  unitPrice: 22_222,
  netAmount: 55_555,
  vatAmount: 0,
  grossAmount: 55_555,
  vatRateBps: 0,
  vatTreatment: "not_vat_payer",
  kind: "fee",
} as const;

const options = {
  invoice: {
    status: "finalized",
    documentType: "invoice",
    invoiceNumber: "2026-001",
    invoiceDate: "2026-09-30",
    dueDate: "2026-10-14",
    taxableSupplyDate: "2026-09-30",
    currency: "CZK",
    language: "cs",
    reference: "0987654321",
    notes: "Vyřízení záležitosti bez dalších průtahů.",
    buyerName: "Řehoř Žďárský",
    buyerRegistrationId: "01234567",
    buyerTaxId: "2020123456",
    buyerVatId: "CZ01234567",
    buyerAddressLine1: "Příčná 12",
    buyerAddressLine2: null,
    buyerCity: "České Budějovice",
    buyerPostalCode: "370 01",
    buyerCountry: "CZ",
    lines: [sampleLine],
  },
  seller: {
    legalName: "Advokátní kancelář Černý",
    registrationId: "87654321",
    taxId: "2020876543",
    vatId: "CZ87654321",
    addressLine1: "Široká 4",
    addressLine2: null,
    city: "Praha",
    postalCode: "110 00",
    country: "CZ",
    iban: "CZ33 0100 0000 0000 0297 0297",
    bic: "KOMBCZPP",
    accountNumber: "2970297/0100",
    registerEntry: "Fictional register, entry 00000",
    barRegistration: "Fictional bar, no. 0000",
    footerNotes: "Děkujeme za spolupráci.",
  },
  totals: {
    netAmountMinor: cents(55_555),
    vatAmountMinor: cents(0),
    grossAmountMinor: cents(55_555),
    vatBreakdown: [],
  },
  settlement: { status: "due", amountMinor: amountDueOf(55_555) },
  originalNumber: null,
  sellerLogo: null,
  advanceDeductions: [],
  // Each suite below renders it in every layout.
  layout: DEFAULT_INVOICE_LAYOUT,
} satisfies RenderInvoicePdfOptions;

const renderText = async (value: RenderInvoicePdfOptions) => {
  const outcome = (
    await renderInvoiceWithTypst({
      invoice: value,
      session,
      createdAt: new Date("2026-09-30T08:00:00Z"),
    })
  ).unwrap();
  if (outcome.status !== "rendered") {
    throw new Error(outcome.diagnostics.join("\n"));
  }
  const pages = await inspectPdfPages(outcome.pdf);
  return {
    pages,
    text: pages
      .map(({ text }) => text)
      .join(" ")
      .replace(/\s+/gu, " "),
  };
};

describe.each(INVOICE_LAYOUTS)("%s layout", (layout) => {
  const textOf = async (value: RenderInvoicePdfOptions) =>
    renderText({ ...value, layout });

  describe("invoice PDF", () => {
    test("groups interleaved matter lines before printing each matter share and invoice totals", async () => {
      const { text } = await textOf({
        ...options,
        invoice: {
          ...options.invoice,
          lines: [
            { ...sampleLine, description: "First consultation" },
            {
              ...sampleLine,
              workspaceId: "matter-two",
              workspaceName: "Litigation",
              description: "Court filing",
            },
            { ...sampleLine, description: "Second consultation" },
          ],
        },
        totals: {
          ...options.totals,
          netAmountMinor: cents(166_665),
          grossAmountMinor: cents(166_665),
        },
      });
      // Matter headings print as small capitals above their lines.
      const order = [
        "CONTRACT REVIEW",
        "First consultation",
        "Second consultation",
        "LITIGATION",
        "Court filing",
      ].map((part) => text.indexOf(part));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect(order).toEqual(order.toSorted((left, right) => left - right));
      for (const amountCents of [111_110, 55_555, 166_665]) {
        expect(text).toContain(
          formatMoneyCents({
            amountCents,
            currency: "CZK",
            locale: "cs-CZ",
          }).replace(/[\u00a0\u202f]/gu, " "),
        );
      }
    });

    test("embeds Czech diacritics, parties, descriptions and formatted monetary values", async () => {
      const { text } = await textOf(options);
      for (const expected of [
        "Faktura",
        "2026-001",
        options.invoice.buyerName,
        options.seller.legalName,
        sampleLine.description,
        options.invoice.notes,
        options.seller.footerNotes,
      ]) {
        expect(text).toContain(expected);
      }
      expect(text).toContain(
        formatMoneyCents({
          amountCents: 55_555,
          currency: "CZK",
          locale: "cs-CZ",
        }).replace(/[\u00a0\u202f]/gu, " "),
      );
      expect(text).toContain("DIČ 2020123456");
      expect(text).toContain("DIČ 2020876543");
      expect(text).toContain("CZ01234567");
      expect(text).toContain("CZ87654321");
    });

    test.each([
      {
        country: "CZ",
        language: "cs",
        currency: "EUR",
        homeCurrency: "CZK",
        rate: "25",
        source: "CNB",
        rateLine: "1 EUR = 25 CZK",
        homeVatMinor: 250_000,
        totalLabel: "DPH v domácí měně celkem",
      },
      {
        country: "CZ",
        language: "cs",
        currency: "JPY",
        homeCurrency: "CZK",
        // The stored rate is per yen. Here 10,000 minor units are 10,000 yen.
        rate: "0.13862",
        source: "CNB",
        rateLine: "1 JPY = 0,13862 CZK",
        homeVatMinor: 138_620,
        totalLabel: "DPH v domácí měně celkem",
      },
      {
        country: "SK",
        language: "sk",
        currency: "USD",
        homeCurrency: "EUR",
        // ECB quotes the foreign currency per euro, as published.
        rate: "1.25",
        source: "ECB",
        rateLine: "1 EUR = 1,25 USD",
        homeVatMinor: 8000,
        totalLabel: "DPH v domácej mene spolu",
      },
      {
        country: "PL",
        language: "pl",
        currency: "EUR",
        homeCurrency: "PLN",
        rate: "4.3",
        source: "NBP",
        rateLine: "1 EUR = 4,3 PLN",
        homeVatMinor: 43_000,
        totalLabel: "Łączny VAT w walucie krajowej",
      },
    ] as const)(
      "prints home-currency VAT and the official rate for a $country seller billing in $currency",
      async ({
        country,
        language,
        currency,
        homeCurrency,
        rate,
        source,
        rateLine,
        homeVatMinor,
        totalLabel,
      }) => {
        const { text } = await textOf({
          ...options,
          invoice: {
            ...options.invoice,
            language,
            currency,
            vatExchangeRate: rate,
            vatExchangeRateSource: source,
            vatExchangeRateDate: "2026-09-29",
            vatExchangeRateReference: null,
            vatExchangeRateTaxPoint: "2026-09-30",
            lines: [
              {
                ...sampleLine,
                vatTreatment: "domestic_vat",
                vatRateBps: 2000,
                vatAmount: 10_000,
                grossAmount: 65_555,
              },
            ],
          },
          seller: { ...options.seller, country, vatId: `${country}87654321` },
          totals: {
            netAmountMinor: cents(55_555),
            vatAmountMinor: cents(10_000),
            grossAmountMinor: cents(65_555),
            vatBreakdown: [
              {
                vatTreatment: "domestic_vat",
                vatRateBps: 2000,
                netAmountMinor: cents(55_555),
                vatAmountMinor: cents(10_000),
                grossAmountMinor: cents(65_555),
              },
            ],
          },
        });
        expect(text).toContain(totalLabel);
        expect(text).toContain(source);
        expect(text.replace(/[\u00a0\u202f]/gu, " ")).toContain(rateLine);
        expect(text).toContain(
          formatMoneyCents({
            amountCents: homeVatMinor,
            currency: homeCurrency,
            locale: language,
          }).replace(/[\u00a0\u202f]/gu, " "),
        );
      },
    );

    test("prints each line's quantity, unit and unit price in the reader's number format", async () => {
      const { text } = await textOf({
        ...options,
        invoice: {
          ...options.invoice,
          lines: [
            sampleLine,
            { ...sampleLine, quantity: "1234.5", unit: null, unitPrice: 100 },
            { ...sampleLine, quantity: "3", unit: "ks", unitPrice: 300 },
          ],
        },
      });
      const spaced = (value: string) => value.replace(/[  ]/gu, " ");
      const price = (amountCents: number) =>
        spaced(
          formatMoneyCents({ amountCents, currency: "CZK", locale: "cs-CZ" }),
        );
      // Clarity: one row per line, the figures under column headers printed
      // once. Chambers: quantity times price under each description, with no
      // header to name them.
      const quantityLine = {
        clarity: (quantity: string, unitPrice: string) =>
          `${quantity} ${unitPrice}`,
        chambers: (quantity: string, unitPrice: string) =>
          `${quantity} × ${unitPrice}`,
      } satisfies Record<InvoiceLayout, unknown>;
      const headerCount = { clarity: 1, chambers: 0 } satisfies Record<
        InvoiceLayout,
        number
      >;
      expect(text).toContain(quantityLine[layout]("2,5 h", price(22_222)));
      expect(text).toContain(quantityLine[layout]("1 234,5", price(100)));
      expect(text).toContain(quantityLine[layout]("3 ks", price(300)));
      expect(text.match(/množství/giu) ?? []).toHaveLength(headerCount[layout]);
      expect(text).not.toMatch(/množství:/iu);
    });

    test("names countries in the invoice language and gives the payer amount, due date and reference", async () => {
      const { text } = await textOf(options);
      const flat = text.replace(/[  ]/gu, " ");
      expect(flat).toContain("Česko");
      expect(flat).toContain("k úhradě do 14. 10. 2026");
      expect(flat).toContain("Variabilní symbol 0987654321");
    });

    test("prints an unassigned country code as stored, not as an unknown region", async () => {
      const { text } = await textOf({
        ...options,
        invoice: { ...options.invoice, buyerCountry: "ZZ" },
      });
      expect(text).toContain("ZZ");
      expect(text).not.toMatch(/neznám/iu);
    });

    test("prints a quantity a double cannot hold exactly as it is stored", async () => {
      const { text } = await textOf({
        ...options,
        invoice: {
          ...options.invoice,
          lines: [{ ...sampleLine, quantity: "12345678901234.5678" }],
        },
      });
      expect(text).toContain("12345678901234.5678");
    });

    test("leaves quantity and unit price off a line that was never billed by quantity", async () => {
      const { text } = await textOf({
        ...options,
        invoice: {
          ...options.invoice,
          lines: [
            { ...sampleLine, quantity: null, unit: null, unitPrice: null },
          ],
        },
      });
      expect(text).toContain(sampleLine.description);
      expect(text).not.toContain("Množství");
      expect(text).not.toContain("Jednotková cena");
    });

    test("wraps and paginates long descriptions and notes without losing their ending", async () => {
      const description = `${"Právní zastoupení a příprava podání. ".repeat(200)}KONEC POPISU`;
      const notes = `${"Doplňující smluvní podmínky. ".repeat(200)}KONEC POZNÁMEK`;
      const { pages, text } = await textOf({
        ...options,
        invoice: {
          ...options.invoice,
          notes,
          lines: [{ ...sampleLine, description }],
        },
      });
      expect(pages.length).toBeGreaterThan(1);
      // A wrapped cell breaks lines anywhere; the ending must survive, not its line breaks.
      const flowing = text.replace(/\s+/gu, " ");
      expect(flowing).toContain("KONEC POPISU");
      expect(flowing).toContain("KONEC POZNÁMEK");
      expect(text).toContain(options.seller.footerNotes);
    });

    test("shows negative credit amounts and their original invoice", async () => {
      const credit = {
        ...options,
        originalNumber: "2026-ORIGINAL",
        invoice: {
          ...options.invoice,
          documentType: "credit_note",
          invoiceNumber: "2026-CREDIT",
          lines: [{ ...sampleLine, netAmount: -55_555, grossAmount: -55_555 }],
        },
        totals: {
          ...options.totals,
          netAmountMinor: cents(-55_555),
          grossAmountMinor: cents(-55_555),
        },
      } satisfies RenderInvoicePdfOptions;
      const { text } = await textOf(credit);
      expect(text).toContain("Dobropis");
      expect(text).toContain("2026-ORIGINAL");
      expect(text).toContain(
        formatMoneyCents({
          amountCents: -55_555,
          currency: "CZK",
          locale: "cs-CZ",
        }).replace(/[\u00a0\u202f]/gu, " "),
      );
      expect(buildInvoicePaymentPayload(credit)).toBeNull();
    });

    test("drafts suppress a stale invoice number in visible text and QR message", async () => {
      const draft = {
        ...options,
        invoice: {
          ...options.invoice,
          status: "draft",
          invoiceNumber: "STALE-NUMBER",
        },
      } satisfies RenderInvoicePdfOptions;
      const { text } = await textOf(draft);
      // A draft reads as the document it will become, without a number and
      // without a draft stamp.
      expect(text).toContain("Faktura");
      expect(text).not.toContain("Koncept");
      expect(text).not.toContain("STALE-NUMBER");
      expect(buildInvoicePaymentPayload(draft)?.unwrap()).toEqual({
        status: "payable",
        errorCorrection: "M",
        scheme: "spayd",
        payload:
          "SPD*1.0*ACC:CZ3301000000000002970297*AM:555.55*CC:CZK*RN:Advokátní kancelář Černý*X-VS:0987654321*DT:20261014",
      });
    });
  });

  describe("invoice QR payment", () => {
    test("matches canonical SPAYD account, amount, recipient, symbol, due date and message", () => {
      expect(buildInvoicePaymentPayload(options)?.unwrap()).toEqual({
        status: "payable",
        errorCorrection: "M",
        scheme: "spayd",
        payload:
          "SPD*1.0*ACC:CZ3301000000000002970297*AM:555.55*CC:CZK*RN:Advokátní kancelář Černý*X-VS:0987654321*DT:20261014*MSG:2026-001",
      });
    });

    test("a Slovak account gets PAY by square, which Slovak banking apps read", () => {
      const slovak = {
        ...options,
        invoice: { ...options.invoice, currency: "EUR" },
        seller: { ...options.seller, iban: "SK96 1100 0000 0029 1859 9669" },
      } satisfies RenderInvoicePdfOptions;
      const payment = buildInvoicePaymentPayload(slovak)?.unwrap();
      expect(payment?.status).toBe("payable");
      // The header bytes 0x02 0x00 (pay, version 1.2.0) read "080" in base32hex.
      expect(payment?.status === "payable" && payment.payload).toMatch(
        /^080[0-9A-V]+$/u,
      );
      expect(
        buildInvoicePaymentPayload({
          ...slovak,
          seller: { ...slovak.seller, legalName: " " },
        })?.isErr(),
      ).toBe(true);
    });

    test("a Polish account gets the ZBP code, at error correction L", async () => {
      const polish = {
        ...options,
        invoice: { ...options.invoice, currency: "PLN" },
        seller: {
          ...options.seller,
          legalName: "Kancelaria Nowak i Wspólnicy sp.k.",
          vatId: "PL 360-773-91-90",
          iban: "PL61 1090 1014 0000 0712 1981 2874",
        },
      } satisfies RenderInvoicePdfOptions;
      expect(buildInvoicePaymentPayload(polish)?.unwrap()).toEqual({
        status: "payable",
        errorCorrection: "L",
        scheme: "zbp",
        payload:
          "3607739190|PL|61109010140000071219812874|055555|Kancelaria Nowak i W|2026-001|||",
      });
      // In euro: the ZBP code carries domestic transfers only, so the account
      // takes the SEPA code.
      expect(
        buildInvoicePaymentPayload({
          ...polish,
          invoice: { ...polish.invoice, currency: "EUR" },
        })?.unwrap(),
      ).toMatchObject({
        status: "payable",
        errorCorrection: "M",
        scheme: "epc",
      });
      // No NIP on the seller profile, or a foreign VAT ID on a firm that banks
      // in Poland: no code, and the PDF still renders.
      for (const vatId of [null, "CZ99000008", "PL 360-773-91-91"]) {
        const seller = { ...polish.seller, vatId };
        expect(buildInvoicePaymentPayload({ ...polish, seller })).toBeNull();
      }
      const czechSeller = {
        ...polish,
        seller: { ...polish.seller, vatId: "CZ99000008" },
      } satisfies RenderInvoicePdfOptions;
      expect((await textOf(czechSeller)).text).toContain("Kancelaria Nowak");
    });

    test("another SEPA account in euro gets the EPC code; other currencies and accounts get none", () => {
      const german = {
        ...options,
        invoice: { ...options.invoice, currency: "EUR" },
        seller: {
          ...options.seller,
          legalName: "Kanzlei Becker",
          iban: "DE89 3704 0044 0532 0130 00",
          bic: null,
        },
      } satisfies RenderInvoicePdfOptions;
      expect(buildInvoicePaymentPayload(german)?.unwrap()).toEqual({
        status: "payable",
        errorCorrection: "M",
        scheme: "epc",
        payload:
          "BCD\n002\n1\nSCT\n\nKanzlei Becker\nDE89370400440532013000\nEUR555.55\n\nRF602026001",
      });
      // A SEPA account outside the EEA must name its BIC; version 001 carries it.
      const british = {
        ...german,
        seller: {
          ...german.seller,
          iban: "GB33 BUKB 2020 1555 5555 55",
          bic: "BUKBGB22",
        },
      } satisfies RenderInvoicePdfOptions;
      expect(buildInvoicePaymentPayload(british)?.unwrap()).toMatchObject({
        status: "payable",
        scheme: "epc",
        payload: expect.stringMatching(/^BCD\n001\n1\nSCT\nBUKBGB22\n/u),
      });
      for (const currency of ["GBP", "USD", "CZK"]) {
        expect(
          buildInvoicePaymentPayload({
            ...british,
            invoice: { ...british.invoice, currency },
          }),
        ).toBeNull();
      }
      expect(
        buildInvoicePaymentPayload({
          ...german,
          seller: { ...german.seller, iban: "BR1800360305000010009795493C1" },
        }),
      ).toBeNull();
    });

    test("skips QR for zero, negative, credit notes or missing IBAN", () => {
      for (const grossAmountMinor of [cents(0), cents(-1)]) {
        expect(
          buildInvoicePaymentPayload({
            ...options,
            totals: { ...options.totals, grossAmountMinor },
          }),
        ).toBeNull();
      }
      expect(
        buildInvoicePaymentPayload({
          ...options,
          invoice: { ...options.invoice, documentType: "credit_note" },
        }),
      ).toBeNull();
      expect(
        buildInvoicePaymentPayload({ ...options, seller: null }),
      ).toBeNull();
      expect(
        buildInvoicePaymentPayload({
          ...options,
          seller: { ...options.seller, iban: null },
        }),
      ).toBeNull();
    });
  });

  describe("country invoice wording", () => {
    test("prints a Czech party's tax ID when it has no VAT ID", async () => {
      const { text } = await textOf({
        ...options,
        seller: { ...options.seller, taxId: "CZ8765432101", vatId: null },
        invoice: {
          ...options.invoice,
          buyerTaxId: "CZ0123456789",
          buyerVatId: null,
        },
      });
      expect(text).toContain("CZ8765432101");
      expect(text).toContain("CZ0123456789");
    });

    test.each(["sk", "en"] as const)(
      "prints mandated Slovak reverse-charge wording in %s",
      async (lang) => {
        const { text } = await textOf({
          ...options,
          seller: { ...options.seller, country: "SK", vatId: "SK1234567890" },
          invoice: {
            ...options.invoice,
            language: lang,
            lines: [{ ...sampleLine, vatTreatment: "reverse_charge" }],
          },
        });
        expect(text).toContain("Prenesenie daňovej povinnosti.");
        expect(text).toContain(
          lang === "sk" ? "Dátum dodania" : "Taxable supply date",
        );
      },
    );

    test("prints an exemption reason with the Slovak prescribed phrase", async () => {
      const { text } = await textOf({
        ...options,
        seller: { ...options.seller, country: "SK", vatId: "SK1234567890" },
        invoice: {
          ...options.invoice,
          language: "en",
          lines: [
            { ...sampleLine, vatTreatment: "exempt", exemptionReason: "§ 38" },
          ],
        },
      });
      expect(text).toContain("Dodanie je oslobodené od dane.");
      expect(text).toContain("§ 38");
    });

    test("prints Polish NIP labels, reverse charge wording, and exemption bases", async () => {
      const polish = {
        ...options,
        seller: {
          ...options.seller,
          country: "PL",
          taxId: "3607739190",
          vatId: "PL3607739190",
        },
        invoice: {
          ...options.invoice,
          currency: "PLN",
          language: "pl",
          buyerCountry: "PL",
          buyerTaxId: "7250018513",
          buyerVatId: null,
          lines: [
            { ...sampleLine, vatTreatment: "reverse_charge" },
            {
              ...sampleLine,
              vatTreatment: "exempt",
              exemptionReason: "art. 43 ust. 1 pkt 29",
            },
          ],
        },
      } satisfies RenderInvoicePdfOptions;
      const { text } = await textOf(polish);
      expect(text.match(/NIP/gu)).toHaveLength(3);
      expect(text).toContain("odwrotne obciążenie");
      expect(text).toContain("art. 43 ust. 1 pkt 29");
    });

    test("keeps the EU VAT label for a foreign buyer on a Polish invoice", async () => {
      const { text } = await textOf({
        ...options,
        seller: {
          ...options.seller,
          country: "PL",
          taxId: null,
          vatId: "PL3607739190",
        },
        invoice: {
          ...options.invoice,
          currency: "PLN",
          language: "pl",
          buyerCountry: "DE",
          buyerTaxId: null,
          buyerVatId: "DE123456789",
        },
      });
      expect(text).toContain("NIP");
      expect(text).toContain("Numer VAT");
    });

    test("prints a Czech exempt line's basis after the prescribed statement", async () => {
      const { text } = await textOf({
        ...options,
        invoice: {
          ...options.invoice,
          lines: [
            {
              ...sampleLine,
              vatTreatment: "exempt",
              exemptionReason: "§ 51 odst. 1 písm. a)",
            },
          ],
        },
      });
      expect(text).toContain("Plnění osvobozené od daně.");
      expect(text).toContain("§ 51 odst. 1 písm. a)");
    });

    test("labels a foreign buyer's tax ID as a tax ID, not a NIP, on a Polish invoice", async () => {
      const { text } = await textOf({
        ...options,
        seller: {
          ...options.seller,
          country: "PL",
          taxId: null,
          vatId: "PL3607739190",
        },
        invoice: {
          ...options.invoice,
          currency: "PLN",
          language: "pl",
          buyerCountry: "DE",
          buyerTaxId: "12/345/67890",
          buyerVatId: "DE123456789",
        },
      });
      // Only the Polish seller's identifier reads NIP.
      expect(text.match(/NIP/gu)).toHaveLength(1);
      expect(text).toContain("Numer identyfikacji podatkowej");
      expect(text).toContain("12/345/67890");
    });

    test("heads the document with the seller's logo and still names the seller", async () => {
      const svg = new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><rect width="80" height="20"/></svg>',
      );
      const { png, widthPx, heightPx } = (await rasterizeSvgLogo(svg)).unwrap();
      const occurrences = (text: string) =>
        text.split(options.seller.legalName).length - 1;
      const withoutLogo = await textOf(options);
      const withLogo = await textOf({
        ...options,
        sellerLogo: { format: "png", bytes: png, widthPx, heightPx },
      });
      // Clarity's logo takes the name's place in the masthead, and the party
      // block still names the seller; chambers sets the name under the logo.
      const namesGivenUp = { clarity: 1, chambers: 0 } satisfies Record<
        InvoiceLayout,
        number
      >;
      expect(occurrences(withLogo.text)).toBeGreaterThan(0);
      expect(occurrences(withLogo.text)).toBe(
        occurrences(withoutLogo.text) - namesGivenUp[layout],
      );
    });

    test("keeps Czech labels and states a non-payer's status once", async () => {
      const { text } = await textOf(options);
      // Outside VAT there is no taxable supply, only the date of supply.
      expect(text).toContain("Datum uskutečnění plnění");
      expect(text).not.toContain("Datum zdanitelného plnění");
      expect(text.match(/Neplátce DPH/gu)).toHaveLength(1);
      expect(text).not.toContain("Dodavatel není plátcem DPH.");
    });

    test("renders a localized missing-bank-details notice on unissued bank-transfer drafts without coordinates for the invoice currency", async () => {
      const draftWithoutBankDetails: RenderInvoicePdfOptions = {
        ...options,
        invoice: {
          ...options.invoice,
          status: "draft",
          invoiceNumber: null,
          currency: "EUR",
          language: "en",
        },
        seller: {
          ...options.seller,
          iban: null,
          bic: null,
          accountNumber: null,
        },
      };
      const { text: enText } = await textOf(draftWithoutBankDetails);
      expect(enText).toContain("Bank details are missing for EUR.");

      const { text: csText } = await textOf({
        ...draftWithoutBankDetails,
        invoice: { ...draftWithoutBankDetails.invoice, language: "cs" },
      });
      expect(csText).toContain("Chybí bankovní údaje pro měnu EUR.");

      // Offline cash/card drafts do not warn about missing bank details.
      const { text: cashText } = await textOf({
        ...draftWithoutBankDetails,
        invoice: {
          ...draftWithoutBankDetails.invoice,
          paymentInstruction: "cash",
        },
      });
      expect(cashText).not.toContain("Bank details are missing for EUR.");

      // Drafts with resolved bank details do not show the notice.
      const { text: resolvedDraftText } = await textOf({
        ...options,
        invoice: {
          ...options.invoice,
          status: "draft",
          invoiceNumber: null,
          currency: "CZK",
          language: "en",
        },
      });
      expect(resolvedDraftText).not.toContain("Bank details are missing");
    });
  });
});
