import { expect, test } from "bun:test";

import { XLSX_MIME_TYPE } from "@stll/api-contract/mime-types";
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
  currency: "EUR",
  reference: "0011",
  seller: { name: "Office" },
  buyer: { name: "=1+2" },
  totals: { grossAmountMinor: cents(-5000) },
} as const;

test("the payment workbook preserves text and dates beside numeric refunds", async () => {
  const payment = {
    origin: "recorded",
    amount: 1250,
    paidOn: "2026-10-04",
    method: "card",
    voidedAt: null,
    note: "Internal note",
    reference: "Internal reference",
  } as const;
  const result = await buildInvoiceExportFile({
    records: [credit],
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
