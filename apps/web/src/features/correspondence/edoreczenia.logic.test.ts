import { expect, test } from "bun:test";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { ZipArchive } from "@stll/docx-core/zip";

import { buildDroppedFolderUploadPlan } from "@/lib/workspaces/mutations/create-file-tree-upload.logic";

import { readDeliveryArchive } from "./edoreczenia.logic";

const message = "PPSA-E-11111111-2222-4333-8444-555555555555";
const archive = async (entries: Record<string, string>) => {
  const zip = new ZipArchive();
  for (const [name, text] of Object.entries(entries)) {
    zip.set(name, text);
  }
  return new File(
    [(await zip.generate({ compression: "store" })).buffer],
    "wiadomość.zip",
    { type: "application/zip" },
  );
};

test("a message archive keeps the original and every member together with unchanged bytes", async () => {
  const originals = {
    [`${message}.pdf`]: "%PDF-1.7\nWiadomość",
    "dowody/A1.xml": "<Evidence/>",
    "Załącznik.do.umowy.txt": "Wersja załącznika z 3 marca",
  };
  const source = await archive(originals);
  const result = await readDeliveryArchive(source);
  expect(result.status).toBe("ready");
  if (result.status !== "ready") {
    return;
  }
  const plan = buildDroppedFolderUploadPlan(result.tree);
  const folder = `e-Doręczenia · ${message}`;
  expect(plan.directories).toMatchObject([{ name: folder, parentKey: null }]);
  expect(plan.files).toHaveLength(4);
  expect([...new Set(plan.files.map(({ parentKey }) => parentKey))]).toEqual(
    plan.directories.map(({ key }) => key),
  );
  expect(plan.files.at(0)?.file).toBe(source);
  expect(
    plan.files.find(({ file }) => file.name.endsWith(".pdf"))?.file.type,
  ).toBe("application/pdf");
  expect(
    plan.files.find(({ file }) => file.name.endsWith(".xml"))?.file.type,
  ).toBe("application/xml");
  const contents = await Promise.all(
    plan.files.slice(1).map(async ({ file }) => [file.name, await file.text()]),
  );
  expect(Object.fromEntries(contents)).toEqual({
    [`${message}.pdf`]: originals[`${message}.pdf`],
    "A1.xml": originals["dowody/A1.xml"],
    "Załącznik.do.umowy.txt": originals["Załącznik.do.umowy.txt"],
  });
});

test("incomplete or ambiguous exports produce no upload, and a new export can still be selected", async () => {
  const original = { [`${message}.pdf`]: "pdf" };
  for (const input of [
    new File(["invalid"], "bad.zip"),
    await archive({ "invoice.pdf": "invoice" }),
    await archive({
      ...original,
      [`${"a".repeat(DEFAULT_VARCHAR_MAX_LENGTH)}.pdf`]: "long name",
    }),
    await archive({
      ...original,
      [`${message.replace("1111", "9876")}.pdf`]: "other",
    }),
    await archive({
      ...original,
      "a/item.pdf": "first",
      "b/ITEM.pdf": "second",
    }),
    await archive({
      ...original,
      ...Object.fromEntries(
        Array.from({ length: 128 }, (_, i) => [String(i), "text"]),
      ),
    }),
  ]) {
    expect(await readDeliveryArchive(input)).toEqual({ status: "invalid" });
  }
  expect((await readDeliveryArchive(await archive(original))).status).toBe(
    "ready",
  );
});
