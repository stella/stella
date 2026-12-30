import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { PDF_MIME_TYPE, XLSX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { DocumentStructureReading } from "@/api/lib/document-understanding/layers";
import {
  composeDocumentStructure,
  DOCUMENT_STRUCTURE_LIMITS,
  DOCUMENT_STRUCTURE_VERSION,
  documentStructureSchema,
  documentUnderstandingLayerState,
  docxReading,
  fileReading,
  linkHeadings,
  markdownHeadings,
  ocrDocumentStructure,
  pdfReading,
  sheetReading,
} from "@/api/lib/document-understanding/layers";

/** A PDF reading whose pages have the given text layers. */
const pagesReading = (hasText: readonly boolean[]) =>
  pdfReading({
    pageCount: hasText.length,
    pageHasText: (index) => hasText.at(index) === true,
  });

describe("layer state", () => {
  test("is missing without content, stale below the builder, ready at it", () => {
    expect(
      documentUnderstandingLayerState("structure", {
        hasContent: false,
        version: DOCUMENT_STRUCTURE_VERSION,
      }),
    ).toBe("missing");
    expect(
      documentUnderstandingLayerState("structure", {
        hasContent: true,
        version: null,
      }),
    ).toBe("missing");
    expect(
      documentUnderstandingLayerState("structure", {
        hasContent: true,
        version: DOCUMENT_STRUCTURE_VERSION - 1,
      }),
    ).toBe("stale");
    expect(
      documentUnderstandingLayerState("structure", {
        hasContent: true,
        version: DOCUMENT_STRUCTURE_VERSION,
      }),
    ).toBe("ready");
  });

  test("treats content of a layer without a builder as stale", () => {
    expect(
      documentUnderstandingLayerState("facts", {
        hasContent: true,
        version: 1,
      }),
    ).toBe("stale");
  });
});

describe("headings", () => {
  test("link each heading to the nearest earlier heading of a lower level", () => {
    const { headings } = linkHeadings([
      { level: 1, text: "Agreement", blockId: null },
      { level: 2, text: "Definitions", blockId: null },
      { level: 3, text: "Interpretation", blockId: null },
      { level: 2, text: "Payment", blockId: null },
      { level: 1, text: "Schedule", blockId: null },
      { level: 3, text: "Annex A", blockId: null },
    ]);
    expect(headings.map(({ text, parent }) => [text, parent])).toEqual([
      ["Agreement", null],
      ["Definitions", 0],
      ["Interpretation", 1],
      ["Payment", 0],
      ["Schedule", null],
      ["Annex A", 4],
    ]);
  });

  test("read ATX headings outside fenced code only", () => {
    const markdown = [
      "# Lease",
      "Text",
      "```",
      "# not a heading",
      "```",
      "## Rent ##",
      "### Clause C#",
      "#no space is text",
      "####### seven hashes is text",
    ].join("\n");
    expect(markdownHeadings(markdown)).toEqual([
      { level: 1, text: "Lease", blockId: null },
      { level: 2, text: "Rent", blockId: null },
      { level: 3, text: "Clause C#", blockId: null },
    ]);
  });

  test("close a fence only on a matching marker at least as long", () => {
    const markdown = [
      "````md",
      "```",
      "# inside the four-backtick block",
      "~~~~",
      "````",
      "# After",
      "~~~ info",
      "``` not a close",
      "# still inside",
      "~~~",
      "## Last",
    ].join("\n");
    expect(markdownHeadings(markdown)).toEqual([
      { level: 1, text: "After", blockId: null },
      { level: 2, text: "Last", blockId: null },
    ]);
  });

  test("keep the first headings and count the rest", () => {
    const many = Array.from(
      { length: DOCUMENT_STRUCTURE_LIMITS.headings + 3 },
      (_, index) => ({ level: 2, text: `Clause ${index}`, blockId: null }),
    );
    const linked = linkHeadings(many);
    expect(linked.headings).toHaveLength(DOCUMENT_STRUCTURE_LIMITS.headings);
    expect(linked.headingsOmitted).toBe(3);
  });
});

describe("readings", () => {
  test("a PDF page without a text layer is unreadable", () => {
    expect(pagesReading([true, false, true]).units).toEqual([
      { kind: "page", number: 1, readability: "text" },
      { kind: "page", number: 2, readability: "unreadable" },
      { kind: "page", number: 3, readability: "text" },
    ]);
  });

  test("a PDF asks only the pages the record keeps", () => {
    const asked: number[] = [];
    const pageCount = DOCUMENT_STRUCTURE_LIMITS.units + 7;
    const reading = pdfReading({
      pageCount,
      pageHasText: (index) => {
        asked.push(index);
        return true;
      },
    });
    expect(asked).toHaveLength(DOCUMENT_STRUCTURE_LIMITS.units);
    expect(reading.units).toHaveLength(DOCUMENT_STRUCTURE_LIMITS.units);
    expect(reading.unitsOmitted).toBe(7);
  });

  test("a DOCX heading keeps its folio block id", () => {
    const reading = docxReading([
      { id: "b1", kind: "heading", text: "Terms", headingLevel: 1 },
      { id: "b2", kind: "paragraph", text: "The tenant pays rent." },
      { id: "b3", kind: "heading", text: "Rent", headingLevel: 2 },
    ]);
    expect(reading.blockIds).toEqual(["b1", "b2", "b3"]);
    expect(reading.headings).toEqual([
      { level: 1, text: "Terms", parent: null, blockId: "b1" },
      { level: 2, text: "Rent", parent: 0, blockId: "b3" },
    ]);
  });

  test("a sheet counts the rows below its header across its tables", () => {
    const heading = (text: string) => ({
      kind: "heading",
      content: [{ text }],
    });
    const table = (rows: number, headerRows: number) => ({
      kind: "table",
      table: { grid: Array.from({ length: rows }), headerRows },
    });
    const reading = sheetReading([
      heading("Invoices"),
      table(4, 1),
      table(2, 0),
      heading("Empty"),
      heading("Notes"),
      table(1, 0),
    ]);
    expect(reading.units).toEqual([
      {
        kind: "sheet",
        number: 1,
        name: "Invoices",
        headerRow: 1,
        rowCount: 5,
        readability: "text",
      },
      {
        kind: "sheet",
        number: 2,
        name: "Empty",
        headerRow: null,
        rowCount: 0,
        readability: "text",
      },
      {
        kind: "sheet",
        number: 3,
        name: "Notes",
        headerRow: null,
        rowCount: 1,
        readability: "text",
      },
    ]);
  });

  test("a sheet's first table names its header row, even when empty", () => {
    const reading = sheetReading([
      { kind: "heading", content: [{ text: "Ledger" }] },
      { kind: "table", table: { grid: [], headerRows: 0 } },
      {
        kind: "table",
        table: { grid: Array.from({ length: 3 }), headerRows: 1 },
      },
    ]);
    expect(reading.units).toEqual([
      {
        kind: "sheet",
        number: 1,
        name: "Ledger",
        headerRow: null,
        rowCount: 2,
        readability: "text",
      },
    ]);
  });
});

describe("composed structure", () => {
  test("takes Markdown headings when the reading found none", () => {
    const compose = (reading: DocumentStructureReading) =>
      composeDocumentStructure({
        format: XLSX_MIME_TYPE,
        maxChars: 1000,
        reading,
        text: "# Judgment\n\n## Reasons\n\nThe appeal is dismissed.",
        textIsMarkdown: true,
      });
    const structure = compose(fileReading("text"));
    expect(structure.headings.map(({ text }) => text)).toEqual([
      "Judgment",
      "Reasons",
    ]);
    expect(v.is(documentStructureSchema, structure)).toBe(true);
    // A PDF stored under an Office type.
    expect(compose(pagesReading([true])).headings).toEqual([]);
  });

  test("describes a file without a reading by its text", () => {
    const compose = (text: string | null) =>
      composeDocumentStructure({
        format: "text/plain",
        maxChars: 10,
        reading: null,
        text,
        textIsMarkdown: false,
      }).units;
    expect(compose("short")).toEqual([{ kind: "file", readability: "text" }]);
    expect(compose("0123456789")).toEqual([
      { kind: "file", readability: "truncated" },
    ]);
    expect(compose("   ")).toEqual([
      { kind: "file", readability: "unreadable" },
    ]);
    expect(compose(null)).toEqual([
      { kind: "file", readability: "unreadable" },
    ]);
  });

  test("takes a parsed whole-file reading's readability from its text", () => {
    const compose = (text: string | null) =>
      composeDocumentStructure({
        format:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        maxChars: 10,
        reading: docxReading([]),
        text,
        textIsMarkdown: false,
      }).units;
    expect(compose(null)).toEqual([
      { kind: "file", readability: "unreadable" },
    ]);
    expect(compose("0123456789")).toEqual([
      { kind: "file", readability: "truncated" },
    ]);
    expect(compose("short")).toEqual([{ kind: "file", readability: "text" }]);
  });

  test("keeps a reading that says why the file was not read", () => {
    const structure = composeDocumentStructure({
      format: XLSX_MIME_TYPE,
      maxChars: 1000,
      reading: fileReading("encrypted"),
      text: null,
      textIsMarkdown: true,
    });
    expect(structure.units).toEqual([
      { kind: "file", readability: "encrypted" },
    ]);
    expect(structure.textCharCount).toBe(0);
  });
});

describe("OCR structure", () => {
  test("marks the pages whose text the projection cut", () => {
    // Pages joined by a 2-character separator end at 4, 6 (an empty page),
    // 12 and 18: a 12-character projection holds the first three whole.
    const structure = ocrDocumentStructure({
      format: PDF_MIME_TYPE,
      maxChars: 12,
      pageReadabilities: ["ocr", "unreadable", "text", "ocr"],
      pageSeparatorChars: 2,
      pageTextLengths: [4, 0, 4, 4],
      textCharCount: 12,
      textTruncated: true,
    });
    expect(structure.units.map((unit) => unit.readability)).toEqual([
      "ocr",
      "unreadable",
      "text",
      "truncated",
    ]);
  });
});
