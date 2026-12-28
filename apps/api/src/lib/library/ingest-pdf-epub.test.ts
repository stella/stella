import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { assertProperty } from "@stll/property-testing";

import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import { ingestEpubChapters } from "./ingest-epub";
import { ingestPdfBook, ingestPdfPages } from "./ingest-pdf";

test("PDF book sections keep source page numbers across an image-only page", async () => {
  const bytes = await Bun.file(
    new URL("../search/__fixtures__/mixed-3pages.pdf", import.meta.url),
  ).arrayBuffer();
  const result = await ingestPdfBook(
    testScannedFile({ bytes, mimeType: PDF_MIME_TYPE }),
  );
  if (result.isErr()) {
    throw result.error;
  }
  expect(result.value.completenessManifest.expectedUnits).toBe(3);
  expect(result.value.completenessManifest.extractedUnits).toBe(2);
  const pages = result.value.sections.flatMap(
    (section) => section.pageProvenance?.map((page) => page.pdfPageIndex) ?? [],
  );
  expect(pages).toEqual([1, 3]);
});

describe("ingestPdfPages", () => {
  test("shards text-native PDF pages by detected headings and preserves page provenance", () => {
    const res = ingestPdfPages([
      {
        pageNumber: 1,
        text: "Kapitola 1 Obecná část\n\nÚvodní výklad k odpovědnosti za škodu.",
        lineBoxes: null,
      },
      {
        pageNumber: 2,
        text: "Další odstavec na straně 2.\n\n§ 1729 Předsmluvní odpovědnost\n\nVýklad k předsmluvní odpovědnosti.",
        lineBoxes: null,
      },
    ]);

    expect(Result.isOk(res)).toBe(true);
    if (Result.isOk(res)) {
      expect(res.value.sections).toHaveLength(2);
      expect(res.value.completenessManifest.sourceFormat).toBe("pdf");
      expect(res.value.completenessManifest.expectedUnits).toBe(2);
      expect(res.value.completenessManifest.extractedUnits).toBe(2);
      expect(res.value.completenessManifest.truncated).toBe(false);

      const first = res.value.sections[0];
      expect(first?.title).toBe("Kapitola 1 Obecná část");
      expect(first?.pageProvenance?.map((p) => p.pdfPageIndex)).toEqual([1, 2]);

      const second = res.value.sections[1];
      expect(second?.title).toBe("§ 1729 Předsmluvní odpovědnost");
      expect(second?.pageProvenance?.map((p) => p.pdfPageIndex)).toEqual([2]);
    }
  });

  test("reads a typeset page as paragraphs and a nested outline without blank lines", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ width: 600, height: 800 });
    page.drawText("Chapter 1 Contracts", { x: 50, y: 740, size: 18 });
    page.drawText("The parties must give written notice of any", {
      x: 50,
      y: 710,
      size: 11,
    });
    page.drawText("change in address.", { x: 50, y: 696, size: 11 });
    page.drawText("Notice takes effect upon delivery.", {
      x: 65,
      y: 666,
      size: 11,
    });
    page.drawText("Section 2 Duration", { x: 50, y: 620, size: 14 });
    page.drawText("The term expires after one year.", {
      x: 50,
      y: 600,
      size: 11,
    });
    const bytes = new Uint8Array(pdf.bytes()).buffer;
    const book = (
      await ingestPdfBook(testScannedFile({ bytes, mimeType: PDF_MIME_TYPE }))
    ).unwrap();
    expect(book.sections.map((section) => section.plainText)).toEqual([
      "Chapter 1 Contracts\n\nThe parties must give written notice of any change in address.\n\nNotice takes effect upon delivery.",
      "Section 2 Duration\n\nThe term expires after one year.",
    ]);
    expect(book.toc.at(0)?.children.at(0)?.title).toBe("Section 2 Duration");
    expect(book.sections.at(1)?.parentSectionIndex).toBe(0);
    for (const section of book.sections) {
      const first = section.blocks.at(0) ?? panic("Expected a section start");
      const last = section.blocks.at(-1) ?? panic("Expected a section end");
      expect(section.pageProvenance).toEqual([
        {
          pdfPageIndex: 1,
          startBlockAnchorId: first.anchorId,
          endBlockAnchorId: last.anchorId,
        },
      ]);
    }
  });

  test("keeps a section in its chapter across shard boundaries and preserves every block", () => {
    const pages = [
      {
        pageNumber: 7,
        lineBoxes: null,
        text: "Chapter 2 Insurance\nArticle 12 Coverage\nPolicyholders are entitled to relief.\n\nClaims are due in June.\n\nClaims may be filed online.",
      },
    ];
    const whole = ingestPdfPages(pages).unwrap();
    const split = ingestPdfPages(pages, { maxBlocksPerShard: 2 }).unwrap();
    expect(split.sections.map((section) => section.title)).toEqual([
      "Chapter 2 Insurance",
      "Article 12 Coverage",
      "Article 12 Coverage (2)",
    ]);
    expect(split.sections.map((section) => section.parentSectionIndex)).toEqual(
      [null, 0, 0],
    );
    expect(split.sections.flatMap((section) => section.blocks)).toEqual(
      whole.sections.flatMap((section) => section.blocks),
    );
  });

  test("keeps running heads and index entries in the text without duplicating sections", () => {
    const pages = [1, 2, 3].map((pageNumber) => ({
      pageNumber,
      text: "Article 4\nArticle 8 . . . . 25\nArticle 9 de-\nfines notice.",
      lineBoxes: [760, 700, 680, 666].map((y) => ({
        x: pageNumber % 2 === 0 ? 50 : 300,
        y,
        width: 140,
        height: 11,
      })),
    }));
    const book = ingestPdfPages(pages).unwrap();
    expect(book.sections.map(({ title }) => title)).toEqual(["Article 4"]);
    const section = book.sections.at(0);
    expect(section?.plainText.match(/Article 4/gu)).toHaveLength(3);
    expect(
      section?.pageProvenance?.map(({ pdfPageIndex }) => pdfPageIndex),
    ).toEqual([1, 2, 3]);
  });

  test("rejects image-only PDFs without extractable text", () => {
    const res = ingestPdfPages([
      { pageNumber: 1, text: "   \n\n  ", lineBoxes: null },
    ]);
    expect(Result.isError(res)).toBe(true);
    if (Result.isError(res)) {
      expect(res.error._tag).toBe("IngestPdfError");
    }
  });
});

describe("ingestEpubChapters", () => {
  test("ingests multi-chapter EPUB content without preview truncation and preserves tables", () => {
    const longParagraph = "Právní výklad ke smluvní odpovědnosti. ".repeat(80);
    const res = ingestEpubChapters(
      [
        {
          path: "OEBPS/ch1.xhtml",
          html: `<html><body><h1>Kapitola 1</h1><p>${longParagraph}</p><table><tr><th>Ustanovení</th><th>Poznámka</th></tr><tr><td>§ 1729</td><td>Culpa in contrahendo</td></tr></table></body></html>`,
        },
        {
          path: "OEBPS/ch2.xhtml",
          html: "<html><body><h1>Kapitola 2</h1><p>Druhá kapitola komentáře.</p></body></html>",
        },
      ],
      { maxBytesPerShard: 2048 },
    );

    expect(Result.isOk(res)).toBe(true);
    if (Result.isOk(res)) {
      expect(res.value.completenessManifest.sourceFormat).toBe("epub");
      expect(res.value.completenessManifest.truncated).toBe(false);
      // Chapter 1 exceeds 2048 bytes so it splits cleanly into 2 shards + Chapter 2 = 3 shards.
      expect(res.value.sections.length).toBeGreaterThanOrEqual(3);
      const hasTable = res.value.sections.some((section) =>
        section.blocks.some((block) => block.type === "table"),
      );
      expect(hasTable).toBe(true);
      const combined = res.value.sections.map((s) => s.plainText).join("\n");
      expect(combined).toContain("Druhá kapitola komentáře.");
    }
  });

  test("rejects empty EPUB archives", () => {
    const res = ingestEpubChapters([
      { path: "OEBPS/empty.xhtml", html: "<html><body></body></html>" },
    ]);
    expect(Result.isError(res)).toBe(true);
    if (Result.isError(res)) {
      expect(res.error._tag).toBe("IngestEpubError");
    }
  });
});

describe("ingestPdfPages paragraph and heading segmentation", () => {
  test("splits whitespace-padded blank lines into paragraphs, joins hyphen wraps, and ignores footnote numbers", () => {
    const res = ingestPdfPages([
      {
        pageNumber: 1,
        text: "1. Introduction\n \nFirst para-\ngraph text with - 500 EUR.\n \n72 Author, op. cit. sub 6\n \nArticle 2 15 business fall outside scope",
        lineBoxes: [],
      },
    ]);
    expect(Result.isOk(res)).toBe(true);
    if (Result.isOk(res)) {
      expect(res.value.sections).toHaveLength(1);
      expect(res.value.sections.at(0)?.title).toBe("1. Introduction");
      const blocks = res.value.sections.at(0)?.blocks ?? [];
      expect(blocks.map((b) => b.type)).toEqual([
        "heading",
        "paragraph",
        "paragraph",
        "paragraph",
      ]);
      expect(blocks.at(1)?.plainText).toBe(
        "First paragraph text with - 500 EUR.",
      );
    }
  });
});

/** After these a space without width marks where a word may break. */
const BREAK_CHARACTERS = new Set(["-", "/"]);

/** Helvetica's space, in thousandths of an em. */
const SPACE_WIDTH = 278;
/** A break mark in a line that was stretched to its full width. */
const STRETCHED_MARK_WIDTH = 40;

/** The text of each line, read from one book with a line on every page. */
const readPrintedLines = async (printed: readonly string[]) => {
  const pdf = new PdfFixture();
  for (const line of printed) {
    pdf
      .addPage({ width: 600, height: 800 })
      .operators(`BT /Helvetica 12 Tf 50 640 Td [${line}] TJ ET`);
  }
  const bytes = new Uint8Array(pdf.bytes()).buffer;
  const book = (
    await ingestPdfBook(testScannedFile({ bytes, mimeType: PDF_MIME_TYPE }))
  ).unwrap();
  return book.sections.flatMap(({ blocks }) =>
    blocks.map(({ plainText }) => plainText),
  );
};

test("library PDF space is dropped only without width after a break character", async () => {
  // `( ) 278` prints a space and steps back over it, as a publisher marks a
  // place a word may break. Half a space is still a gap a reader sees, and
  // after anything but a hyphen or a slash joined words are the worse error.
  const word = fc.constantFrom("Meadow", "clouds", "12", "34", "stop");
  const part = fc.record({
    text: word,
    mark: fc.constantFrom("", "/", "-", ".", ",", ";", ":", "\\247"),
    width: fc.constantFrom(
      0,
      STRETCHED_MARK_WIDTH,
      SPACE_WIDTH / 2,
      SPACE_WIDTH,
    ),
  });
  const line = fc.record({
    parts: fc.array(part, { minLength: 1, maxLength: 5 }),
    last: word,
  });
  await assertProperty(
    "library PDF space is dropped only without width after a break character",
    // A book is read in a process of its own, so a run reads many lines.
    fc.asyncProperty(
      fc.array(line, { minLength: 10, maxLength: 20 }),
      async (lines) => {
        const printed = lines.map(({ parts, last }) => {
          const words = parts.map(
            ({ text, mark, width }) =>
              `(${text}${mark}) ( ) ${String(SPACE_WIDTH - width)}`,
          );
          return `(Open) 0 ( ) 0 ${words.join(" ")} (${last}.)`;
        });
        const read = lines.map(({ parts, last }) => {
          const words = parts.map(
            ({ text, mark, width }) =>
              `${text}${mark === "\\247" ? "§" : mark}${BREAK_CHARACTERS.has(mark) && width <= STRETCHED_MARK_WIDTH ? "" : " "}`,
          );
          return `Open ${words.join("")}${last}.`;
        });
        expect(await readPrintedLines(printed)).toEqual(read);
      },
    ),
    { numRuns: 10 },
  );
});

test("uses printed numerals only for consecutive runs in the same margin", async () => {
  const pdf = new PdfFixture();
  for (const [index, label] of [
    "1",
    "2",
    "3",
    "4",
    "5",
    "17",
    "18",
    "19",
    "20",
  ].entries()) {
    const page = pdf.addPage({ width: 600, height: 800 });
    page.drawText("Book text.", { x: 50, y: 640, size: 12 });
    page.drawText(label, {
      x: index % 2 ? 52 : 510,
      y: index === 2 ? 400 : 36,
      size: 11,
    });
  }
  const bytes = new Uint8Array(pdf.bytes()).buffer;
  const book = (
    await ingestPdfBook(testScannedFile({ bytes, mimeType: PDF_MIME_TYPE }))
  ).unwrap();
  const provenance = book.sections.flatMap(
    (section) => section.pageProvenance ?? [],
  );
  expect(provenance.map((entry) => entry.pdfPageIndex)).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9,
  ]);
  expect(provenance.map((entry) => entry.printedPage)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "17",
    "18",
    "19",
    "20",
  ]);
});

test("reports undecodable text without discarding readable passages or inferring truncation", () => {
  const pages = Array.from({ length: 8 }, (_, index) => ({
    pageNumber: index + 1,
    text: "An unreadable \uFFFD character.",
    lineBoxes: null,
  }));
  const book = ingestPdfPages(pages).unwrap();
  expect(book.completenessManifest.truncated).toBe(false);
  expect(book.completenessManifest.warnings).toHaveLength(1);
  expect(book.completenessManifest.warnings.at(0)).toContain("8 PDF pages");
  expect(book.sections.at(0)?.plainText).toBe(
    pages.map((page) => page.text).join("\n\n"),
  );
});

test("recognizes mirrored running heads and leaves consecutive chapter headings alone", () => {
  const headers = [
    "Chapter 1 101",
    "102 Chapter 1",
    "Chapter 1 103",
    "104 Chapter 1",
    "Chapter 5",
    "Chapter 6",
    "Chapter 7",
  ];
  const book = ingestPdfPages(
    headers.map((header, index) => ({
      pageNumber: index + 1,
      pointHeight: 800,
      text: `${header}\nBody.`,
      lineBoxes: [
        { x: 30, y: 754, width: 510, height: 12 },
        { x: 30, y: 620, width: 50, height: 12 },
      ],
    })),
  ).unwrap();
  expect(
    book.sections.flatMap(
      (section) =>
        section.pageProvenance?.map((page) => page.printedPage) ?? [],
    ),
  ).toEqual(["101", "102", "103", "104", undefined, undefined, undefined]);
  expect(book.sections.map((section) => section.title)).toEqual([
    "Document",
    ...headers.slice(4),
  ]);
  expect(book.sections.at(0)?.plainText).toContain("Chapter 1 101");
});

test("uses geometry for page numbers extracted separately from a running head", () => {
  const book = ingestPdfPages(
    [1, 2, 3].map((pageNumber) => ({
      pageNumber,
      pointHeight: 800,
      text: `Title\nAuthor\n${pageNumber + 60}\nArticle 8 \uFFFD \uFFFD \uFFFD 23`,
      lineBoxes: [740, 740, 740, 660].map((y, index) => ({
        x: 40 + index * 100,
        y,
        width: 70,
        height: 12,
      })),
    })),
  ).unwrap();
  expect(book.sections).toHaveLength(1);
  expect(
    book.sections.at(0)?.pageProvenance?.map((page) => page.printedPage),
  ).toEqual(["61", "62", "63"]);
});

test("a scan-only upload produces readable book sections only when OCR is enabled", async () => {
  const pdf = new PdfFixture();
  pdf.addPage({ width: 600, height: 800 });
  pdf.addPage({ width: 600, height: 800 });
  const file = testScannedFile({
    bytes: new Uint8Array(pdf.bytes()).buffer,
    mimeType: PDF_MIME_TYPE,
  });
  const disabled = await ingestPdfBook(file);
  expect(disabled.isErr()).toBe(true);
  const book = (
    await ingestPdfBook(file, {
      readOcr: async (_, numbers) =>
        Result.ok(
          numbers.map((pageNumber) => ({
            pageNumber,
            content: {
              width: 600,
              height: 800,
              lines: [
                {
                  box: [50, 60, 220, 82] as const,
                  confidence: 0.92,
                  text: `Chapter ${pageNumber} Procedure`,
                },
                {
                  box: [50, 100, 310, 112] as const,
                  confidence: 0.91,
                  text: `Printed paragraph ${pageNumber}.`,
                },
              ],
            },
          })),
        ),
    })
  ).unwrap();
  expect(book.completenessManifest).toMatchObject({
    expectedUnits: 2,
    extractedUnits: 2,
    truncated: false,
  });
  expect(book.completenessManifest.warnings.join(" ")).toContain("Local OCR");
  expect(book.sections.map((section) => section.plainText)).toEqual([
    "Chapter 1 Procedure\n\nPrinted paragraph 1.",
    "Chapter 2 Procedure\n\nPrinted paragraph 2.",
  ]);
});

test("OCR failure on a mixed upload keeps the readable pages and reports the gap", async () => {
  const bytes = await Bun.file(
    new URL("../search/__fixtures__/mixed-3pages.pdf", import.meta.url),
  ).arrayBuffer();
  const book = (
    await ingestPdfBook(testScannedFile({ bytes, mimeType: PDF_MIME_TYPE }), {
      readOcr: async () => Result.err("timeout"),
    })
  ).unwrap();
  expect(book.completenessManifest).toMatchObject({
    expectedUnits: 3,
    extractedUnits: 2,
    truncated: true,
  });
  expect(book.completenessManifest.warnings.join(" ")).toContain(
    "Local OCR could not",
  );
  expect(
    book.sections.flatMap((section) =>
      section.pageProvenance?.map((page) => page.pdfPageIndex),
    ),
  ).toEqual([1, 3]);
});
