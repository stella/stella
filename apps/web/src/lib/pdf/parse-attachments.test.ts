import { PDF } from "@libpdf/core";
import { beforeAll, expect, test } from "bun:test";

import init, { PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };

import { portfolioFiles } from "@/lib/pdf/parse-attachments";

beforeAll(async () => {
  await init({ module_or_path: await Bun.file(enginePath).arrayBuffer() });
});

test("copies PDF children in name-tree order with original labels and bytes", async () => {
  const parent = PDF.create();
  parent.addPage();
  const child = PDF.create();
  child.addPage();
  const first = await child.save();
  child.addPage();
  const second = await child.save();
  parent.addAttachment("z-žádost.PdF", second);
  parent.addAttachment("notes.txt", new TextEncoder().encode("notes"));
  parent.addAttachment("a-first.pdf", first);
  using document = new PdfDocument(await parent.save());
  const files = portfolioFiles(document);
  expect(files.map(({ filename }) => filename)).toEqual([
    "a-first.pdf",
    "z-žádost.PdF",
  ]);
  expect(files[0]?.content).toEqual(first);
  expect(files[1]?.content).toEqual(second);
});

test("keeps the original pages when the document is not a portfolio", async () => {
  const root = PDF.create();
  root.addPage();
  using plain = new PdfDocument(await root.save());
  expect(portfolioFiles(plain)).toEqual([]);
  root.addPage();
  root.addAttachment("hidden.pdf", await root.save());
  using multi = new PdfDocument(await root.save());
  expect(portfolioFiles(multi)).toEqual([]);
});
