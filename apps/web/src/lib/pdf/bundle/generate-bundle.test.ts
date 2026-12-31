import { panic } from "better-result";
import { beforeAll, expect, test } from "bun:test";

import { BUNDLE_FONTS } from "@stll/api-contract/pdf-bundle";
import initReader, { PdfDocument } from "@stll/pdf-engine";
import init from "@stll/pdf-engine/content";
import editorPath from "@stll/pdf-engine/content.wasm" with { type: "file" };
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import type { BatesNumbering } from "./bundle-protocol";
import { buildPdfBundle } from "./generate-bundle";

beforeAll(async () => {
  await initReader({
    module_or_path: await Bun.file(enginePath).arrayBuffer(),
  });
  await init({ module_or_path: await Bun.file(editorPath).arrayBuffer() });
});

const numbering = {
  type: "bates",
  font: "Times-Roman",
  size: 12,
  margin: 20,
  position: "bottom-right",
  start: 7,
  prefix: "EX-",
  digits: 3,
} as const satisfies BatesNumbering;

function fixture(title: string, rotation = 0) {
  const pdf = new PdfFixture();
  const page = pdf.addPage({ size: "letter" });
  page.setRotation(rotation);
  page.drawText(title, { x: 40, y: 600, size: 14 });
  pdf.addAttachment(
    "private.txt",
    new TextEncoder().encode("unrelated attachment"),
  );
  return new Blob([pdf.bytes()]);
}

test("bundle reopens with ordered exhibits, indexed Bates identifiers, links and grouped bookmarks", async () => {
  const files = ["Affidavit", "Order"].map((title, i) => ({
    file: fixture(title, i * 90),
    title,
    label: String(i + 1),
    group: "Evidence",
  }));
  const result = await buildPdfBundle({
    type: "bundle",
    sources: files,
    title: "Proceedings",
    subtitle: "Record",
    indexTitle: "Index",
    index: true,
    cover: true,
    bookmarks: true,
    numbering,
  });
  if (result.status !== "ready") {
    panic(result.code);
  }
  using doc = new PdfDocument(result.bytes);
  expect(doc.pageCount).toBe(4);
  expect(doc.portfolioFiles()).toHaveLength(0);
  for (const [i, title] of [
    "Proceedings",
    "Index",
    "Affidavit",
    "Order",
  ].entries()) {
    expect(doc.text(i)).toContain(title);
    expect(doc.text(i)).toContain(`EX-${String(i + 7).padStart(3, "0")}`);
  }
  expect(doc.text(1)).toContain("Evidence");
  expect(doc.text(1)).toContain("EX-010");
  const raw = new TextDecoder("latin1").decode(result.bytes);
  const kids = /\/Kids\[([^\]]+)\]\s*\/Type\/Pages/u
    .exec(raw)?.[1]
    ?.match(/\d+ 0 R/gu);
  const links = Array.from(
    raw.matchAll(/\/Subtype\/Link[^\n]*?\/Dest\[(\d+ 0 R) \/Fit\]/gu),
    (m) => m[1],
  );
  expect(links).toEqual((kids ?? panic("Missing output page tree")).slice(2));
  expect(raw).toMatch(
    /\/Title\(Evidence\)[^\n]*?\/First \d+ 0 R\/Last \d+ 0 R\/Count 2/u,
  );
  expect(raw).toContain("/Outlines");
  expect(raw.match(/\/Subtype\s*\/Link\b/gu)).toHaveLength(2);
  expect(raw).toContain("/PageLabels");
  expect(raw).not.toContain("/EmbeddedFile");
});

test("single PDF preserves its original, independently reopens without attachments and rejects signed inputs", async () => {
  const source = fixture("Deposition", 270);
  const bytes = new Uint8Array(await source.arrayBuffer());
  const result = await buildPdfBundle({ type: "bates", source, numbering });
  if (result.status !== "ready") {
    panic(result.code);
  }
  using doc = new PdfDocument(result.bytes);
  expect(doc.pageCount).toBe(1);
  expect(doc.portfolioFiles()).toHaveLength(0);
  const lines = doc.viewLines(0);
  try {
    const label =
      lines.find((line) => line.text === "EX-007") ??
      panic("Missing visible rotated page stamp");
    expect(label.angle).toBeCloseTo(0);
    expect(label.x + label.width / 2).toBeCloseTo(
      doc.width(0) - numbering.margin,
      0,
    );
    expect(label.y).toBeGreaterThan(
      doc.height(0) - numbering.margin - 2 * numbering.size,
    );
  } finally {
    for (const line of lines) {
      line.free();
    }
  }
  expect(doc.text(0)).toContain("EX-007");
  expect(doc.text(0)).toContain("Deposition");
  expect(new TextDecoder("latin1").decode(result.bytes)).not.toContain(
    "/EmbeddedFile",
  );
  expect(new Uint8Array(await source.arrayBuffer())).toEqual(bytes);
  const signed = new Blob([source, "\n/Type /Sig /ByteRange [0 1 2 3]"]);
  expect(
    await buildPdfBundle({ type: "bates", source: signed, numbering }),
  ).toEqual({ status: "failed", code: "protected" });
});

test("index spans multiple sheets and page numbering continues through the last exhibit", async () => {
  const file = fixture("Body");
  const sources = Array.from({ length: 18 }, (_, i) => ({
    file,
    title: `Document ${i + 1}`,
    label: "",
    group: "",
  }));
  const result = await buildPdfBundle({
    type: "bundle",
    sources,
    title: "Record",
    subtitle: "",
    indexTitle: "Index",
    index: true,
    cover: false,
    bookmarks: false,
    numbering: {
      type: "pages",
      start: 20,
      font: "Courier",
      size: 12,
      margin: 20,
      position: "top-left",
    },
  });
  if (result.status !== "ready") {
    panic(result.code);
  }
  using doc = new PdfDocument(result.bytes);
  expect(doc.pageCount).toBe(20);
  expect(doc.text(0)).toContain("Document 1");
  expect(doc.text(1)).toContain("Document 18");
  expect(doc.text(19)).toContain("39");
  expect(new TextDecoder("latin1").decode(result.bytes)).not.toContain(
    "/Outlines",
  );
});

test("cancelled and empty requests are refused before starting a worker", async () => {
  const { generatePdfBundle } = await import("./bundle-client");
  const request = { type: "bates", source: new Blob(), numbering } as const;
  expect(await generatePdfBundle(request, AbortSignal.abort())).toEqual({
    status: "failed",
    code: "cancelled",
  });
  expect(await generatePdfBundle(request)).toEqual({
    status: "failed",
    code: "invalid",
  });
});

test.each(BUNDLE_FONTS.filter((font) => font !== "Helvetica"))(
  "literal Czech Bates prefix uses the selected %s family",
  async (font) => {
    const result = await buildPdfBundle({
      type: "bates",
      source: fixture("File"),
      numbering: { ...numbering, font, prefix: "Ř-{page}-" },
    });
    if (result.status !== "ready") {
      panic(result.code);
    }
    using doc = new PdfDocument(result.bytes);
    expect(doc.text(0)).toContain("Ř-{page}-007");
    expect(new TextDecoder("latin1").decode(result.bytes)).toContain(
      font === "Courier" ? "LiberationMono" : "LiberationSerif",
    );
  },
);

test("long exhibit identifiers stay complete in the clickable index", async () => {
  const identifier = `${"W".repeat(150)}DOCUMENT`;
  const result = await buildPdfBundle({
    type: "bundle",
    sources: [
      { file: fixture("Content"), title: identifier, label: "", group: "" },
    ],
    title: "Record",
    subtitle: "",
    indexTitle: "Index",
    index: true,
    cover: false,
    bookmarks: false,
    numbering,
  });
  if (result.status !== "ready") {
    panic(result.code);
  }
  using doc = new PdfDocument(result.bytes);
  expect(doc.text(0).replaceAll(/\s/gu, "")).toContain(identifier);
});
