import { Result } from "better-result";
import { expect, test } from "bun:test";

import type { InvoiceReport } from "@stll/api-contract/invoice-report";
import { ZipArchive } from "@stll/docx-core/zip";
import { cents } from "@stll/money";

import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { buildAccountantArchive } from "./accountant-archive";

const document = {
  id: "invoice-1",
  number: "FV/1",
  documentType: "invoice",
  issueDate: "2026-03-05",
  taxableSupplyDate: null,
  gross: 12_100,
  vat: 2100,
  outstanding: 12_100,
  currentExcess: 0,
} as const;
const group = {
  sellerId: "seller-1",
  sellerName: "Dvořáková, s.r.o.",
  currency: "CZK",
  issued: 24_200,
  advances: 0,
  credits: 0,
  vat: 4200,
  received: 0,
  refunded: 0,
  outstanding: 24_200,
  currentExcess: 0,
  documents: [document, { ...document, id: "invoice-2", number: "FV_1" }],
  legacySettlements: [],
  payments: [],
  vatBreakdown: [
    { rateBps: 2100, treatment: "domestic_vat", net: 20_000, vat: 4200 },
  ],
} satisfies InvoiceReport["groups"][number];

const report = {
  month: "2026-03",
  basis: "issue",
  revision: "a".repeat(64),
  groups: [group],
} satisfies InvoiceReport;
const options = {
  report,
  records: [],
  format: "none",
  lang: "en",
  renderPdf: async (id: string) => Result.ok(new TextEncoder().encode(id)),
} satisfies Parameters<typeof buildAccountantArchive>[0];

test("the archive preserves the report groups, even with no documents or colliding filenames", async () => {
  const paymentGroup = {
    ...group,
    sellerId: "seller-2",
    currency: "JPY",
    issued: 0,
    vat: 0,
    outstanding: 0,
    received: 123,
    refunded: 42,
    documents: [],
    vatBreakdown: [],
    legacySettlements: [
      {
        id: "legacy-1",
        invoiceId: "credit-5",
        number: "=CN",
        recordDate: "2026-03-03",
        amount: -201,
      },
    ],
    payments: [
      {
        id: "payment-3",
        invoiceId: "invoice-3",
        number: "FV/2025",
        paidOn: "2026-03-02",
        amount: 123,
        method: "bank_transfer",
        reference: "=1+1",
      },
      {
        id: "refund-4",
        invoiceId: "credit-4",
        number: "CN/2025",
        paidOn: "2026-03-03",
        amount: -42,
        method: "bank_transfer",
        reference: null,
      },
    ],
  } satisfies InvoiceReport["groups"][number];
  const file = (
    await buildAccountantArchive({
      ...options,
      report: { ...report, groups: [group, paymentGroup] },
    })
  ).unwrap();
  const zip = await ZipArchive.read(file.body);
  const first = "1-Dvořáková, s.r.o.-CZK";
  const second = "2-Dvořáková, s.r.o.-JPY";
  expect(await zip.entry("summary.csv")?.text()).toContain(
    '"Dvořáková, s.r.o.",CZK,242.00,0.00,0.00,42.00,0.00,0.00,242.00',
  );
  expect(await zip.entry(`${first}/vat.csv`)?.text()).toContain(
    "2100,domestic_vat,CZK,200.00,42.00",
  );
  expect(await zip.entry(`${first}/1-FV_1.pdf`)?.text()).toBe("invoice-1");
  expect(await zip.entry(`${first}/2-FV_1.pdf`)?.text()).toBe("invoice-2");
  expect(await zip.entry(`${second}/payments.csv`)?.text()).toContain(
    'payment-3,FV/2025,2026-03-02,JPY,123,bank_transfer,"\t=1+1"',
  );
  expect(await zip.entry(`${second}/payments.csv`)?.text()).toContain(
    'refund-4,CN/2025,2026-03-03,JPY,"\t-42",bank_transfer,',
  );
  expect(await zip.entry("summary.csv")?.text()).toContain(
    '"Dvořáková, s.r.o.",JPY,0,0,0,0,123,42,0',
  );
  expect(zip.entry(`${first}/legacy-settlements.csv`)).toBeUndefined();
  expect(zip.paths().some((path) => path.endsWith("current-excess.csv"))).toBe(
    false,
  );
  expect(await zip.entry(`${second}/legacy-settlements.csv`)?.text()).toBe(
    'settlement_id,number,record_date,currency,amount\r\nlegacy-1,"\t=CN",2026-03-03,JPY,"\t-201"\r\n',
  );
  expect(await zip.entry(`${second}/payments.csv`)?.text()).not.toContain(
    "legacy-1",
  );
  expect(zip.paths().filter((path) => path.endsWith(".pdf"))).toHaveLength(2);
  expect(zip.paths().some((path) => path.endsWith(".xml"))).toBe(false);
});

test("long invoice numbers cut to the same text stay separate PDF files", async () => {
  // The cut at 48 characters falls right after the dot, or inside the emoji.
  const name = "2026-".padEnd(47, "0");
  const start = `${name}.`;
  const seller = "a".repeat(47);
  const file = (
    await buildAccountantArchive({
      ...options,
      report: {
        ...report,
        groups: [
          {
            ...group,
            sellerName: `${seller}😀`,
            documents: [
              { ...document, number: `${start}1` },
              { ...document, id: "invoice-2", number: `${start}2` },
              { ...document, id: "invoice-3", number: `${name}😀` },
            ],
          },
        ],
      },
    })
  ).unwrap();
  const zip = await ZipArchive.read(file.body);
  const folder = `1-${seller}-CZK`;
  expect(await zip.entry(`${folder}/1-${name}.pdf`)?.text()).toBe("invoice-1");
  expect(await zip.entry(`${folder}/2-${name}.pdf`)?.text()).toBe("invoice-2");
  expect(await zip.entry(`${folder}/3-${name}.pdf`)?.text()).toBe("invoice-3");
});

test("a later PDF failure refuses the whole handoff", async () => {
  const failure = new HandlerError({
    status: 409,
    message: "Unable to render invoice",
  });
  const result = await buildAccountantArchive({
    ...options,
    renderPdf: async (id) =>
      id === document.id ? options.renderPdf(id) : Result.err(failure),
  });
  expect(result).toEqual(Result.err(failure));
});

test("POHODA XML contains the group's documents and requires the seller registration number", async () => {
  const withRegistration = async (registrationNumber: string) =>
    await buildAccountantArchive({
      ...options,
      format: "pohoda",
      records: group.documents.map((doc) => ({
        id: doc.id,
        number: doc.number,
        documentType: doc.documentType,
        issueDate: doc.issueDate,
        taxableSupplyDate: null,
        dueDate: null,
        paidDate: null,
        originalNumber: null,
        originalIssueDate: null,
        status: "sent",
        currency: group.currency,
        reference: null,
        notes: null,
        scope: {
          type: "matter",
          matter: { id: "matter-1", name: "Nájem bytu", reference: null },
        },
        seller: {
          name: group.sellerName,
          homeCurrency: group.currency,
          registrationNumber,
        },
        buyer: { name: "Matěj Šafránek" },
        lines: [],
        advanceDeductions: [],
        totals: {
          netAmountMinor: cents(10_000),
          vatAmountMinor: cents(doc.vat),
          grossAmountMinor: cents(doc.gross),
          vatBreakdown: [],
        },
      })),
    });
  const refused = await withRegistration("");
  expect(refused.isErr() && refused.error.status).toBe(409);
  const zip = await ZipArchive.read(
    (await withRegistration("12345678")).unwrap().body,
  );
  const xml = await zip.entry("1-Dvořáková, s.r.o.-CZK/pohoda.xml")?.text();
  for (const doc of group.documents) {
    expect(xml).toContain(doc.number);
  }
});

test("an accountant CSV preserves each minor unit at the safe integer boundary", async () => {
  const gross = Number.MAX_SAFE_INTEGER - 1;
  const result = await buildAccountantArchive({
    ...options,
    report: {
      ...report,
      groups: [
        {
          ...group,
          issued: gross,
          vat: 0,
          outstanding: gross,
          documents: [{ ...document, gross, vat: 0, outstanding: gross }],
          vatBreakdown: [
            { rateBps: 0, treatment: "not_vat_payer", net: gross, vat: 0 },
          ],
        },
      ],
    },
  });
  const zip = await ZipArchive.read(result.unwrap().body);
  expect(await zip.entry("summary.csv")?.text()).toContain(
    "CZK,90071992547409.90,",
  );
  expect(
    await zip.entry("1-Dvořáková, s.r.o.-CZK/documents.csv")?.text(),
  ).toContain("CZK,90071992547409.90,");
});
