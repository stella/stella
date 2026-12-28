import { panic } from "better-result";
import * as v from "valibot";

import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import syntheticSource from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/sk-nss-index-synthetic.json";
import { readSkCourtIndexRow } from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import { buildSkNssIndexDecision as uncheckedBuildSkNssIndexDecision } from "@/api/handlers/case-law/ingestion/adapters/sk-nss-index";
import { buildSkNssSentences as uncheckedBuildSkNssSentences } from "@/api/handlers/case-law/ingestion/adapters/sk-nss-sentences";
import type {
  SkCourtIndexReadEntry,
  SkCourtIndexRow,
} from "@/api/lib/legal-search/sk-collection-enrichment";

const buildSkNssIndexDecision = guardParser(uncheckedBuildSkNssIndexDecision);
export const buildSkNssSentences = guardParser(uncheckedBuildSkNssSentences);

const pdfLineSchema = v.object({
  /** What the line prints in bold: all of it, or what it opens with. */
  bold: v.optional(v.string()),
  text: v.optional(v.string()),
  /** The docket a page's header prints beside its number. */
  right: v.optional(v.string()),
  /** How far right of the margin the line starts, in points. */
  indent: v.optional(v.number()),
});

type SkNssIndexPdfLine = v.InferOutput<typeof pdfLineSchema>;
type PdfPages = readonly (readonly SkNssIndexPdfLine[])[];

const synthetic = v.parse(
  v.object({
    row: v.record(v.string(), v.unknown()),
    pdfPages: v.array(v.array(pdfLineSchema)),
  }),
  syntheticSource,
);

/** Invented rows in the index's shape. */
export const skNssIndexEntry = (
  index = 1,
  overrides: SkCourtIndexRow = {},
): SkCourtIndexReadEntry => {
  const fileNumber = String(9_600_000_000 + index);
  const row = {
    ...synthetic.row,
    ecli: `ECLI:SK:NSSSR:2024:${fileNumber}.1`,
    spis: `7Ssk/${index}/2024`,
    ics: fileNumber,
    spis1stupna: `1S/${index}/2023`,
    ...overrides,
  };
  return {
    status: "read",
    record:
      readSkCourtIndexRow(row) ?? panic("The synthetic row must be readable"),
    row,
  };
};

/** The document's pages, laid out as the court prints them. */
export const skNssIndexPdfPages: PdfPages = synthetic.pdfPages;

const LEFT = 72;
const RIGHT_COLUMN = 455;
const SIZE = 10;
/** Wider than any bold glyph the pages open a line with, on average. */
const BOLD_GLYPH_WIDTH = 6;

export const skNssIndexPdf = (
  pages: PdfPages = skNssIndexPdfPages,
): Uint8Array => {
  const pdf = new PdfFixture();
  for (const lines of pages) {
    const page = pdf.addPage({ size: "letter" });
    for (const [index, { bold, text, right, indent = 0 }] of lines.entries()) {
      const x = LEFT + indent;
      const y = 720 - index * 15;
      if (bold !== undefined) {
        page.drawText(bold, { x, y, size: SIZE, font: "Helvetica-Bold" });
      }
      if (text !== undefined) {
        const opening = (bold?.length ?? 0) * BOLD_GLYPH_WIDTH;
        page.drawText(text, { x: x + opening, y, size: SIZE });
      }
      if (right !== undefined) {
        page.drawText(right, { x: RIGHT_COLUMN, y, size: SIZE });
      }
    }
  }
  return pdf.bytes();
};

export const builtSkNssIndexDecision = async (
  entry = skNssIndexEntry(),
  pdfBytes = skNssIndexPdf(),
) =>
  (await buildSkNssIndexDecision(entry, pdfBytes)).unwrap(
    "The synthetic PDF must build a decision",
  );
