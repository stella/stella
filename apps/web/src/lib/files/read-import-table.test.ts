import { expect, test } from "bun:test";

import { ZipArchive, ZipError } from "@stll/docx-core/zip";
import { tableToXlsx } from "@stll/spreadsheet/xlsx";

import {
  exceedsImportTableLimits,
  readImportTable,
  readImportTableWithRows,
} from "./read-import-table";
import { readRoomZip, roomZipFailure } from "./read-room-zip";

test("preserves multiline fields, quoted separators, Unicode and leading zeroes", async () => {
  expect(
    (
      await readImportTable(
        new File(['\uFEFF"Matter, name";Ref\r\n"Å\nB";001'], "test.csv"),
      )
    ).unwrap(),
  ).toEqual([
    ["Matter, name", "Ref"],
    ["Å\nB", "001"],
  ]);
  expect(
    (
      await readImportTable(new File(["Name\tRef\nX\t0"], "export.TSV"))
    ).unwrap(),
  ).toEqual([
    ["Name", "Ref"],
    ["X", "0"],
  ]);
});

test("retains source lines across blank records and quoted line breaks, trimming only empty tails", async () => {
  const csv = new File(
    ['Name,Ref,,,\r\n\r\n"A\nB",001,,,,\r\nX,,'],
    "export.csv",
  );
  expect((await readImportTableWithRows(csv)).unwrap()).toEqual({
    headers: ["Name", "Ref"],
    rows: [["A\nB", "001"], ["X"]],
    rowNumbers: [3, 5],
  });
});

test("rejects malformed, empty, over-wide and unsupported inputs", async () => {
  for (const data of ['A\n"unterminated', "A\n", "X\nA,B", "A\nB\0C"]) {
    const result = await readImportTable(new File([data], "t.csv"));
    expect(result.isErr()).toBe(true);
  }
});

test("reads a workbook produced by the shared writer", async () => {
  const result = await tableToXlsx(
    {
      columns: [{ header: "Name" }, { header: "Client" }],
      rows: [
        [
          { type: "text", text: "A & B" },
          { type: "text", text: "東京" },
        ],
      ],
    },
    { worksheetName: "Cases" },
  );
  if (result.isErr()) {
    throw result.error;
  }
  expect(
    (await readImportTable(new File([result.value], "t.xlsx"))).unwrap(),
  ).toEqual([
    ["Name", "Client"],
    ["A & B", "東京"],
  ]);
});

test("follows workbook relationships and sparse shared string cells", async () => {
  const archive = new ZipArchive();
  archive.set(
    "xl/workbook.xml",
    '<workbook xmlns:r="urn:rel"><sheets><sheet r:id="r3"/></sheets></workbook>',
  );
  archive.set(
    "xl/_rels/workbook.xml.rels",
    '<Relationships><Relationship Id="r3" Target="/xl/worksheets/sheet3.xml"/></Relationships>',
  );
  archive.set(
    "xl/sharedStrings.xml",
    "<sst><si><r><t>Mat</t></r><r><t>ter</t></r></si></sst>",
  );
  const read = async () =>
    readImportTable(new File([await archive.generate()], "t.xlsx"));
  const set = (value: string) =>
    archive.set(
      "xl/worksheets/sheet3.xml",
      `<worksheet><sheetData><row><c r="C1" t="s"><v>0</v></c></row><row r="17"><c r="C17">${
        value
      }</c><c r="F17"/><c r="IW17" s="1"/></row></sheetData></worksheet>`,
    );
  set("<v>42</v>");
  expect((await read()).unwrap()).toEqual([
    ["", "", "Matter"],
    ["", "", "42"],
  ]);
  const table = await readImportTableWithRows(
    new File([await archive.generate()], "t.xlsx"),
  );
  expect(table.unwrap().rowNumbers).toEqual([17]);
  archive.set(
    "xl/worksheets/sheet3.xml",
    '<worksheet><sheetData><row><c r="C1" t="s"><v>0</v></c></row><row><c r="C17" t="inlineStr"><is><t>007</t></is></c></row></sheetData></worksheet>',
  );
  const inferred = await readImportTableWithRows(
    new File([await archive.generate()], "t.xlsx"),
  );
  expect(inferred.unwrap()).toEqual({
    headers: ["", "", "Matter"],
    rows: [["", "", "007"]],
    rowNumbers: [17],
  });
  archive.set(
    "xl/worksheets/sheet3.xml",
    '<worksheet><sheetData><row><c r="C1" t="s"><v>0</v></c></row><row r="17"><c r="C18"><v>7</v></c></row></sheetData></worksheet>',
  );
  const conflict = await read();
  expect(conflict.isErr() && !exceedsImportTableLimits(conflict.error)).toBe(
    true,
  );
  set("<f>2+2</f><v>4</v>");
  expect((await read()).isErr()).toBe(true);
});

test("ZIP preserves original paths, types and bytes for repeated basenames", async () => {
  const room = new ZipArchive();
  room.set("A/a.pdf", "one");
  room.set("B/a.pdf", "two");
  room.set("__MACOSX/._a.pdf", "metadata");
  const files = (
    await readRoomZip(new File([await room.generate()], "room.zip"))
  ).unwrap();
  expect(files.map((e) => e.path)).toEqual(["A/a.pdf", "B/a.pdf"]);
  expect(files[0]?.file.type).toBe("application/pdf");
  expect(await files[1]?.file.text()).toBe("two");
});

test("distinguishes document and archive limits from a malformed selection", async () => {
  expect(
    roomZipFailure(
      new ZipError({ reason: "entry-too-large", message: "Too large" }),
    ),
  ).toBe("fileLimit");
  expect(
    roomZipFailure(
      new ZipError({ reason: "total-too-large", message: "Too large" }),
    ),
  ).toBe("archiveLimit");
  expect(
    roomZipFailure(
      new ZipError({ reason: "malformed", message: "Bad format" }),
    ),
  ).toBe("failed");
  const csv = new File([`Name\n${"A\n".repeat(10_001)}`], "large.csv");
  const result = await readImportTable(csv);
  expect(result.isErr() && exceedsImportTableLimits(result.error)).toBe(true);
});

test("leading blank lines preserve rows and delimiter detection", async () => {
  const data = (
    await readImportTableWithRows(
      new File(["\nName;Ref\nLease;007"], "leading.csv"),
    )
  ).unwrap();
  expect(data).toEqual({
    headers: ["Name", "Ref"],
    rows: [["Lease", "007"]],
    rowNumbers: [3],
  });
});
