import { expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";

import { readXlsxRows, type XlsxReadError } from "./read-xlsx.ts";

const workbook = async (rows: string) => {
  const zip = new ZipArchive();
  zip.set(
    "xl/workbook.xml",
    '<workbook xmlns:r="urn:rel"><sheets><sheet r:id="r1"/></sheets></workbook>',
  );
  zip.set(
    "xl/_rels/workbook.xml.rels",
    '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  zip.set(
    "xl/worksheets/sheet1.xml",
    `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
  );
  return new Blob([await zip.generate()]).arrayBuffer();
};

const limits = { maxRows: 2, maxColumns: 4 };

test("keeps raw text and numeric cells distinct at the original sparse positions", async () => {
  const data = await workbook(
    '<row><c t="inlineStr"><is><t>007</t></is></c><c r="C17"><v>7</v></c></row><row><c t="b"><v>1</v></c></row>',
  );
  const result = await readXlsxRows(data, limits);
  expect(result.unwrap()).toEqual([
    {
      rowNumber: 17,
      cells: [
        { type: "inlineStr", value: "007" },
        null,
        { type: "n", value: "7" },
      ],
    },
    { rowNumber: 18, cells: [{ type: "b", value: "1" }] },
  ]);
});

test("accepts runs, implicit cells and a distant blank without shifting columns", async () => {
  const data = await workbook(
    '<row><c r="B5" t="inlineStr"><is><r><t>Lease</t></r><r><t> 17</t></r><rPh><t>note</t></rPh></is></c><c><v>4</v></c><c r="XFD5"/></row>',
  );
  const result = await readXlsxRows(data, limits);
  expect(result.unwrap()).toEqual([
    {
      rowNumber: 5,
      cells: [
        null,
        { type: "inlineStr", value: "Lease 17" },
        { type: "n", value: "4" },
      ],
    },
  ]);
});

test("preserves styled blanks without looking up a shared string", async () => {
  const data = await workbook(
    '<row><c r="A1"><v>1</v></c><c r="B1" t="s" s="1"/><c r="C1"><v>3</v></c><c r="IW1" t="s" s="1"/></row>',
  );
  const result = await readXlsxRows(data, limits);
  expect(result.unwrap()).toEqual([
    {
      rowNumber: 1,
      cells: [
        { type: "n", value: "1" },
        { type: "s", value: "" },
        { type: "n", value: "3" },
      ],
    },
  ]);
});

test.each([
  ['<row><c t="s"><v/></c></row>', "invalid"],
  ['<row><c t="s"><v>0</v></c></row>', "invalid"],
  ['<row><c r="XFD1"/><c/></row>', "invalid"],
  [
    '<row><c t="inlineStr"><is><t>A</t><r><t>B</t></r></is></c></row>',
    "invalid",
  ],
  ['<row><c t="inlineStr"><is><t>A</t><t>B</t></is></c></row>', "invalid"],
  [
    '<row><c t="inlineStr"><is><r><t>A</t><t>B</t></r></is></c></row>',
    "invalid",
  ],
  ['<row><c t="inlineStr"><is><r/></is></c></row>', "invalid"],
  ['<row r="6"><c r="B7"><v>1</v></c></row>', "invalid"],
  ['<row><c r="A7"/><c r="B8"><v>1</v></c></row>', "invalid"],
  ['<row><c r="A7"/><c r="A7"><v>1</v></c></row>', "invalid"],
  ['<row><c r="A7"/></row><row r="6"><c><v>1</v></c></row>', "invalid"],
  ['<row><c t="unknown"><v>7</v></c></row>', "invalid"],
  ["<row><c><v>1</v><v>2</v></c></row>", "invalid"],
  ['<row><c t="inlineStr"><v>1</v><is><t>01</t></is></c></row>', "invalid"],
  ['<row><c t="e"><v>#N/A</v></c></row>', "error-cell"],
  ['<row><c><f t="shared"/><v>1</v></c></row>', "formula"],
  ['<row><c r="E1"><v>1</v></c></row>', "limit"],
  ["<row><c><v>1</v></c></row>".repeat(3), "limit"],
] satisfies [string, XlsxReadError["reason"]][])(
  "refuses ambiguous or unsupported worksheet input %s",
  async (row, reason) => {
    const result = await readXlsxRows(await workbook(row), limits);
    expect(result.isErr() && result.error.reason).toBe(reason);
  },
);
