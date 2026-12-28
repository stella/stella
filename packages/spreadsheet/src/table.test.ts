import { expect, test } from "bun:test";

import { CSV_PARSE_STATUS, parseCSV } from "./csv.ts";
import type { SpreadsheetTable } from "./table.ts";
import { tableToCsv } from "./table.ts";

const TABLE = {
  columns: [{ header: "Name, code" }, { header: "=Value" }],
  rows: [
    [
      { type: "text", text: '=HYPERLINK("https://example.com")' },
      { type: "number", value: -1.5, text: "-1.50", numberFormat: "0.00" },
    ],
    [
      { type: "text", text: "Žluťoučký\nkůň" },
      { type: "date", value: "2026-02-28", text: "28.02.2026" },
    ],
  ],
  totals: [
    { type: "text", text: "Total" },
    { type: "number", value: -1.5, text: "-1.50" },
  ],
} as const satisfies SpreadsheetTable;

test("CSV holds the header, every row's text and the totals last", () => {
  expect(parseCSV(tableToCsv(TABLE))).toEqual({
    status: CSV_PARSE_STATUS.SUCCESS,
    rows: [
      ["Name, code", "=Value"],
      ['=HYPERLINK("https://example.com")', "-1.50"],
      ["Žluťoučký\nkůň", "28.02.2026"],
      ["Total", "-1.50"],
    ],
  });
});

test("no CSV cell starts with a character a spreadsheet evaluates", () => {
  const csv = tableToCsv({
    columns: [{ header: "=A" }],
    rows: ["+1", "-1", "@a", "=1", " =1", "\n=1"].map((text) => [
      { type: "text", text },
    ]),
  });
  expect(csv).toBe('"\t=A"\n"\t+1"\n"\t-1"\n"\t@a"\n"\t=1"\n"\t =1"\n"\t\n=1"');
});
