import { expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";

import { readMigrationPackage } from "./migration-package";

const matter = { id: "m1", name: "Lease", reference: "001", client: "North" };
const task = {
  id: "review",
  kind: "task",
  matterId: "m1",
  name: "Review",
} as const;
const document = {
  id: "draft",
  kind: "document",
  matterId: "m1",
  fileName: "Draft.pdf",
} as const;
const invoice = {
  kind: "invoice",
  id: "draft",
  matterId: "m1",
  invoiceDate: "2026-03-01",
  currency: "EUR",
} as const;
const line = {
  description: "Review",
  amountMinor: 1250,
  vatTreatment: "not_vat_payer",
  vatRateBps: 0,
} as const;

const packageFile = async ({
  matters = [matter],
  records,
  documents = {},
}: {
  matters?: unknown;
  records?: unknown;
  documents?: Record<string, string>;
} = {}) => {
  const zip = new ZipArchive();
  zip.set("matters.json", JSON.stringify(matters));
  if (records !== undefined) {
    zip.set("records.json", JSON.stringify(records));
  }
  for (const [name, content] of Object.entries(documents)) {
    zip.set(`documents/${name}`, content);
  }
  return new File([await zip.generate()], "export.zip");
};

test("a matters-only package needs no linked manifest or documents", async () => {
  expect((await readMigrationPackage(await packageFile())).unwrap()).toEqual({
    matters: [matter],
    records: [],
    files: [],
  });
});

test("resolves exact basenames in manifest order and retains the document bytes", async () => {
  const records = [
    document,
    task,
    { ...invoice, line },
    { ...document, id: "second", fileName: "Žádost.docx" },
  ] as const;
  const file = await packageFile({
    records,
    documents: { "Žádost.docx": "second", "Draft.pdf": "first" },
  });
  const result = (await readMigrationPackage(file)).unwrap();
  expect(result.records).toEqual([
    document,
    task,
    { ...invoice, line, timeEntryIds: [] },
    records[3],
  ]);
  expect(result.files.map((item) => item.name)).toEqual([
    "Draft.pdf",
    "Žádost.docx",
  ]);
  expect(result.files[0]?.type).toBe("application/pdf");
  expect(await result.files[1]?.text()).toBe("second");
});

test("accepts an explicit documents directory from an export tool", async () => {
  const zip = new ZipArchive();
  zip.set("matters.json", JSON.stringify([matter]));
  zip.set("records.json", JSON.stringify([document]));
  zip.set(`documents/${document.fileName}`, "Draft");
  // The writer only emits files. Give a zero-byte entry the directory
  // terminator in its local and central names, leaving all offsets intact.
  zip.set("documents_", "");
  const bytes = new Uint8Array(await zip.generate());
  const placeholder = new TextEncoder().encode("documents_");
  const directory = new TextEncoder().encode("documents/");
  let replaced = 0;
  for (const [offset, byte] of bytes.entries()) {
    if (
      byte === placeholder[0] &&
      placeholder.every((part, i) => bytes[offset + i] === part)
    ) {
      bytes.set(directory, offset);
      replaced++;
    }
  }
  expect(replaced).toBe(2);
  const result = (
    await readMigrationPackage(new File([bytes], "export.zip"))
  ).unwrap();
  expect(result.files.map((file) => file.name)).toEqual([document.fileName]);
});

test("normalizes document names on both sides and rejects duplicate canonical basenames", async () => {
  const name = "Café.pdf";
  const decomposed = "Cafe\u0301.pdf";
  for (const [fileName, key] of [
    [name, decomposed],
    [decomposed, name],
  ] as const) {
    const file = await packageFile({
      records: [{ ...document, fileName }],
      documents: { [key]: "file" },
    });
    const data = (await readMigrationPackage(file)).unwrap();
    expect(data.files[0]?.name).toBe(name);
    expect(data.records[0]).toMatchObject({ fileName: name });
  }
  const both = await packageFile({
    records: [
      { ...document, fileName: name },
      { ...document, id: "another", fileName: decomposed },
    ],
    documents: { [name]: "one", [decomposed]: "two" },
  });
  expect((await readMigrationPackage(both)).isErr()).toBe(true);
});

test("refuses ambiguous matters and incomplete links before returning any work", async () => {
  for (const source of [
    { matters: [] },
    { matters: [{ ...matter, extra: "unsupported" }] },
    { matters: [matter, { ...matter, reference: "002" }] },
    { matters: [matter, { ...matter, id: "m2" }] },
    { records: [task, task] },
    { records: [task, { ...task, id: "new", matterId: "m2" }] },
    { records: [document] },
    { records: [document], documents: { "draft.pdf": "wrong case" } },
    { records: [document], documents: { "Draft.pdf": "" } },
    {
      records: [document],
      documents: { "Draft.pdf": "first", "Other.pdf": "second" },
    },
    {
      records: [{ ...document, fileName: "HR/Draft.pdf" }],
      documents: { "HR/Draft.pdf": "nested" },
    },
    {
      records: [document, { ...document, id: "other" }],
      documents: { "Draft.pdf": "one" },
    },
  ]) {
    const file = await packageFile(source);
    expect((await readMigrationPackage(file)).isErr()).toBe(true);
  }
});

test("a new matter only accepts a manual invoice line, without existing time entries", async () => {
  const timeId = "18b99c6b-1e4a-45a0-a2a5-65a58b89550f";
  for (const extra of [
    {},
    { timeEntryIds: [timeId] },
    { line, timeEntryIds: [timeId] },
    { timeEntryIds: [timeId, timeId] },
    { line, expectedTotalAmount: 1250 },
    { line, invoiceDate: "2026-02-30" },
  ]) {
    const file = await packageFile({
      records: [task, { ...invoice, ...extra }],
    });
    expect((await readMigrationPackage(file)).isErr()).toBe(true);
  }
});

test("refuses a package missing the root matters manifest", async () => {
  const zip = new ZipArchive();
  zip.set("records.json", JSON.stringify([task]));
  const file = new File([await zip.generate()], "export.zip");
  const result = await readMigrationPackage(file);
  expect(result.isErr() && result.error.message).toBe(
    "Missing matters manifest",
  );
});

test("reports archive and JSON decoding failures through the result contract", async () => {
  const archive = await readMigrationPackage(
    new File(["Unreadable"], "export.zip"),
  );
  expect(archive.isErr() && archive.error.message).toBe(
    "Unreadable migration archive",
  );

  const zip = new ZipArchive();
  zip.set("matters.json", "[");
  const file = new File([await zip.generate()], "export.zip");
  const result = await readMigrationPackage(file);
  expect(result.isErr() && result.error.message).toBe("Invalid migration JSON");
});
