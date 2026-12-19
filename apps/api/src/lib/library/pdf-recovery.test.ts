import { PDF, PdfDict, PdfName, PdfStream } from "@libpdf/core";
import { Result } from "better-result";
import { expect, test } from "bun:test";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  type DocumentOcrPage,
  OCR_MAX_PAGES,
} from "@/api/lib/document-processing-contract";
import { PDF_GLYPH_PAGE_LIMIT } from "@/api/lib/files/pdf-worker-protocol";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import { recognizeBookScans, recoverPdfPages } from "./pdf-recovery";

const printed = "The parties must give written notice.";
const damaged = printed.replace("written", "wr\uFFFDtten");
const sample = (pageNumber: number, text: string) => ({
  pageNumber,
  pointHeight: 800,
  text,
  lineBoxes: [{ x: 50, y: 700, width: 255, height: 12 }],
});
const emptyFile = testScannedFile({
  bytes: new ArrayBuffer(0),
  mimeType: PDF_MIME_TYPE,
});

test("secondary font decoding restores only missing glyphs on the selected physical page", async () => {
  const pdf = PDF.create();
  pdf.addPage({ width: 600, height: 800 });
  pdf
    .addPage({ width: 600, height: 800 })
    .drawText(printed, { x: 50, y: 700, size: 12 });
  const file = testScannedFile({
    bytes: new Uint8Array(await pdf.save()).buffer,
    mimeType: PDF_MIME_TYPE,
  });
  const native = sample(2, damaged.replace("give ", "give\n"));
  const blank = sample(1, "");
  const result = await recoverPdfPages(file, [blank, native]);
  expect(result.pages).toEqual([
    blank,
    { ...native, text: printed.replace("give ", "give\n") },
  ]);
  expect(result.recoveredPages).toEqual([2]);
  expect(result.failures).toEqual([]);
  const repeated = await recoverPdfPages(file, result.pages);
  expect(repeated.pages).toBe(result.pages);
  expect(repeated.recoveredPages).toEqual([]);
});

const ocrPage = (text: string, confidence: number): DocumentOcrPage => ({
  width: 600,
  height: 800,
  lines: [{ text, confidence, box: [50, 700, 305, 712] }],
});

test("OCR shares one deadline and skips leaders, native repairs, clean text and blank pages", async () => {
  const pages = [
    printed,
    "",
    "Chapter 1 \uFFFD  \uFFFD  \uFFFD  87",
    damaged,
    damaged,
    damaged,
    damaged,
  ].map((text, index) => sample(index + 1, text));
  let deadline: AbortSignal | undefined;
  const result = await recoverPdfPages(emptyFile, pages, {
    readNative: async (_file, numbers, signal) => {
      expect(numbers).toEqual([4, 5, 6, 7]);
      deadline = signal;
      return Result.ok(
        numbers.map((pageNumber) => ({
          pageNumber,
          text: pageNumber === 4 ? printed : damaged,
        })),
      );
    },
    readOcr: async (_file, numbers, signal) => {
      expect(numbers).toEqual([5, 6]);
      expect(signal === deadline).toBe(true);
      return Result.ok([
        { pageNumber: 5, content: ocrPage(printed, 0.999) },
        { pageNumber: 6, content: ocrPage(printed, 0.5) },
      ]);
    },
  });
  expect(result.recoveredPages).toEqual([4, 5]);
  expect(result.ocrPages).toEqual([5]);
  expect(result.pages.map(({ text }) => text)).toEqual(
    pages.map((page) =>
      page.pageNumber === 4 || page.pageNumber === 5 ? printed : page.text,
    ),
  );
});

test("a conflicting or unsafe secondary reading never rewrites the original", async () => {
  const answers = [
    `${printed}x`,
    printed.replace("notice", "advice"),
    ...["?", "\u0000", "\uE000", "7", "\uFFFD", "\u202E", " "].map((value) =>
      damaged.replace("\uFFFD", () => value),
    ),
  ];
  const pages = answers.map((_, index) => sample(index + 1, damaged));
  const result = await recoverPdfPages(emptyFile, pages, {
    readNative: async () =>
      Result.ok(
        answers.map((text, index) => ({ pageNumber: index + 1, text })),
      ),
    readOcr: async () => null,
  });
  expect(result.pages).toEqual(pages);
  expect(result.recoveredPages).toEqual([]);
});

test("failed workers and wrong page identities preserve native text with diagnostics", async () => {
  const pages = Array.from({ length: PDF_GLYPH_PAGE_LIMIT + 1 }, (_, index) =>
    sample(index + 1, damaged),
  );
  const result = await recoverPdfPages(emptyFile, pages, {
    readNative: async (_file, numbers) => {
      expect(numbers).toHaveLength(PDF_GLYPH_PAGE_LIMIT);
      return Result.ok(
        numbers.map((pageNumber) => ({
          pageNumber: pageNumber + 1,
          text: printed,
        })),
      );
    },
    readOcr: async () => Result.err("unavailable"),
  });
  expect(result.failures).toEqual(["native", "ocr"]);
  expect(result.pages).toEqual(pages);
});

test("only native dot evidence can repair index leaders and prose takes priority", async () => {
  const leader =
    "Allocation of procedural expenses \uFFFD \uFFFD \uFFFD \uFFFD 152";
  const pages = Array.from({ length: PDF_GLYPH_PAGE_LIMIT }, (_, i) =>
    sample(i + 1, leader),
  );
  const last = sample(pages.length + 1, damaged);
  const result = await recoverPdfPages(emptyFile, [...pages, last], {
    readNative: async (_file, numbers) => {
      expect(numbers).toHaveLength(PDF_GLYPH_PAGE_LIMIT);
      expect(numbers.at(-1)).toBe(last.pageNumber);
      return Result.ok(
        numbers.map((pageNumber) => ({
          pageNumber,
          text:
            pageNumber === last.pageNumber
              ? damaged
              : leader.replaceAll("\uFFFD", () =>
                  pageNumber === 1 ? "." : "a",
                ),
        })),
      );
    },
    readOcr: async (_file, numbers) => {
      expect(numbers).toEqual([last.pageNumber]);
      return null;
    },
  });
  expect(result.recoveredPages).toEqual([1]);
  expect(result.pages.at(0)?.text).toBe(leader.replaceAll("\uFFFD", "."));
});

test("reordered OCR responses are never paired by array position", async () => {
  const pages = [sample(4, damaged), sample(8, damaged)];
  const result = await recoverPdfPages(emptyFile, pages, {
    readNative: async () => Result.err("unavailable"),
    readOcr: async () =>
      Result.ok(
        [8, 4].map((pageNumber) => ({
          pageNumber,
          content: ocrPage(printed, 1),
        })),
      ),
  });
  expect(result.failures).toEqual(["native", "ocr"]);
  expect(result.pages).toEqual(pages);
});

test("uses a simple font's encoding when its Unicode map masks the leader glyph", async () => {
  const pdf = PDF.create();
  const page = pdf.addPage({ width: 600, height: 800 });
  const stream = (source: string) =>
    pdf.context.registry.register(
      new PdfStream(new PdfDict(), new TextEncoder().encode(source)),
    );
  const map = stream(`begincmap
1 begincodespacerange
<00> <FF>
endcodespacerange
1 beginbfchar
<2E> <FFFD>
endbfchar
endcmap`);
  const font = PdfDict.of({
    Type: PdfName.of("Font"),
    Subtype: PdfName.of("Type1"),
    BaseFont: PdfName.of("Helvetica"),
    Encoding: PdfName.of("WinAnsiEncoding"),
    ToUnicode: map,
  });
  page.dict.set("Resources", PdfDict.of({ Font: PdfDict.of({ F1: font }) }));
  const row = "Administrative procedure .... 110";
  page.dict.set("Contents", stream(`BT /F1 12 Tf 50 700 Td (${row}) Tj ET`));
  const file = testScannedFile({
    bytes: new Uint8Array(await pdf.save()).buffer,
    mimeType: PDF_MIME_TYPE,
  });
  const original = sample(1, row.replaceAll(".", "\uFFFD"));
  const result = await recoverPdfPages(file, [original]);
  expect(result.pages).toEqual([{ ...original, text: row }]);
});

test("confirms all glyphs before applying periods across reordered columns", async () => {
  const title = "Standards for administrative decisions";
  const leaders = "\uFFFD \uFFFD \uFFFD 47";
  const text = `${title}\n${leaders}`;
  const pages = [1, 2, 3].map((number) => sample(number, text));
  const result = await recoverPdfPages(emptyFile, pages, {
    readNative: async () =>
      Result.ok([
        { pageNumber: 1, text: `${leaders}\n${title}`, periods: 3 },
        { pageNumber: 2, text: `${leaders}\n${title}x`, periods: 3 },
        { pageNumber: 3, text, periods: 2 },
      ]),
  });
  expect(result.recoveredPages).toEqual([1]);
  expect(result.pages.map((page) => page.text)).toEqual([
    text.replaceAll("\uFFFD", "."),
    text,
    text,
  ]);
});

test("scan recognition preserves the source page sequence and converts the line boxes", async () => {
  const pages = [
    sample(1, printed),
    sample(2, " "),
    sample(3, ""),
    sample(4, printed),
  ] as const;
  const result = await recognizeBookScans(
    emptyFile,
    pages,
    async (_, numbers) => {
      expect(numbers).toEqual([2, 3]);
      return Result.ok([
        { pageNumber: 2, content: ocrPage("Text from the scan", 0.9) },
        { pageNumber: 3, content: { width: 600, height: 800, lines: [] } },
      ]);
    },
  );
  expect(result.recognized).toEqual([2]);
  expect(result.pages).toEqual([
    pages[0],
    {
      pageNumber: 2,
      text: "Text from the scan",
      pointHeight: 800,
      lineBoxes: [{ x: 50, y: 88, width: 255, height: 12 }],
    },
    pages[2],
    pages[3],
  ]);
  expect(result.pages[0]).toBe(pages[0]);
});

test("OCR selection is bounded by missing pages and rejects mismatched responses atomically", async () => {
  const pages = Array.from({ length: OCR_MAX_PAGES + 1 }, (_, i) =>
    sample(i + 1, ""),
  );
  const neverRead = async () => expect.unreachable("No OCR call expected");
  expect((await recognizeBookScans(emptyFile, pages, neverRead)).status).toBe(
    "limit",
  );
  expect(
    (await recognizeBookScans(emptyFile, [sample(1, printed)], neverRead))
      .status,
  ).toBe("complete");
  pages[0] = sample(1, printed);
  const mismatch = await recognizeBookScans(
    emptyFile,
    pages,
    async (_, numbers) => {
      expect(numbers.length).toBe(OCR_MAX_PAGES);
      return Result.ok(
        numbers.toReversed().map((pageNumber) => ({
          pageNumber,
          content: ocrPage("Reordered", 1),
        })),
      );
    },
  );
  expect(mismatch.status).toBe("failed");
  expect(mismatch.pages).toBe(pages);
  expect((await recognizeBookScans(emptyFile, pages, undefined)).status).toBe(
    "disabled",
  );
  expect(
    (await recognizeBookScans(emptyFile, pages, async () => null)).status,
  ).toBe("unavailable");
  expect(
    (
      await recognizeBookScans(emptyFile, pages, async () =>
        Result.err("timeout"),
      )
    ).status,
  ).toBe("failed");
});
