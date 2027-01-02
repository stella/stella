import { afterAll, describe, expect, expectTypeOf, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { encode } from "uqr";

import { INVOICE_LAYOUTS } from "@stll/api-contract";
import type { InvoiceLayout } from "@stll/api-contract";
import { INVOICE_PAYMENT_INSTRUCTIONS } from "@stll/api-contract/billing";
import type { SellerLogoFormat } from "@stll/api-contract/seller-logo";
import { INVOICE_PDF_LABELS } from "@stll/invoicing";
import { invoicePaymentState } from "@stll/invoicing/payment-amounts";
import {
  prepareInvoicePrint,
  type TYPST_IMAGE_FORMAT,
} from "@stll/invoicing/print-layout";
import { cents } from "@stll/money";

import { readDarklineProperties } from "@/api/lib/files/darkline-page-editor";
import { inspectPdfPages } from "@/api/tests/helpers/pdf-pages";

import { buildInvoicePaymentPayload } from "../render-helpers";
import type { RenderInvoicePdfOptions } from "../render-helpers";
import { buildInvoiceTemplateData, qrSvg } from "./data";
import { CEE_DIACRITICS, DUMMY_ISDOC, invoiceFixture } from "./fixtures";
import { PDFA_PRODUCER } from "./pdfa";
import { renderInvoiceWithTypst } from "./render-typst";
import { openTypstSession } from "./renderer-host";

test("the templates and images cover exactly the supported formats", () => {
  expectTypeOf<
    Parameters<typeof prepareInvoicePrint>[0]["layout"]
  >().toEqualTypeOf<InvoiceLayout>();
  expectTypeOf<
    keyof typeof TYPST_IMAGE_FORMAT
  >().toEqualTypeOf<SellerLogoFormat>();
});

const session = openTypstSession();
afterAll(async () => {
  await session.close();
});

const CREATED_AT = new Date("2026-09-30T08:00:00Z");
const isdoc = {
  name: "invoice.isdoc",
  bytes: new TextEncoder().encode(DUMMY_ISDOC),
  mimeType: "application/xml",
  description: "ISDOC",
  relationship: "Alternative",
} as const;

// From a bare number to one longer than any metadata line.
const REFERENCES = [
  "0987654321",
  "Smlouva o dílo ze dne 21. 9. 2026",
  "Rámcová smlouva o poskytování právních služeb č. 2026/014 ze dne 21. 9. 2026 ve znění dodatku č. 1",
];

// Extraction may turn the no-break spaces of formatted amounts into spaces.
const spaces = (value: string) => value.replaceAll(/[\u00A0\u202F]/gu, " ");

const renderInvoice = async (invoice: RenderInvoicePdfOptions) => {
  const outcome = (
    await renderInvoiceWithTypst({
      invoice,
      session,
      attachments: [isdoc],
      createdAt: CREATED_AT,
    })
  ).unwrap();
  if (outcome.status !== "rendered") {
    throw new Error(outcome.diagnostics.join("\n"));
  }
  const pdf = await inspectPdfPages(outcome.pdf);
  return {
    bytes: outcome.pdf,
    pdf,
    pages: pdf.map(({ text }) => spaces(text)),
  };
};
// An identifier can cross a line, but no character can disappear off the
// sheet or into the next field. Test the actual text and line coordinates.
const checkPrintedIds = async (
  invoice: RenderInvoicePdfOptions,
  ids: readonly string[],
) => {
  const { pdf, pages } = await renderInvoice(invoice);
  const copy = pages.join("\n").replaceAll("\n", "");
  for (const id of ids) {
    expect(copy).toContain(id);
  }
  for (const { lines, width, height } of pdf) {
    const ink = lines.filter((line) => line.text.trim());
    expect(
      ink.filter(
        (line) =>
          line.x < 0 ||
          line.y < 0 ||
          line.x + line.width > width ||
          line.y + line.height > height,
      ),
    ).toEqual([]);
    // Adjacent lines can share font padding (up to 8.1% of the smaller
    // line in these fixtures). A midpoint check would miss partial overlaps.
    const collisions = ink.flatMap((line, index) =>
      ink
        .slice(index + 1)
        .filter((other) => {
          const overlap =
            Math.min(line.y + line.height, other.y + other.height) -
            Math.max(line.y, other.y);
          return (
            other.x < line.x + line.width &&
            other.x + other.width > line.x &&
            overlap > Math.min(line.height, other.height) / 10
          );
        })
        .map((other) => [line.text, other.text]),
    );
    expect(collisions).toEqual([]);
  }
  return pages;
};

const render = async (lineCount: number, layout: InvoiceLayout) =>
  renderInvoice(invoiceFixture(lineCount, layout));

describe.each(INVOICE_LAYOUTS)("%s layout", (layout) => {
  describe("Typst invoice renderer", () => {
    test("keeps literal invoice text out of the layout and scopes the logo to one render", async () => {
      const fixture = invoiceFixture(1, layout);
      const marker = '#include "example.typ"';
      const logo = new Uint8Array([0, 1, 2]);
      const withLogo = buildInvoiceTemplateData({
        ...fixture,
        sellerLogo: { format: "png", bytes: logo, widthPx: 40, heightPx: 20 },
      }).unwrap();
      const request = await prepareInvoicePrint({
        data: { ...withLogo, title: `v Praze ${marker}` },
        layout,
        sellerLogo: logo,
      });
      expect(request.template).not.toContain(marker);
      expect(request.inputs.invoice).toContain(
        JSON.stringify(`v\u00a0Praze ${marker}`),
      );
      expect(request.files).toMatchObject({ "/seller-logo": logo });
      const plain = await prepareInvoicePrint({
        data: buildInvoiceTemplateData(fixture).unwrap(),
        layout,
        sellerLogo: null,
      });
      expect(plain.template).toBe(request.template);
      expect(Object.keys(plain.files)).toEqual(["/common.typ"]);
      expect(plain.inputs.invoice).not.toContain("example.typ");
    });

    test("groups interleaved lines by matter and prints matter subtotals before invoice totals", async () => {
      const fixture = invoiceFixture(3, layout);
      const input = {
        ...fixture,
        invoice: {
          ...fixture.invoice,
          lines: fixture.invoice.lines.map((line, index) => ({
            ...line,
            workspaceId: index === 1 ? "matter-two" : "matter-one",
            workspaceName: index === 1 ? "Litigation" : "Contract review",
            description:
              ["First consultation", "Court filing", "Second consultation"].at(
                index,
              ) ?? "",
          })),
        },
      };
      // One matter needs no heading or subtotal: its total is the invoice's.
      expect(buildInvoiceTemplateData(fixture).unwrap().lines.layout).toBe(
        "single",
      );
      const data = buildInvoiceTemplateData(input).unwrap();
      if (data.lines.layout !== "by_matter") {
        throw new TypeError("Expected lines grouped by matter");
      }
      const { groups } = data.lines;
      expect(
        groups.map(({ workspaceName, lines }) => ({
          workspaceName,
          descriptions: lines.map(({ description }) => description),
        })),
      ).toEqual([
        {
          workspaceName: "Contract review",
          descriptions: ["First consultation", "Second consultation"],
        },
        { workspaceName: "Litigation", descriptions: ["Court filing"] },
      ]);
      const outcome = (
        await renderInvoiceWithTypst({
          invoice: input,
          session,
          createdAt: CREATED_AT,
        })
      ).unwrap();
      if (outcome.status !== "rendered") {
        throw new Error(outcome.diagnostics.join("\n"));
      }
      const pdf = await inspectPdfPages(outcome.pdf);
      const text = pdf.map(({ text: pageText }) => spaces(pageText)).join("\n");
      // Matter headings print in small capitals.
      expect(text.indexOf("CONTRACT REVIEW")).toBeLessThan(
        text.indexOf("First consultation"),
      );
      expect(text.indexOf("Second consultation")).toBeLessThan(
        text.indexOf("LITIGATION"),
      );
      expect(text.indexOf("LITIGATION")).toBeLessThan(
        text.indexOf("Court filing"),
      );
      for (const group of groups) {
        expect(text).toContain(spaces(group.vat));
        expect(text).toContain(spaces(group.total));
      }
      expect(text).toContain(spaces(data.totals.gross));
    });

    test("prints every field the live renderer prints", async () => {
      const fixture = invoiceFixture(3, layout);
      const data = buildInvoiceTemplateData(fixture).unwrap();
      const { pages } = await render(3, layout);
      const text = pages.join("\n");
      const payment = data.payment?.status === "due" ? data.payment : null;
      const expected = [
        data.heading.title,
        data.heading.number ?? "",
        data.heading.kind ?? "",
        data.sellerName ?? "",
        // Date labels may wrap inside their cell; their values do not.
        ...data.dates.map(({ value }) => value),
        ...(data.seller === null
          ? []
          : [
              // Chambers names the supplier by its letterhead, unlabelled.
              ...(layout === "chambers" ? [] : [data.seller.heading]),
              ...data.seller.address,
              ...data.seller.ids.map(({ value }) => value),
            ]),
        data.buyer.heading,
        data.buyer.name ?? "",
        ...data.buyer.address,
        ...data.buyer.ids.map(({ value }) => value),
        data.totals.net,
        data.totals.vat,
        data.totals.gross,
        ...(payment === null
          ? []
          : [payment.amountDue, payment.dueDate, ...payment.details].flatMap(
              (field) => (field === null ? [] : [field.label, field.value]),
            )),
        payment?.qr?.caption ?? "",
        data.footerNotes ?? "",
      ];
      // Typst prints labels in small caps through `upper`; compare case-free.
      const folded = text.toLocaleLowerCase("cs");
      for (const value of expected) {
        expect(folded).toContain(spaces(value).toLocaleLowerCase("cs"));
      }
      if (data.lines.layout !== "single") {
        throw new TypeError("Expected one matter's lines");
      }
      for (const line of data.lines.lines) {
        expect(text).toContain(spaces(line.total));
        expect(text).toContain(spaces(line.quantity ?? ""));
      }
    });

    test("round-trips Central European diacritics through text extraction", async () => {
      const { pages } = await render(1, layout);
      expect(pages.join("\n")).toContain(CEE_DIACRITICS);
    });

    test("a separator dot never starts or ends a line, however long the reference", async () => {
      const fixture = invoiceFixture(3, layout);
      for (const reference of REFERENCES) {
        for (const language of ["cs", "en"] as const) {
          const { pages } = await renderInvoice({
            ...fixture,
            invoice: { ...fixture.invoice, reference, language },
          });
          for (const line of pages.join("\n").split("\n")) {
            const trimmed = line.trim();
            expect(
              trimmed.startsWith("·") || trimmed.endsWith("·"),
              `${language} ${reference}: ${trimmed}`,
            ).toBe(false);
          }
        }
      }
    });

    test("breaks 60 lines over pages and repeats the table header on each", async () => {
      const data = buildInvoiceTemplateData(
        invoiceFixture(60, layout),
      ).unwrap();
      const { pages } = await render(60, layout);
      expect(pages.length).toBeGreaterThan(2);
      const header = data.labels.description;
      const lineTotal = spaces(
        (data.lines.layout === "single"
          ? data.lines.lines.at(0)?.total
          : undefined) ?? "missing",
      );
      const pagesWithLines = pages.filter((page) => page.includes(lineTotal));
      expect(pagesWithLines.length).toBeGreaterThan(2);
      // Header labels print in capitals; compare case-free.
      for (const page of pagesWithLines) {
        expect(page.toLocaleLowerCase("cs")).toContain(
          header.toLocaleLowerCase("cs"),
        );
      }
      const count = String(pages.length);
      expect(pages.at(-1)).toContain(
        `${data.labels.page} ${count} ${data.labels.pageOf} ${count}`,
      );
    });

    test("repeats standing notes on every page while they fit and prints longer ones once", async () => {
      const fixture = invoiceFixture(60, layout);
      const withNotes = (footerNotes: string) => ({
        ...fixture,
        seller: { ...fixture.seller, footerNotes },
      });
      const marker = "REG-12345";
      const sentence = "Zapsáno v obchodním rejstříku vedeném krajským soudem.";

      const short = await renderInvoice(
        withNotes(`${sentence} ${sentence} ${marker}`),
      );
      expect(short.pages.length).toBeGreaterThan(2);
      for (const page of short.pages) {
        expect(page).toContain(marker);
      }

      const long = await renderInvoice(
        withNotes(`${`${sentence} `.repeat(60)}${marker}`),
      );
      expect(long.pages.join("\n").split(marker)).toHaveLength(2);
      expect(long.pages.at(-1)).toContain(marker);
    });

    test("writes PDF/A-3b identification, an sRGB output intent and the ISDOC attachment", async () => {
      const { bytes } = await render(1, layout);
      const serialized = Buffer.from(bytes).toString("latin1");
      expect(serialized).toMatch(/\/Metadata\s+\d+ 0 R/u);
      const xmp = new TextDecoder().decode(bytes);
      expect(xmp).toContain("<pdfaid:part>3</pdfaid:part>");
      expect(xmp).toContain("<pdfaid:conformance>B</pdfaid:conformance>");
      expect(xmp).toContain(`<pdf:Producer>${PDFA_PRODUCER}</pdf:Producer>`);
      using info = await readDarklineProperties(bytes);
      expect(info.producer).toBe(PDFA_PRODUCER);
      expect(info.created).toBe("2026-09-30T08:00:00Z");
      expect(serialized).toMatch(/\/OutputIntents\s*\[\s*\d+ 0 R/u);
      expect(serialized).toMatch(/\/S\s*\/GTS_PDFA1/u);
      expect(serialized).toMatch(/\/AF\s*\[\s*\d+ 0 R/u);
      expect(serialized).toContain(`/F(${isdoc.name})`);
      expect(serialized).toMatch(/\/AFRelationship\s*\/Alternative/u);
      // The writer stores the associated XML in one Flate stream.
      const attachment =
        /\/Type\/EmbeddedFile\/Subtype\/application#2Fxml[^\n]*\/Filter\/FlateDecode\/Length (\d+)>>\nstream\n/u.exec(
          serialized,
        );
      if (!attachment) {
        throw new TypeError("Expected the embedded ISDOC stream");
      }
      const start = attachment.index + attachment[0].length;
      expect(
        inflateSync(
          bytes.subarray(start, start + Number(attachment[1])),
        ).toString(),
      ).toBe(DUMMY_ISDOC);
    });
  });

  describe("payment QR as SVG", () => {
    test("the SVG paths reproduce the encoder's module matrix exactly", () => {
      const payment = buildInvoicePaymentPayload(invoiceFixture(1, layout));
      expect(payment).not.toBeNull();
      const payload = payment?.unwrap();
      if (payload?.status !== "payable") {
        throw new Error("Fixture must be payable");
      }
      const qr = encode(payload.payload, { border: 4, ecc: "M" });
      const svg = qrSvg(payload.payload);
      const drawn = qr.data.map((row) => row.map(() => false));
      for (const [, x, y, width] of svg.matchAll(/M(\d+) (\d+)h(\d+)/gu)) {
        for (let column = 0; column < Number(width); column += 1) {
          const row = drawn[Number(y)];
          if (row === undefined) {
            throw new Error("Run outside the matrix");
          }
          row[Number(x) + column] = true;
        }
      }
      expect(drawn).toEqual(qr.data);
      expect(svg).toContain(
        `viewBox="0 0 ${String(qr.size)} ${String(qr.size)}"`,
      );
    });
  });

  describe("issued invoices and credit notes", () => {
    const creditFixture = (lineCount: number) => {
      const fixture = invoiceFixture(lineCount, layout);
      return {
        ...fixture,
        invoice: {
          ...fixture.invoice,
          documentType: "credit_note" as const,
          lines: fixture.invoice.lines.map((line) => ({
            ...line,
            netAmount: -line.netAmount,
            vatAmount: -line.vatAmount,
            grossAmount: -line.grossAmount,
          })),
        },
        totals: {
          netAmountMinor: cents(-1 * fixture.totals.netAmountMinor),
          vatAmountMinor: cents(-1 * fixture.totals.vatAmountMinor),
          grossAmountMinor: cents(-1 * fixture.totals.grossAmountMinor),
          vatBreakdown: [],
        },
        settlement: invoicePaymentState({
          documentType: "credit_note",
          status: "finalized",
          totalAmount: -1 * fixture.totals.grossAmountMinor,
          paidAmount: 0,
          creditedAmount: 0,
        }),
      };
    };

    describe.each(["invoice", "credit_note"] as const)(
      "%s document number",
      (kind) => {
        const fixture =
          kind === "invoice" ? invoiceFixture(30, layout) : creditFixture(30);
        const prefix = kind === "invoice" ? "FV" : "Do";
        const numbered = async (
          language: RenderInvoicePdfOptions["invoice"]["language"],
          invoiceNumber: string,
        ) =>
          await checkPrintedIds(
            {
              ...fixture,
              invoice: { ...fixture.invoice, language, invoiceNumber },
              seller: { ...fixture.seller, iban: null },
              originalNumber: kind === "credit_note" ? "FV-2026-001" : null,
            },
            [invoiceNumber],
          );

        test("keeps a short number on one line on every page", async () => {
          const number = `${prefix}-2026-001`;
          const pages = await numbered("cs", number);
          expect(pages.length).toBeGreaterThan(1);
          for (const page of pages) {
            expect(page.split(number)).toHaveLength(3);
          }
        });

        test.each(["cs", "sk", "pl", "en"] as const)(
          "keeps the existing %s title breaks without repeating a hyphen",
          async (language) => {
            // The longer Polish credit title leaves less room in both layouts.
            const polishCredit = language === "pl" && kind === "credit_note";
            const wrapped = {
              clarity: polishCredit
                ? `${prefix}-Legal-Team-West-\nCENTRUM-NorthWest-MW-Office-\nA-2026-1234567890`
                : `${prefix}-Legal-Team-West-CENTRUM-\nNorthWest-MW-Office-A-2026-1234567890`,
              chambers: polishCredit
                ? `${prefix}-Legal-Team-West-CENTRUM-NorthWest-MW-\nOffice-A-2026-1234567890`
                : `${prefix}-Legal-Team-West-CENTRUM-NorthWest-MW-Office-\nA-2026-1234567890`,
            }[layout];
            const number = wrapped.replaceAll("\n", "");
            const pages = await numbered(language, number);
            expect(pages.length).toBeGreaterThan(1);
            expect(pages.at(0)).toContain(wrapped);
            // The title or running header and the footer each print it once.
            for (const page of pages) {
              expect(page.replaceAll("\n", "").split(number)).toHaveLength(3);
            }
          },
        );
      },
    );

    test("an unbroken number fits in the title, running headers and footers", async () => {
      const fixture = invoiceFixture(30, layout);
      const invoiceNumber = "W".repeat(64);
      const pages = await checkPrintedIds(
        { ...fixture, invoice: { ...fixture.invoice, invoiceNumber } },
        [invoiceNumber],
      );
      expect(pages.length).toBeGreaterThan(1);
      for (const page of pages) {
        expect(page.replaceAll("\n", "").split(invoiceNumber)).toHaveLength(3);
      }
    });

    test("preserves the spaces before an overlong reference group", async () => {
      const fixture = invoiceFixture(1, layout);
      const reference = `PO WEST ${"W".repeat(120)}`;
      await checkPrintedIds(
        { ...fixture, invoice: { ...fixture.invoice, reference } },
        [reference],
      );
    });

    test("a breakable reference starts on the usual line", async () => {
      const fixture = invoiceFixture(1, layout);
      const reference = "PO-West-".repeat(20);
      const pages = await checkPrintedIds(
        { ...fixture, invoice: { ...fixture.invoice, reference } },
        [reference],
      );
      const gap = layout === "chambers" ? " " : "\n";
      expect(pages.at(0)).toContain(
        `${INVOICE_PDF_LABELS.cs.reference}${gap}PO-West-`,
      );
    });

    test("keeps the original and the complete order reference clear of the dates", async () => {
      const fixture = creditFixture(1);
      const originalNumber =
        "FV-West-Region-CENTRUM/Pravni-Sluzby-Program-ABC/2026-0981673402";
      const reference = `PO/2026/${"10201876".repeat(31)}`;
      expect(reference).toHaveLength(256);
      await checkPrintedIds(
        {
          ...fixture,
          originalNumber,
          invoice: { ...fixture.invoice, reference },
        },
        [originalNumber, reference],
      );
    });

    test("keeps party, advance and payment identifiers clear of adjacent fields", async () => {
      const fixture = invoiceFixture(2, layout);
      // One of the two equal lines has already been paid as an advance.
      const { totals, settlement } = invoiceFixture(1, layout);
      const buyerRegistrationId =
        "REGNorthWestAndCentralBusinessDirectory2026Section12345678901234";
      const advanceNumber =
        "ZL-2026/West-Kancelar-Legal-Office-Finance-Settlement-2024201901";
      const accountNumber = `2970297/0100/${"1234567890".repeat(5)}`;
      const bic = "KOMBCZPPXXX";
      await checkPrintedIds(
        {
          ...fixture,
          invoice: { ...fixture.invoice, buyerRegistrationId },
          seller: { ...fixture.seller, accountNumber, bic },
          advanceDeductions: [
            {
              advanceNumber,
              vatRateBps: 2100,
              vatTreatment: "domestic_vat",
              netAmount: totals.netAmountMinor,
              vatAmount: totals.vatAmountMinor,
              grossAmount: totals.grossAmountMinor,
            },
          ],
          totals,
          settlement,
        },
        [
          buyerRegistrationId,
          advanceNumber,
          accountNumber,
          fixture.seller.iban,
          bic,
          fixture.invoice.reference,
        ],
      );
    });

    test("a long group in a bank name preserves the language of nearby words", async () => {
      const fixture = invoiceFixture(1, layout);
      const route = "Praha-Brno-".repeat(10);
      const suffix = "W".repeat(60);
      const { pages } = await renderInvoice({
        ...fixture,
        seller: { ...fixture.seller, settlementBankName: route + suffix },
      });
      const text = pages.join("\n");
      expect(text.replaceAll("\n", "")).not.toContain(route + suffix);
      expect(text.replaceAll("-\n-", "-").replaceAll("\n", "")).toContain(
        route + suffix,
      );
    });

    test("Czech prose still repeats the hyphen across a line break", async () => {
      const fixture = invoiceFixture(1, layout);
      const route =
        "Praha-Brno-Bratislava-Vídeň-Linec-Salzburk-Mnichov-Norimberk-Frankfurt-Kolín-Hamburk-Berlín-Drážďany-Liberec-Jičín-Praha";
      const { pages } = await renderInvoice({
        ...fixture,
        invoice: { ...fixture.invoice, notes: `Trasa cesty: ${route}.` },
        seller: { ...fixture.seller, settlementBankName: route },
      });
      const text = pages.join("\n");
      expect(text).not.toContain(route);
      expect(text.replaceAll(/-\r?\n-/gu, "-").split(route)).toHaveLength(3);
    });

    test("an unpaid negative-total credit note prints no payment demand", async () => {
      const input = creditFixture(1);
      expect(input.totals.grossAmountMinor).toBeLessThan(0);
      const data = buildInvoiceTemplateData(input).unwrap();
      expect(data.payment).toEqual({ status: "not_payable" });
      const result = (
        await renderInvoiceWithTypst({
          invoice: input,
          session,
          attachments: [],
          createdAt: CREATED_AT,
        })
      ).unwrap();
      if (result.status !== "rendered") {
        throw new TypeError(result.diagnostics.join("\n"));
      }
      const pdf = await inspectPdfPages(result.pdf);
      const printed = pdf.map(({ text }) => spaces(text)).join("\n");
      const labels = INVOICE_PDF_LABELS[input.invoice.language];
      for (const demand of [
        labels.amountDue,
        labels.payment,
        labels.paid,
        "IBAN",
        "BIC",
        input.seller.iban,
        input.seller.accountNumber,
      ]) {
        expect(printed).not.toContain(demand);
      }
    });
  });

  describe("Typst country invoice wording", () => {
    test.each(["sk", "en"] as const)(
      "extracts mandated Slovak reverse-charge wording in %s",
      async (lang) => {
        const fixture = invoiceFixture(1, layout);
        const sourceLine = fixture.invoice.lines.at(0);
        if (sourceLine === undefined) {
          throw new Error("Fixture must contain an invoice line");
        }
        const input = {
          ...fixture,
          seller: { ...fixture.seller, country: "SK", vatId: "SK1234567890" },
          invoice: {
            ...fixture.invoice,
            language: lang,
            lines: [{ ...sourceLine, vatTreatment: "reverse_charge" as const }],
          },
        };
        const outcome = (
          await renderInvoiceWithTypst({
            invoice: input,
            session,
            attachments: [isdoc],
            createdAt: CREATED_AT,
          })
        ).unwrap();
        if (outcome.status !== "rendered") {
          throw new Error(outcome.diagnostics.join("\n"));
        }
        const text = (await inspectPdfPages(outcome.pdf))
          .map((page) => page.text)
          .join("\n");
        expect(text).toContain("Prenesenie daňovej povinnosti.");
      },
    );

    test("extracts a Slovak exemption reason", async () => {
      const fixture = invoiceFixture(1, layout);
      const sourceLine = fixture.invoice.lines.at(0);
      if (sourceLine === undefined) {
        throw new Error("Fixture must contain an invoice line");
      }
      const input = {
        ...fixture,
        seller: { ...fixture.seller, country: "SK", vatId: "SK1234567890" },
        invoice: {
          ...fixture.invoice,
          language: "en" as const,
          lines: [
            {
              ...sourceLine,
              vatTreatment: "exempt" as const,
              exemptionReason: "§ 38",
            },
          ],
        },
      };
      const outcome = (
        await renderInvoiceWithTypst({
          invoice: input,
          session,
          attachments: [isdoc],
          createdAt: CREATED_AT,
        })
      ).unwrap();
      if (outcome.status !== "rendered") {
        throw new Error(outcome.diagnostics.join("\n"));
      }
      const text = (await inspectPdfPages(outcome.pdf))
        .map((page) => page.text)
        .join("\n");
      expect(text).toContain("Dodanie je oslobodené od dane.");
      // The section sign keeps its number on the line in every language. A
      // face may map its no-break space to the space in the text layer.
      expect(spaces(text)).toContain("§ 38");
    });
  });

  test("Slovak payment documents carry the complete official print mark at its recommended size", () => {
    const fixture = invoiceFixture(1, layout);
    const slovak = buildInvoiceTemplateData({
      ...fixture,
      seller: {
        ...fixture.seller,
        iban: "SK2711000000123456789012",
        country: "SK",
        bic: "FIKTSKBA",
      },
      invoice: { ...fixture.invoice, currency: "EUR", language: "sk" },
    }).unwrap();
    if (slovak.payment?.status !== "due") {
      throw new TypeError("Expected Slovak payment");
    }
    expect(slovak.payment.qr?.visibleWidthMm).toBe(37.254);
    // The frame is its own quiet zone.
    expect(slovak.payment.qr?.quietZoneMm).toBe(0);
    expect(slovak.payment.qr?.svg).toContain('viewBox="0 0 64 75"');
    // The official frame carries the wordmark; no caption repeats it.
    expect(slovak.payment.qr?.caption).toBeNull();
    for (const id of ["g3522-3", "g3493-4", "g3487-0"]) {
      expect(slovak.payment.qr?.svg).toContain(`id="${id}"`);
    }
    const czech = buildInvoiceTemplateData(fixture).unwrap();
    if (czech.payment?.status !== "due") {
      throw new TypeError("Expected Czech payment");
    }
    expect(czech.payment.qr?.visibleWidthMm).toBe(22);
    expect(czech.payment.qr?.visibleHeightMm).toBe(22);
    expect(czech.payment.qr?.quietZoneMm).toBeGreaterThan(0);
    expect(czech.payment.qr?.caption).toBe("QR Platba");
    expect(czech.payment.qr?.svg).not.toContain('id="g3522-3"');
  });

  const textOfInvoice = async (
    invoice: Parameters<typeof buildInvoiceTemplateData>[0],
  ) => {
    const outcome = (
      await renderInvoiceWithTypst({ invoice, session, createdAt: CREATED_AT })
    ).unwrap();
    if (outcome.status !== "rendered") {
      throw new Error(outcome.diagnostics.join("\n"));
    }
    const pdf = await inspectPdfPages(outcome.pdf);
    return pdf.map(({ text }) => spaces(text)).join("\n");
  };

  const nonPayerFixture = () => {
    const fixture = invoiceFixture(2, layout);
    const lines = fixture.invoice.lines.map((line) => ({
      ...line,
      vatAmount: 0,
      grossAmount: line.netAmount,
      vatRateBps: 0,
      vatTreatment: "not_vat_payer" as const,
    }));
    const net = cents(lines.reduce((sum, line) => sum + line.netAmount, 0));
    return {
      ...fixture,
      seller: { ...fixture.seller, vatId: null },
      invoice: { ...fixture.invoice, lines },
      totals: {
        netAmountMinor: net,
        vatAmountMinor: cents(0),
        grossAmountMinor: net,
        vatBreakdown: [
          {
            vatTreatment: "not_vat_payer" as const,
            vatRateBps: 0,
            netAmountMinor: net,
            vatAmountMinor: cents(0),
            grossAmountMinor: net,
          },
        ],
      },
    };
  };

  describe("Typst invoice layout follows the seller's VAT status", () => {
    test("a seller outside VAT prints no VAT columns or breakdown, and its status once", async () => {
      const input = nonPayerFixture();
      const data = buildInvoiceTemplateData(input).unwrap();
      expect(data.vatLayout).toBe("non_payer");
      expect(data.heading.kind).toBeNull();
      // The status sits under the seller's IDs; no note repeats it.
      expect(data.seller?.vatStatus).toBe(INVOICE_PDF_LABELS.cs.nonPayer);
      expect(data.legalNotes).toEqual([]);
      const text = await textOfInvoice(input);
      expect(text).not.toContain("Dodavatel není plátcem DPH.");
      expect(text.match(/Neplátce DPH/gu)).toHaveLength(1);
      // No rate prints: neither clarity's rate column nor chambers' rate
      // under each line.
      expect(text.toLocaleLowerCase("cs")).not.toMatch(/dph(?: \d+)? %/u);
      expect(text).not.toContain(INVOICE_PDF_LABELS.cs.net);
      expect(text).toContain(spaces(data.totals.gross));
    });

    test("a VAT payer names the tax document and marks each exempt rate with its note", async () => {
      const fixture = invoiceFixture(2, layout);
      const [domestic, reverse] = fixture.invoice.lines;
      if (domestic === undefined || reverse === undefined) {
        throw new TypeError("Expected two lines");
      }
      const input = {
        ...fixture,
        invoice: {
          ...fixture.invoice,
          lines: [
            domestic,
            {
              ...reverse,
              vatAmount: 0,
              grossAmount: reverse.netAmount,
              vatRateBps: 0,
              vatTreatment: "reverse_charge" as const,
            },
          ],
        },
      };
      const data = buildInvoiceTemplateData(input).unwrap();
      expect(data.vatLayout).toBe("vat_payer");
      expect(data.heading.kind).toBe(INVOICE_PDF_LABELS.cs.taxDocument);
      expect(data.legalNotes).toEqual([
        { mark: 1, text: "Daň odvede zákazník." },
      ]);
      if (data.lines.layout !== "single") {
        throw new TypeError("Expected one matter's lines");
      }
      expect(data.lines.lines.map(({ noteMark }) => noteMark)).toEqual([
        null,
        1,
      ]);
      const text = await textOfInvoice(input);
      expect(text).toContain("Daň odvede zákazník.");
      // Clarity's rate header and chambers' rate under each line never break
      // before the percent sign.
      const rate = { clarity: "DPH %", chambers: "DPH 21 %" } satisfies Record<
        InvoiceLayout,
        string
      >;
      expect(spaces(text)).toContain(rate[layout]);
    });
  });

  describe("Typst payment block", () => {
    test.each(INVOICE_PAYMENT_INSTRUCTIONS)(
      "prints a %s request without a remittance slip",
      async (paymentInstruction) => {
        const fixture = invoiceFixture(1, layout);
        const text = await textOfInvoice({
          ...fixture,
          invoice: { ...fixture.invoice, paymentInstruction },
        });
        expect(text).toContain(INVOICE_PDF_LABELS.cs[paymentInstruction]);
        expect(text).not.toContain("IBAN");
        expect(text).not.toContain("2970297/0100");
        expect(text).not.toContain(INVOICE_PDF_LABELS.cs.variableSymbol);
        expect(text).not.toContain(INVOICE_PDF_LABELS.cs.paid);
      },
    );

    test("groups the IBAN in fours and orders the details as the language reads them", () => {
      const fixture = invoiceFixture(1, layout);
      const seller = { ...fixture.seller, iban: "CZ3301000000000002970297" };
      const data = buildInvoiceTemplateData({ ...fixture, seller }).unwrap();
      if (data.payment?.status !== "due") {
        throw new TypeError("Expected payment instructions");
      }
      const accountNumber = {
        label: INVOICE_PDF_LABELS.cs.accountNumber,
        value: "2970297/0100",
      };
      expect(data.payment.accountNumber).toEqual(accountNumber);
      // A Czech reader pays from the domestic account number first.
      expect(data.payment.details.slice(0, 2)).toEqual([
        { ...accountNumber, kind: "identifier" },
        {
          kind: "identifier",
          label: "IBAN",
          value: "CZ33 0100 0000 0000 0297 0297",
        },
      ]);
      const english = buildInvoiceTemplateData({
        ...fixture,
        seller,
        invoice: { ...fixture.invoice, language: "en" },
      }).unwrap();
      if (english.payment?.status !== "due") {
        throw new TypeError("Expected payment instructions");
      }
      expect(english.payment.details.at(0)).toEqual({
        kind: "identifier",
        label: "IBAN",
        value: "CZ33 0100 0000 0000 0297 0297",
      });
    });

    test("a finalized invoice's symbol is its number; a draft's waits for issue", () => {
      const fixture = invoiceFixture(1, layout);
      const finalized = {
        ...fixture,
        invoice: {
          ...fixture.invoice,
          invoiceNumber: "FV-2026-0042",
          reference: null,
        },
      };
      const issued = buildInvoiceTemplateData(finalized).unwrap();
      if (issued.payment?.status !== "due") {
        throw new TypeError("Expected payment instructions");
      }
      const symbolOf = (payment: {
        details: { label: string; value: string }[];
      }) =>
        payment.details.find(
          ({ label }) => label === INVOICE_PDF_LABELS.cs.variableSymbol,
        );
      expect(symbolOf(issued.payment)?.value).toBe("20260042");
      expect(buildInvoicePaymentPayload(finalized)?.unwrap()).toMatchObject({
        payload: expect.stringContaining("*X-VS:20260042*"),
      });

      // A draft may still carry a number that issuing replaces.
      const draft = {
        ...finalized,
        invoice: { ...finalized.invoice, status: "draft" as const },
      };
      const drafted = buildInvoiceTemplateData(draft).unwrap();
      if (drafted.payment?.status !== "due") {
        throw new TypeError("Expected payment instructions");
      }
      expect(drafted.heading.number).toBeNull();
      // No placeholder symbol: the row appears once issuing assigns one.
      expect(symbolOf(drafted.payment)).toBeUndefined();
      expect(buildInvoicePaymentPayload(draft)?.unwrap()).toMatchObject({
        payload: expect.not.stringContaining("X-VS"),
      });
    });
  });
});
