import { describe, expect, test } from "bun:test";
import path from "node:path";

import {
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";

import type { DocumentStructureReading } from "@/api/lib/document-understanding/layers";
import { extractsMarkdownText } from "@/api/lib/document-understanding/structure-protocol";
import { readDocumentStructureResult } from "@/api/lib/search/extract-content";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

const SEARCH_FIXTURES = path.resolve(import.meta.dir, "../search/__fixtures__");
const OWN_FIXTURES = path.resolve(import.meta.dir, "__fixtures__");

const fixture = async (directory: string, name: string) =>
  await Bun.file(path.join(directory, name)).arrayBuffer();

/** The structural reading the extraction worker gives these bytes. */
const read = async (
  bytes: ArrayBuffer,
  mimeType: string,
): Promise<DocumentStructureReading | null> => {
  const result = await readDocumentStructureResult({ bytes, mimeType });
  return result.unwrap();
};

const paragraph = (text: string, outlineLevel?: number) =>
  `<w:p>${
    outlineLevel === undefined
      ? ""
      : `<w:pPr><w:outlineLvl w:val="${outlineLevel}"/></w:pPr>`
  }<w:r><w:t>${text}</w:t></w:r></w:p>`;

describe("the extraction worker's structure reading", () => {
  test("reads a text PDF page by page", async () => {
    const reading = await read(
      await fixture(SEARCH_FIXTURES, "xobject-text.pdf"),
      PDF_MIME_TYPE,
    );
    expect(reading?.units).toEqual([
      { kind: "page", number: 1, readability: "text" },
    ]);
  });

  test("reads a PDF stored under an Office type page by page", async () => {
    const reading = await read(
      await fixture(SEARCH_FIXTURES, "xobject-text.pdf"),
      XLSX_MIME_TYPE,
    );
    expect(reading?.units).toEqual([
      { kind: "page", number: 1, readability: "text" },
    ]);
  });

  test("only converted text carries Markdown headings", () => {
    expect(extractsMarkdownText(XLSX_MIME_TYPE)).toBe(true);
    expect(extractsMarkdownText(PDF_MIME_TYPE)).toBe(false);
  });

  test("marks a scanned page as unreadable until OCR reads it", async () => {
    const scanned = await read(
      await fixture(SEARCH_FIXTURES, "image-only.pdf"),
      PDF_MIME_TYPE,
    );
    expect(scanned?.units.map((unit) => unit.readability)).toEqual([
      "unreadable",
    ]);
    const mixed = await read(
      await fixture(SEARCH_FIXTURES, "mixed-3pages.pdf"),
      PDF_MIME_TYPE,
    );
    expect(mixed?.units).toHaveLength(3);
    expect(new Set(mixed?.units.map((unit) => unit.readability))).toEqual(
      new Set(["text", "unreadable"]),
    );
  });

  test("reports a password-protected PDF as encrypted", async () => {
    const reading = await read(
      await fixture(OWN_FIXTURES, "password-protected.pdf"),
      PDF_MIME_TYPE,
    );
    expect(reading?.units).toEqual([
      { kind: "file", readability: "encrypted" },
    ]);
  });

  test("reads a DOCX's headings with their folio block ids", async () => {
    const docx = await minimalDocx(
      [
        paragraph("Lease of business premises", 0),
        paragraph("The landlord lets the premises to the tenant."),
        paragraph("Rent", 1),
        paragraph("The tenant pays rent monthly in advance."),
      ].join(""),
    );
    const bytes = new ArrayBuffer(docx.byteLength);
    new Uint8Array(bytes).set(docx);
    const reading = await read(bytes, DOCX_MIME_TYPE);
    expect(reading?.blockIds).toHaveLength(4);
    expect(
      reading?.headings.map(({ level, text, parent }) => ({
        level,
        text,
        parent,
      })),
    ).toEqual([
      { level: 1, text: "Lease of business premises", parent: null },
      { level: 2, text: "Rent", parent: 0 },
    ]);
    expect(
      reading?.headings.every(
        (heading) =>
          heading.blockId !== null &&
          reading.blockIds.includes(heading.blockId),
      ),
    ).toBe(true);
  });

  test("reads a workbook's sheets with header row and row count", async () => {
    const reading = await read(
      await fixture(SEARCH_FIXTURES, "schedule.xlsx"),
      XLSX_MIME_TYPE,
    );
    expect(reading?.units).toEqual([
      {
        kind: "sheet",
        number: 1,
        name: "Schedule 1",
        headerRow: 1,
        rowCount: 2,
        readability: "text",
      },
      {
        kind: "sheet",
        number: 2,
        name: "Notes",
        headerRow: null,
        rowCount: 1,
        readability: "text",
      },
    ]);
  });

  test("has no reading for a format without one", async () => {
    expect(
      await read(new TextEncoder().encode("plain").buffer, "text/plain"),
    ).toBeNull();
  });
});
