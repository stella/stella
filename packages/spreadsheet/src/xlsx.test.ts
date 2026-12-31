import { materializeXlsxWorkbook } from "@silurus/ooxml/node";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as SSF from "ssf";

import { ZipArchive } from "@stll/docx-core/zip";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { toWorksheetName, XLSX_LIMITS } from "./limits.ts";
import type { SpreadsheetCell, SpreadsheetTable } from "./table.ts";
import { tableToXlsx } from "./xlsx.ts";

type WriteOptions = Partial<Parameters<typeof tableToXlsx>[1]>;

const write = async (table: SpreadsheetTable, options: WriteOptions = {}) =>
  (await tableToXlsx(table, { worksheetName: "Parts", ...options })).unwrap();

type ReadWorkbook = Awaited<ReturnType<typeof materializeXlsxWorkbook>>;
type ReadValue =
  ReadWorkbook["worksheets"][number]["rows"][number]["cells"][number]["value"];

const plainValue = (value: ReadValue): string | number | null => {
  if (value.type === "text") {
    return value.text;
  }
  return value.type === "number" ? value.number : null;
};

/**
 * The workbook as a separate OOXML parser reads it. `shown` is what the
 * reader displays: the value under its cell's own number format.
 */
const read = async (table: SpreadsheetTable, options?: WriteOptions) => {
  const { workbookIndex, worksheets } = await materializeXlsxWorkbook(
    await write(table, options),
  );
  const sheet = worksheets.at(0) ?? panic("The workbook has no worksheet");
  const { cellXfs, fills, fonts, numFmts } = workbookIndex.styles;
  return {
    sheet,
    rows: sheet.rows.map((row) =>
      row.cells.map(({ formula, styleIndex = 0, value }) => {
        const xf = cellXfs[styleIndex] ?? panic("A cell has no style");
        const format =
          numFmts.find(({ numFmtId }) => numFmtId === xf.numFmtId)
            ?.formatCode ?? xf.numFmtId;
        return {
          value: plainValue(value),
          shown:
            value.type === "number" ? SSF.format(format, value.number) : null,
          bold: fonts[xf.fontId]?.bold,
          underline: fonts[xf.fontId]?.underline,
          color: fonts[xf.fontId]?.color ?? null,
          fill: fills[xf.fillId]?.fgColor ?? null,
          formula,
        };
      }),
    ),
  };
};

const text = (value: string): SpreadsheetCell => ({
  type: "text",
  text: value,
});
const money = (value: number): SpreadsheetCell => ({
  type: "number",
  value,
  text: value.toFixed(2),
  numberFormat: "#,##0.00",
});

/** An inventory list: ids, decimal amounts, dates and a totals row. */
const INVENTORY = {
  columns: [
    { header: "Kód dílu" },
    { header: "Množství" },
    { header: "Poslední pohyb" },
    { header: "ID" },
  ],
  rows: [
    [
      text("000123"),
      money(1234.5),
      {
        type: "date",
        value: "2026-02-28",
        text: "28.02.2026",
        numberFormat: String.raw`dd\.mm\.yyyy`,
      },
      { type: "number", value: 7, text: "7" },
    ],
    [
      text("Žárovka 😀 & <spol.>"),
      money(-0.25),
      { type: "date", value: "2024-02-29", text: "29.02.2024" },
      { type: "number", value: 12_345, text: "12345" },
    ],
  ],
  totals: [text("CELKEM"), money(1234.25), text(""), text("")],
} as const satisfies SpreadsheetTable;

describe("a workbook read back by another parser", () => {
  test("keeps text, numbers, formats and the bold totals row", async () => {
    const { rows, sheet } = await read(INVENTORY);

    expect(sheet.name).toBe("Parts");
    expect(rows.map((row) => row.map(({ value }) => value))).toEqual([
      ["Kód dílu", "Množství", "Poslední pohyb", "ID"],
      ["000123", 1234.5, 46_081, 7],
      ["Žárovka 😀 & <spol.>", -0.25, 45_351, 12_345],
      ["CELKEM", 1234.25, "", ""],
    ]);
    expect(rows.map((row) => row.at(1)?.shown)).toEqual([
      null,
      "1,234.50",
      "-0.25",
      "1,234.25",
    ]);
    expect(rows.at(2)?.at(3)?.shown).toBe("12345");
    expect(rows.map((row) => row.map(({ bold }) => bold))).toEqual([
      [true, true, true, true],
      [false, false, false, false],
      [false, false, false, false],
      [true, true, true, true],
    ]);
  });

  test("dates are day numbers shown as the calendar date", async () => {
    const { rows } = await read(INVENTORY);
    expect(rows.at(1)?.at(2)?.shown).toBe("28.02.2026");
    // Without a format the reader applies its own short date.
    expect(rows.at(2)?.at(2)?.shown).toBe("2/29/24");
  });

  test("freezes the header and filters the rows above the totals", async () => {
    const { sheet } = await read(INVENTORY);
    expect(sheet).toMatchObject({ freezeRows: 1, freezeCols: 0 });
    expect(sheet.autoFilter).toMatchObject({
      top: 1,
      bottom: 3,
      left: 1,
      right: 4,
    });

    const pinned = await read(INVENTORY, { freezeFirstColumn: true });
    expect(pinned.sheet).toMatchObject({ freezeRows: 1, freezeCols: 1 });
  });

  test("columns fit their longest text, totals included, within bounds", async () => {
    const { sheet } = await read({
      columns: [{ header: "A" }, { header: "B" }, { header: "C" }],
      rows: [[text("x"), text("x".repeat(20)), text("x".repeat(500))]],
      totals: [text(""), text("x".repeat(25)), text("")],
    });
    expect([1, 2, 3].map((column) => sheet.colWidths[column])).toEqual([
      12, 30, 42,
    ]);
  });

  test("keeps links, fills and notes with their authors", async () => {
    const { rows, sheet } = await read({
      columns: [{ header: "File" }, { header: "Risk" }],
      rows: [
        [
          {
            type: "text",
            text: "Lease.docx",
            hyperlink: "https://app.example.test/d?a=1&b=2",
          },
          {
            type: "text",
            text: "High",
            fill: "FFFDECEC",
            note: { author: "R&D", text: "Net 30 > Net 15" },
          },
        ],
        [
          text("Annex.docx"),
          { ...money(1), fill: "FFFDECEC", note: { author: "QA", text: "ok" } },
        ],
      ],
    });
    expect(sheet.hyperlinks).toMatchObject([
      { row: 2, col: 1, url: "https://app.example.test/d?a=1&b=2" },
    ]);
    expect(sheet.comments).toMatchObject([
      { cellRef: "B2", author: "R&D", text: "Net 30 > Net 15" },
      { cellRef: "B3", author: "QA", text: "ok" },
    ]);
    expect(rows.map((row) => row.at(1)?.fill?.toUpperCase())).toEqual([
      expect.stringContaining("E5E7EB"),
      expect.stringContaining("FDECEC"),
      expect.stringContaining("FDECEC"),
    ]);
    expect(rows.at(1)?.at(0)?.fill).toBeNull();
  });

  test("styles linked cells as links, except in the totals row", async () => {
    const link: SpreadsheetCell = {
      type: "text",
      text: "Lease.docx",
      hyperlink: "https://app.example.test/d",
    };
    const { rows } = await read({
      columns: [{ header: "File" }, { header: "Note" }],
      rows: [[link, text("plain")]],
      totals: [link, text("")],
    });

    expect(rows.at(1)?.at(0)).toMatchObject({ underline: true, bold: false });
    expect(rows.at(1)?.at(0)?.color?.toUpperCase()).toContain("1D4ED8");
    expect(rows.at(1)?.at(1)).toMatchObject({ underline: false, bold: false });
    expect(rows.at(2)?.at(0)).toMatchObject({ underline: false, bold: true });
  });

  test(
    "any text comes back as the same text and never as a formula",
    async () => {
      const cellText = fc.oneof(
        fc.string({ unit: "binary", maxLength: 60 }),
        fc
          .tuple(fc.constantFrom("=", "+", "-", "@", "\t=", " ="), fc.string())
          .map(([prefix, rest]) => `${prefix}${rest}`),
      );
      await assertProperty(
        "any text comes back as the same text and never as a formula",
        fc.property(
          fc.array(fc.tuple(cellText, cellText), {
            minLength: 1,
            maxLength: 10,
          }),
          async (values) => {
            const { rows } = await read({
              columns: [{ header: "=A" }, { header: "@B" }],
              rows: values.map((row) => row.map(text)),
            });
            const cells = rows.slice(1).flat();
            expect(cells.map(({ value }) => value)).toEqual(
              // What XML 1.0 can carry, with its line-end normalisation.
              values
                .flat()
                .map((value) =>
                  value
                    .replace(
                      /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,
                      "",
                    )
                    .replace(/\r\n?/gu, "\n"),
                ),
            );
            for (const { formula } of rows.flat()) {
              expect(formula).toBeUndefined();
            }
          },
        ),
        { numRuns: 50 },
      );
    },
    propertyTestTimeout(20_000),
  );
});

// The reader above keeps outer spaces either way; Excel drops them unless told.
test("marks outer spaces to be kept", async () => {
  const zip = await ZipArchive.read(
    await write({ columns: [{ header: "A" }], rows: [[text(" x ")]] }),
  );
  expect(await zip.entry("xl/worksheets/sheet1.xml")?.text()).toContain(
    '<t xml:space="preserve"> x </t>',
  );
});

describe("what one worksheet cannot hold", () => {
  const refusal = async (
    table: Partial<SpreadsheetTable>,
    worksheetName = "Parts",
  ) => {
    const result = await tableToXlsx(
      { columns: [{ header: "A" }], rows: [], ...table },
      { worksheetName },
    );
    return result.isErr() ? result.error.reason : "written";
  };

  test("counts the header and totals rows against the row limit", async () => {
    // Refused before any row is written, so one shared empty row will do.
    const rows = (count: number) => Array.from({ length: count }, () => []);
    expect(await refusal({ rows: rows(XLSX_LIMITS.rows) })).toBe("rows");
    expect(
      await refusal({ rows: rows(XLSX_LIMITS.rows - 1), totals: [] }),
    ).toBe("rows");
  });

  test("takes the last column and refuses the next", async () => {
    const columns = (count: number) =>
      Array.from({ length: count }, () => ({ header: "A" }));
    expect(await refusal({ columns: columns(XLSX_LIMITS.columns) })).toBe(
      "written",
    );
    expect(await refusal({ columns: columns(XLSX_LIMITS.columns + 1) })).toBe(
      "columns",
    );
    expect(
      await refusal({
        rows: [Array.from({ length: XLSX_LIMITS.columns + 1 }, () => text(""))],
      }),
    ).toBe("columns");
  });

  test("refuses text past the cell limit wherever it stands", async () => {
    const full = "x".repeat(XLSX_LIMITS.cellText);
    const over = `${full}x`;
    const note = (value: string): SpreadsheetCell => ({
      ...text(""),
      note: { author: "QA", text: value },
    });
    expect(
      await refusal({
        columns: [{ header: full }],
        rows: [[text(full)], [note(full)]],
        // A character the file never holds does not count.
        totals: [text(`${full}\u0000`)],
      }),
    ).toBe("written");
    expect(await refusal({ columns: [{ header: over }] })).toBe("cell-text");
    expect(await refusal({ rows: [[text(over)]] })).toBe("cell-text");
    expect(await refusal({ rows: [[note(over)]] })).toBe("cell-text");
    expect(await refusal({ totals: [text(over)] })).toBe("cell-text");
    // An emoji is two of the units the limit counts.
    expect(await refusal({ rows: [[text(`${full.slice(1)}😀`)]] })).toBe(
      "cell-text",
    );
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses the number %p",
    async (value) => {
      expect(await refusal({ rows: [[money(value)]] })).toBe("number");
    },
  );

  test.each([
    ["1900-03-01", "written"],
    ["9999-12-31", "written"],
    ["1900-02-28", "date"],
    ["2026-02-30", "date"],
    ["2025-02-29", "date"],
    ["2026-2-3", "date"],
    ["2026-02-03T00:00:00Z", "date"],
    ["", "date"],
  ])("date %p is %s", async (value, expected) => {
    expect(
      await refusal({ rows: [[{ type: "date", value, text: value }]] }),
    ).toBe(expected);
  });

  test.each(["", " ", "a/b", "'quoted'", "x".repeat(32), "a\u0000"])(
    "refuses the worksheet name %p",
    async (name) => {
      expect(await refusal({}, name)).toBe("worksheet-name");
    },
  );

  test("a name made from any text is one the writer takes", async () => {
    await assertProperty(
      "a name made from any text is one the writer takes",
      fc.property(
        fc.oneof(
          fc.string({ unit: "binary", maxLength: 60 }),
          fc.string({
            unit: fc.constantFrom("'", " ", "/", "a", "😀", "\u0000"),
            maxLength: 60,
          }),
        ),
        async (value) => {
          expect(await refusal({}, toWorksheetName(value, "Table"))).toBe(
            "written",
          );
        },
      ),
    );
    expect(toWorksheetName("[]:*?/\\", "Table")).toBe("Table");
    expect(toWorksheetName("O'Brien/Review", "Table")).toBe("O'Brien Review");
  });
});
