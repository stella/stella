import { describe, expect, test } from "bun:test";

import {
  markedPdf,
  PDF_MARKINGS,
  PdfFixture,
} from "@stll/pdf-engine/test-fixture";

import { ocrRenderEdge, parseDarklineInfo } from "./darkline";
import { readIsolatedPdfTextPages } from "./pdf-text-lines";

describe("isolated PDF text", () => {
  test("preserves empty pages and Unicode text", async () => {
    const pdf = new PdfFixture();
    pdf
      .addPage({ width: 200, height: 300 })
      .drawText("§ 3", { x: 10, y: 100, size: 12 });
    pdf.addPage({ width: 200, height: 300 });
    pdf
      .addPage({ width: 200, height: 300 })
      .drawText("Filed", { x: 10, y: 100, size: 12 });
    const pages = await readIsolatedPdfTextPages(pdf.bytes(), 30_000);
    expect(pages.unwrap().map((page) => page.trim())).toEqual([
      "§ 3",
      "",
      "Filed",
    ]);
  });
  test.each(PDF_MARKINGS)(
    "reads drawn text with a %s marking",
    async (marking) => {
      const pdf = markedPdf({
        drawn: "Drawn text",
        property: "Property",
        marking,
      });
      const pages = await readIsolatedPdfTextPages(pdf, 30_000);
      expect(pages.unwrap().map((page) => page.trim())).toEqual(["Drawn text"]);
    },
  );
});

describe("PDF render dimensions", () => {
  const page = { page: 1, width: 612, height: 792, has_text: false };
  const info = (pages: unknown[]) =>
    parseDarklineInfo(
      new TextEncoder().encode(
        JSON.stringify({
          schema: "reader.info/1",
          page_count: 1,
          encrypted: false,
          pages,
        }),
      ),
    );
  test("preserves empty pages, rejects partial reports and invalid dimensions", () => {
    expect(info([page]).unwrap().pages).toEqual([page]);
    expect(info([]).isErr()).toBe(true);
    expect(info([{ ...page, page: 2 }]).isErr()).toBe(true);
    expect(info([{ ...page, width: 0 }]).isErr()).toBe(true);
  });
  test("renders at 300 dpi and caps the displayed long edge", () => {
    expect(ocrRenderEdge(page)).toBe(3300);
    expect(ocrRenderEdge({ width: 2000, height: 100 })).toBe(3599);
    expect(ocrRenderEdge({ width: 100, height: 2000 })).toBe(3599);
  });
});
