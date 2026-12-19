import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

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
