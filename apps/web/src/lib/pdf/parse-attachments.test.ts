import { beforeAll, expect, test } from "bun:test";

import init, { PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { portfolioFiles } from "@/lib/pdf/parse-attachments";

beforeAll(async () => {
  await init({ module_or_path: await Bun.file(enginePath).arrayBuffer() });
});

test("copies PDF children in name-tree order with original labels and bytes", () => {
  const parent = new PdfFixture();
  parent.addPage();
  const child = new PdfFixture();
  child.addPage();
  const first = child.bytes();
  child.addPage();
  const second = child.bytes();
  parent.addAttachment("z-žádost.PdF", second);
  parent.addAttachment("notes.txt", new TextEncoder().encode("notes"));
  parent.addAttachment("a-first.pdf", first);
  using document = new PdfDocument(parent.bytes());
  const files = portfolioFiles(document);
  expect(files.map(({ filename }) => filename)).toEqual([
    "a-first.pdf",
    "z-žádost.PdF",
  ]);
  expect(files[0]?.content).toEqual(first);
  expect(files[1]?.content).toEqual(second);
});

test("keeps the original pages when the document is not a portfolio", () => {
  const root = new PdfFixture();
  root.addPage();
  using plain = new PdfDocument(root.bytes());
  expect(portfolioFiles(plain)).toEqual([]);
  root.addPage();
  root.addAttachment("hidden.pdf", root.bytes());
  using multi = new PdfDocument(root.bytes());
  expect(portfolioFiles(multi)).toEqual([]);
});
