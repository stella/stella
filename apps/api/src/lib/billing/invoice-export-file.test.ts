import { expect, test } from "bun:test";

import { XLSX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { cents } from "@stll/money";
import { readXlsxRows } from "@stll/spreadsheet/read-xlsx";

import { buildInvoiceExportFile } from "./invoice-export-file";

const credit = {
  id: "0192d6a4-7c1e-7b55-9a3e-2f1b6c8d4e02",
  number: "000012",
  originalNumber: "000011",
  documentType: "credit_note",
  status: "finalized",
  issueDate: "2026-09-30",
  reference: "0011",
  seller: { name: "Office" },
  buyer: { name: "=1+2" },
} as const;

const refundWorkbook = async (currency: string, amount: number) => {
  const payment = {
    origin: "recorded",
    amount,
    paidOn: "2026-10-04",
    method: "card",
    voidedAt: null,
    note: "Internal note",
    reference: "Internal reference",
  } as const;
  return await buildInvoiceExportFile({
    records: [
      {
        ...credit,
        currency,
        totals: { grossAmountMinor: cents(-Math.max(5000, amount)) },
      },
    ],
    format: "xlsx_payments",
    lang: "cs",
    packageId: "payments",
    ledger: new Map([
      [
        credit.id,
        {
          payments: [payment, { ...payment, voidedAt: new Date(0) }],
          creditedAmount: 0,
        },
      ],
    ]),
  });
};

test("the payment workbook preserves text and dates beside numeric refunds", async () => {
  const result = await refundWorkbook("EUR", 1250);
  const file = result.unwrap();
  expect(file.extension).toBe("xlsx");
  expect(file.contentType).toBe(XLSX_MIME_TYPE);
  const workbook = await readXlsxRows(new Uint8Array(file.body).buffer, {
    maxColumns: 12,
    maxRows: 2,
  });
  const rows = workbook.unwrap();
  expect(rows).toHaveLength(2);
  expect(rows[0]?.cells.at(-1)?.value).toBe("Úhrady (+) / vratky (−)");
  expect(rows[1]?.cells.map((cell) => cell?.value)).toEqual([
    "000012",
    "Dobropis",
    "2026-09-30",
    "Office",
    "=1+2",
    "0011",
    "000011",
    "EUR",
    "Evidovaná platba",
    "2026-10-04",
    "Karta",
    "-12.5",
  ]);
  expect(rows[1]?.cells.at(-1)?.type).toBe("n");
});

test.each([
  ["JPY", "JPY", "-1251", ""],
  ["EUR", "€", "-12.51", ".00"],
  ["KWD", "KWD", "-1.251", ".000"],
  ["CLF", "CLF", "-0.1251", ".0000"],
] as const)(
  "refunds show the full %s amount in the worksheet",
  async (currency, label, value, suffix) => {
    const result = await refundWorkbook(currency, 1251);
    const zip = await ZipArchive.read(result.unwrap().body);
    const styles = await zip.entry("xl/styles.xml")?.text();
    const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
    expect(styles).toContain(`formatCode="&quot;${label}&quot;#,##0${suffix}"`);
    expect(sheet).toContain(`<v>${value}</v>`);
  },
);

test("a 15-digit payment remains a numeric refund", async () => {
  const result = await refundWorkbook("EUR", 999_999_999_999_999);
  const zip = await ZipArchive.read(result.unwrap().body);
  const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
  expect(sheet).toContain("<v>-9999999999999.99</v>");
});

test.each([Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1])(
  "refuse a workbook when %i cents cannot retain every cent in a numeric cell",
  async (amount) => {
    const result = await refundWorkbook("EUR", amount);
    expect(result.isErr() && result.error.message).toContain("precision");
  },
);
