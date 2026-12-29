import { expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";
import { tableToXlsx } from "@stll/spreadsheet/xlsx";

import { previewMatters } from "./matter-import.logic";
import { readMatterSource } from "./matter-source";
import { readMigrationPackage } from "./migration-package";

test("a report uses the description as title and keeps the display reference and the source key separate", async () => {
  const csv = new File(
    [
      'Client,Matter,Description,Matter ID,Status\n\nNorth,001,"Lease,\nphase 1",0007,Open',
    ],
    "export.csv",
  );
  const source = (await readMatterSource(csv)).unwrap();
  expect(source.mapping).toEqual({ name: 2, reference: 1, client: 0 });
  expect(source.rowNumbers).toEqual([3]);
  expect(source.sourceIds).toEqual(["0007"]);
  expect(source.rows[0]?.[4]).toBe("Open");
  expect(
    previewMatters({
      ...source,
      contacts: [{ id: "n", displayName: "North" }],
      existing: [],
    })[0],
  ).toMatchObject({
    sourceId: "0007",
    clientId: "n",
    reference: "001",
    status: "ready",
  });
});

test("export keys survive reordering and a missing file reference leaves the target blank", async () => {
  const source = (
    await readMatterSource(
      new File(
        [
          "  Client Name\tMatter_ID\tMatter Name\nNorth\t005\tLease\nWest\t003\tSale",
        ],
        "export.tsv",
      ),
    )
  ).unwrap();
  expect(source.mapping).toEqual({ client: 0, name: 2, reference: -1 });
  expect(source.sourceIds).toEqual(["005", "003"]);
  const workbook = (
    await tableToXlsx(
      {
        columns: [
          "Matter ID",
          "File Reference",
          "Client Name",
          "Matter Name",
        ].map((header) => ({ header })),
        rows: [
          ["003", "A-12", "West", "Sale"],
          ["005", "A-15", "North", "Lease"],
        ].map((cells) =>
          cells.map((text) => ({ type: "text" as const, text })),
        ),
      },
      { worksheetName: "List" },
    )
  ).unwrap();
  const reordered = (
    await readMatterSource(new File([workbook], "export.xlsx"))
  ).unwrap();
  expect(reordered.mapping).toEqual({ name: 3, reference: 1, client: 2 });
  expect(reordered.sourceIds).toEqual(["003", "005"]);
  const report = (
    await readMatterSource(
      new File(["Description,Matter,Client\nLease,001,North"], "report.csv"),
    )
  ).unwrap();
  expect(report.sourceIds).toEqual(["001"]);
});

const tables = async (rows: Record<string, string>) => {
  const zip = new ZipArchive();
  for (const [path, content] of Object.entries(rows)) {
    zip.set(path, content);
  }
  return new File([await zip.generate()], "export.zip");
};

test("a report with blank or repeated display references uses physical row numbers throughout", async () => {
  for (const data of [
    "North,001,Lease\n\nWest, 001 ,Sale",
    "North,004,Lease\n\nWest,,Sale",
  ]) {
    const file = new File(["Client,Matter,Description\n", data], "report.csv");
    const result = (await readMatterSource(file)).unwrap();
    expect(result.sourceIds).toEqual(["2", "4"]);
    expect(result.mapping).toEqual({ name: 2, reference: 1, client: 0 });
    expect(result.rows[0]?.[1]).toMatch(/^00/u);
    const archive = await tables({ "matters.csv": await file.text() });
    expect((await readMigrationPackage(archive)).isErr()).toBe(true);
  }
});

test("repeated extra headings do not interfere with either export suggestion", async () => {
  for (const headings of [
    "Matter ID,Description,Client,Matter",
    "Matter ID,Matter Name,Client Name,File Reference",
  ]) {
    const file = new File(
      [headings, ",Notes,NOTES,,Other\n007,Lease,North,001,A,B,C,D"],
      "report.csv",
    );
    const source = (await readMatterSource(file)).unwrap();
    expect(source.sourceIds).toEqual(["007"]);
    expect(source.mapping).toEqual({ name: 1, client: 2, reference: 3 });
  }
});

test("an ambiguous layout or empty export identifier cannot fall back to a positional key", async () => {
  for (const table of [
    "Matter ID,Matter Name,Client Name,Matter_ID\n1,Lease,North,2",
    "Matter ID,Matter Name,Client Name,File Reference,Matter Number\n1,Lease,North,A,B",
    "Matter ID,Matter Name,Client Name\n,Lease,North",
    "Client,Matter,Description,Matter ID\nNorth,001,Lease,1\nWest,002,Sale,1",
    "Client,Matter,Description,ID\nNorth,001,Lease,",
    "Client,Matter,Description,Client\nNorth,001,Lease,West",
    "Client,Matter,Description,Matter ID,Matter Name,Client Name\nA,B,C,D,E,F",
  ]) {
    expect(
      (await readMatterSource(new File([table], "export.csv"))).isErr(),
    ).toBe(true);
  }
  const ordinary = (
    await readMatterSource(
      new File(["Name,Description\nTitle,Notes"], "generic.csv"),
    )
  ).unwrap();
  expect(ordinary.sourceIds).toEqual(["2"]);
  expect(ordinary.mapping.name).toBe(0);
});

const sample = {
  "matters.csv":
    "Matter Name,Matter ID,Client Name,File Reference\nLease,007,North,X1",
  "contacts.csv":
    "matterId,id,type,displayName,email\n007,p1,person,Pat,pat@example.org",
  "tasks.csv": "matterId,id,name,status,dueDate\n007,t1,Review,open,2026-03-05",
  "time.csv":
    'matterId,id,dateWorked,timezoneId,durationMinutes,narrative,billable\n007,h1,2026-03-01,UTC,15,"Call, follow-up",false',
  "invoices.csv":
    "matterId,id,invoiceDate,currency,description,amountMinor,vatRateBps,vatTreatment\n007,b1,2026-03-01,EUR,Review,1250,0,not_vat_payer",
  "documents.csv": "matterId,id,fileName\n007,d1,Lease.pdf",
  "documents/Lease.pdf": "Premises",
};

test("a table package carries all six record types through the package and preview readers", async () => {
  const file = await tables(sample);
  const pkg = (await readMigrationPackage(file)).unwrap();
  expect(pkg.matters).toEqual([
    { id: "007", name: "Lease", reference: "X1", client: "North" },
  ]);
  expect(pkg.records).toMatchObject([
    { kind: "contact", matterId: "007", displayName: "Pat" },
    { kind: "document", matterId: "007", fileName: "Lease.pdf" },
    { kind: "task", matterId: "007", status: "open" },
    {
      kind: "time",
      matterId: "007",
      durationMinutes: 15,
      billable: false,
      narrative: "Call, follow-up",
    },
    {
      kind: "invoice",
      matterId: "007",
      line: { amountMinor: 1250, vatRateBps: 0 },
    },
  ]);
  expect(await pkg.files[0]?.text()).toBe("Premises");
  const preview = (await readMatterSource(file)).unwrap();
  expect(preview.sourceIds).toEqual(["007"]);
  expect(preview.linked?.records).toEqual(pkg.records);
});

test("table packages require exact table identities, scalar formats and complete document links", async () => {
  const matters = { "matters.csv": "id,name,client\n007,Lease,North" };
  expect(
    (await readMigrationPackage(await tables(matters))).unwrap().records,
  ).toEqual([]);
  const alternatives: Record<string, string>[] = [
    { "matters.json": "[]" },
    { "records.json": "[]" },
    { "tasks.csv": "id,matterId,name\nt,other,Review" },
    { "tasks.csv": "id,matterId,name,name\nt,007,T1,T2" },
    { "tasks.csv": "id,matterId,name,unknown\nt,007,T1,T2" },
    { "time.csv": sample["time.csv"].replace("false", "no") },
    { "time.csv": sample["time.csv"].replace("15,", "15.5,") },
    { "invoices.csv": sample["invoices.csv"].replace("1250", "12.50") },
    { "documents.csv": sample["documents.csv"] },
    { "documents/extra.pdf": "Unlinked" },
  ];
  for (const extra of alternatives) {
    const file = await tables({ ...matters, ...extra });
    expect((await readMigrationPackage(file)).isErr()).toBe(true);
  }
});
