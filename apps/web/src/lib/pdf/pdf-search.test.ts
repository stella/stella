import { PDF } from "@libpdf/core";
import { Result } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";

import { mergePdfTextBoxes } from "@stll/api-contract/pdf-mark-placement";
import { DARKLINE_OFFSET_VERSION } from "@stll/api-contract/pdf-page-lines";
import init from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };

import {
  extractPDFPageSearchTexts,
  findPDFSearchResults,
  toPDFSearchViewportBox,
} from "@/lib/pdf/pdf-search";
import { MAX_SEARCH_PREVIEW_MATCHES } from "@/lib/search-match-navigation";

beforeAll(async () => {
  await init({ module_or_path: await Bun.file(enginePath).arrayBuffer() });
});

const createSearchablePDF = async () => {
  const pdf = PDF.create();
  const firstPage = pdf.addPage({ size: "letter" });
  firstPage.drawText("Introduction", { x: 50, y: 700, size: 18 });
  const secondPage = pdf.addPage({ size: "letter" });
  secondPage.drawText("Due Diligence Report", { x: 72, y: 640, size: 18 });
  secondPage.drawText("Another diligence review", {
    x: 72,
    y: 600,
    size: 18,
  });
  return await pdf.save();
};

describe("canonical PDF search", () => {
  test("finds case-insensitive text and returns PDF user-space geometry", async () => {
    const result = await findPDFSearchResults({
      bytes: await createSearchablePDF(),
      pageSource: "portfolio",
      searchText: "DILIGENCE",
      signal: new AbortController().signal,
    });

    expect(result?.matches).toHaveLength(2);
    expect(result?.matches.map((match) => match.pageIndex)).toEqual([1, 1]);
    expect(result?.matches.at(0)?.boxes.length).toBeGreaterThan(0);
    expect(result?.matches.at(0)?.boxes.at(0)?.width).toBeGreaterThan(0);
    expect(result?.matches.at(0)?.boxes.at(0)?.height).toBeGreaterThan(0);
  });

  test("returns the same user-space match on a rotated page", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage({ width: 600, height: 800 });
    page.drawText("Rotated", { x: 70, y: 680, size: 20 });
    page.setRotation(90);
    const result = await findPDFSearchResults({
      bytes: await pdf.save(),
      pageSource: "document",
      searchText: "Rotated",
      signal: new AbortController().signal,
    });
    const box = result?.matches[0]?.boxes[0];
    expect(box?.x).toBeCloseTo(70, 0);
    expect(box?.y).toBeLessThan(680);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeGreaterThan(680);
  });

  test("normalizes OCR and embedded-text diacritic differences", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("odštepení", { x: 50, y: 700, size: 18 });

    const result = await findPDFSearchResults({
      bytes: await pdf.save(),
      pageSource: "portfolio",
      searchText: "odštěpení",
      signal: new AbortController().signal,
    });

    expect(result?.matches).toHaveLength(1);
    expect(result?.matches.at(0)?.boxes.length).toBeGreaterThan(0);
  });

  test("preserves geometry offsets across length-changing case folds", async () => {
    const pdf = PDF.create();
    const font = pdf.embedFont(
      await Bun.file(
        new URL(
          "../../../../landing/public/fonts/CabinetGrotesk-Regular.otf",
          import.meta.url,
        ),
      ).bytes(),
    );
    const page = pdf.addPage({ size: "letter" });
    page.drawText("İXYZ", { font, x: 50, y: 700, size: 18 });

    const result = await findPDFSearchResults({
      bytes: await pdf.save(),
      pageSource: "portfolio",
      searchText: "Y",
      signal: new AbortController().signal,
    });

    expect(result?.matches).toHaveLength(1);
    expect(result?.matches.at(0)?.textOffset).toBe(2);
  });

  test("finds every query term when the exact phrase is absent", async () => {
    const result = await findPDFSearchResults({
      bytes: await createSearchablePDF(),
      pageSource: "portfolio",
      searchText: "introduction diligence",
      signal: new AbortController().signal,
    });

    expect(result?.matches.map((match) => match.pageIndex)).toEqual([0, 1, 1]);
  });

  test("combines fallback terms in document order before applying the cap", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage({ size: "letter" });
    page.drawText(`rare ${"common ".repeat(MAX_SEARCH_PREVIEW_MATCHES + 1)}`, {
      x: 20,
      y: 700,
      size: 8,
    });

    const result = await findPDFSearchResults({
      bytes: await pdf.save(),
      pageSource: "portfolio",
      searchText: "common rare",
      signal: new AbortController().signal,
    });

    expect(result?.matches).toHaveLength(MAX_SEARCH_PREVIEW_MATCHES);
    expect(result?.truncated).toBe(true);
    expect(result?.matches.at(0)?.boxes.at(0)?.x).toBeLessThan(
      result?.matches.at(1)?.boxes.at(0)?.x ?? 0,
    );
  });

  test("preserves extracted text order instead of imposing an x-axis order", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("needle", { x: 400, y: 700, size: 12 });
    page.drawText("needle", { x: 100, y: 700, size: 12 });

    const result = await findPDFSearchResults({
      bytes: await pdf.save(),
      pageSource: "portfolio",
      searchText: "needle",
      signal: new AbortController().signal,
    });

    expect(result?.matches.map((match) => match.boxes.at(0)?.x)).toEqual([
      400, 100,
    ]);
    const offsets = result?.matches.map((match) => match.textOffset) ?? [];
    expect(offsets).toHaveLength(2);
    expect(offsets.at(0) ?? Number.POSITIVE_INFINITY).toBeLessThan(
      offsets.at(1) ?? Number.NEGATIVE_INFINITY,
    );
  });

  test("finds every independently marked term even when one forms a phrase", async () => {
    const result = await findPDFSearchResults({
      bytes: await createSearchablePDF(),
      pageSource: "portfolio",
      searchText: {
        type: "separate-terms",
        terms: ["Due Diligence", "Introduction"],
      },
      signal: new AbortController().signal,
    });

    expect(result?.matches.map((match) => match.pageIndex)).toEqual([0, 1]);
  });

  test("prefers the longest independently marked term when ranges overlap", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("bar foobar", { x: 50, y: 700, size: 18 });

    const result = await findPDFSearchResults({
      bytes: await pdf.save(),
      pageSource: "portfolio",
      searchText: {
        type: "separate-terms",
        terms: ["bar", "foobar"],
      },
      signal: new AbortController().signal,
    });

    expect(
      result?.matches.map(({ textEndOffset, textOffset }) => ({
        textEndOffset,
        textOffset,
      })),
    ).toEqual([
      { textEndOffset: 3, textOffset: 0 },
      { textEndOffset: 10, textOffset: 4 },
    ]);
  });

  test("searches PDF portfolio pages in viewer render order", async () => {
    const createAttachment = async (
      pages: readonly { text: string; y: number }[],
    ) => {
      const pdf = PDF.create();
      for (const { text, y } of pages) {
        const page = pdf.addPage({ size: "letter" });
        page.drawText(text, { x: 50, y, size: 18 });
      }
      return await pdf.save();
    };

    const portfolio = PDF.create();
    const containerPage = portfolio.addPage({ size: "letter" });
    containerPage.drawText("needle in container", {
      x: 50,
      y: 700,
      size: 18,
    });
    portfolio.addAttachment(
      "z-second.pdf",
      await createAttachment([{ text: "needle second", y: 500 }]),
    );
    portfolio.addAttachment(
      "a-first.pdf",
      await createAttachment([
        { text: "needle first page", y: 700 },
        { text: "needle next page", y: 600 },
      ]),
    );
    portfolio.addAttachment("ignored.txt", new TextEncoder().encode("needle"));

    const bytes = await portfolio.save();
    const result = await findPDFSearchResults({
      bytes,
      pageSource: "portfolio",
      searchText: "needle",
      signal: new AbortController().signal,
    });
    // AVT's offsets refer to the container, even when its attachments have
    // the same words at different coordinates and page numbers.
    const documentResult = await findPDFSearchResults({
      bytes,
      pageSource: "document",
      searchText: "needle",
      signal: new AbortController().signal,
    });
    expect(documentResult?.matches).toHaveLength(1);
    expect(documentResult?.matches.at(0)?.pageIndex).toBe(0);
    const containerMatch = await findPDFSearchResults({
      bytes,
      pageSource: "document",
      searchText: "container",
      signal: new AbortController().signal,
    });
    expect(containerMatch?.matches).toHaveLength(1);
    const hiddenAttachment = await findPDFSearchResults({
      bytes,
      pageSource: "document",
      searchText: "second",
      signal: new AbortController().signal,
    });
    expect(hiddenAttachment).toBeNull();
    const shownAttachment = await findPDFSearchResults({
      bytes,
      pageSource: "portfolio",
      searchText: "second",
      signal: new AbortController().signal,
    });
    expect(shownAttachment?.matches).toHaveLength(1);

    expect(result?.matches).toHaveLength(3);
    expect(result?.matches.map((match) => match.pageIndex)).toEqual([0, 1, 2]);
    expect(result?.matches.at(0)?.boxes.at(0)?.y).toBeGreaterThan(
      result?.matches.at(1)?.boxes.at(0)?.y ?? Number.POSITIVE_INFINITY,
    );
    expect(result?.matches.at(1)?.boxes.at(0)?.y).toBeGreaterThan(
      result?.matches.at(2)?.boxes.at(0)?.y ?? Number.POSITIVE_INFINITY,
    );
  });

  test("searches root pages when attachments do not form a portfolio", async () => {
    const attachment = PDF.create();
    const attachmentPage = attachment.addPage({ size: "letter" });
    attachmentPage.drawText("needle in attachment", {
      x: 50,
      y: 700,
      size: 18,
    });

    const pdf = PDF.create();
    const firstPage = pdf.addPage({ size: "letter" });
    firstPage.drawText("needle in root", { x: 50, y: 700, size: 18 });
    pdf.addPage({ size: "letter" });
    pdf.addAttachment("attachment.pdf", await attachment.save());

    const result = await findPDFSearchResults({
      bytes: await pdf.save(),
      pageSource: "portfolio",
      searchText: "needle",
      signal: new AbortController().signal,
    });

    expect(result?.matches.map((match) => match.pageIndex)).toEqual([0]);
  });

  test("bounds one page at the global cap plus one", async () => {
    const createPDFWithHits = async (count: number) => {
      const pdf = PDF.create();
      const page = pdf.addPage({ size: "letter" });
      page.drawText("hit ".repeat(count), { x: 20, y: 700, size: 8 });
      return await pdf.save();
    };

    const atCap = await findPDFSearchResults({
      bytes: await createPDFWithHits(MAX_SEARCH_PREVIEW_MATCHES),
      pageSource: "portfolio",
      searchText: "hit",
      signal: new AbortController().signal,
    });
    const overCap = await findPDFSearchResults({
      bytes: await createPDFWithHits(MAX_SEARCH_PREVIEW_MATCHES + 1),
      pageSource: "portfolio",
      searchText: "hit",
      signal: new AbortController().signal,
    });

    expect(atCap?.matches).toHaveLength(MAX_SEARCH_PREVIEW_MATCHES);
    expect(atCap?.truncated).toBe(false);
    expect(overCap?.matches).toHaveLength(MAX_SEARCH_PREVIEW_MATCHES);
    expect(overCap?.truncated).toBe(true);
  });

  test("bounds normalized-only matches at the global cap plus one", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("odstepeni ".repeat(MAX_SEARCH_PREVIEW_MATCHES + 1), {
      x: 20,
      y: 700,
      size: 8,
    });

    const result = await findPDFSearchResults({
      bytes: await pdf.save(),
      pageSource: "portfolio",
      searchText: "odštěpení",
      signal: new AbortController().signal,
    });

    expect(result?.matches).toHaveLength(MAX_SEARCH_PREVIEW_MATCHES);
    expect(result?.truncated).toBe(true);
  });

  test("stops before opening the document when the search is cancelled", async () => {
    const abortController = new AbortController();
    abortController.abort();

    const result = await Result.tryPromise({
      try: async () =>
        await findPDFSearchResults({
          bytes: new Uint8Array(),
          pageSource: "portfolio",
          searchText: "term",
          signal: abortController.signal,
        }),
      catch: (cause) => cause,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({ name: "AbortError" });
    }
  });
});

describe("PDF search highlight geometry", () => {
  test("merges adjacent character boxes but preserves separate lines", () => {
    expect(
      mergePdfTextBoxes([
        { x: 10, y: 20, width: 4, height: 8 },
        { x: 14, y: 20, width: 5, height: 8 },
        { x: 10, y: 8, width: 6, height: 8 },
      ]),
    ).toEqual([
      { x: 10, y: 20, width: 9, height: 8 },
      { x: 10, y: 8, width: 6, height: 8 },
    ]);
  });

  test("merges nearby RTL boxes without bridging distant visual segments", () => {
    expect(
      mergePdfTextBoxes([
        { x: 100, y: 20, width: 5, height: 8 },
        { x: 95, y: 20, width: 5, height: 8 },
        { x: 20, y: 20, width: 5, height: 8 },
      ]),
    ).toEqual([
      { x: 95, y: 20, width: 10, height: 8 },
      { x: 20, y: 20, width: 5, height: 8 },
    ]);
  });

  test("maps bottom-left PDF coordinates through the active viewport", () => {
    expect(
      toPDFSearchViewportBox(
        { x: 10, y: 20, width: 30, height: 5 },
        {
          convertToViewportPoint: (x, y) => [x * 2, 1000 - y * 2],
        },
      ),
    ).toEqual({ left: 20, top: 950, width: 60, height: 10 });
  });
});

test("Darkline mark offsets use the untrimmed text and glyphs on the selected page", async () => {
  const pdf = PDF.create();
  pdf.addPage();
  const page = pdf.addPage({ size: "letter" });
  page.drawText("seller delivers", { x: 35, y: 720, size: 14 });
  page.drawText("seller signs", { x: 48, y: 610, size: 14 });
  const pages = await extractPDFPageSearchTexts({
    bytes: await pdf.save(),
    pageNumbers: [2, 99, 2],
    signal: new AbortController().signal,
    pdfOffsetVersion: DARKLINE_OFFSET_VERSION,
  });
  expect(pages).toHaveLength(1);
  const result = pages[0];
  expect(result?.text).toBe("seller delivers\nseller signs");
  expect(result?.boxesByOffset).toHaveLength(
    "seller delivers\nseller signs".length,
  );
  expect(result?.boxesByOffset[15]).toBeNull();
  expect(result?.boxesByOffset[16]?.x).toBeCloseTo(48, 0);
  expect(result?.lineOrder).toBeNull();
});
