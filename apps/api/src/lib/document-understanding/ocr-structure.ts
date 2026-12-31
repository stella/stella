/** The structure layer an OCR run records for the scanned PDF it read. */

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { documentProcessingRuns } from "@/api/db/schema";
import type { DocumentOcrResult } from "@/api/lib/document-processing-ocr-result";
import { OCR_PAGE_SEPARATOR } from "@/api/lib/document-processing-ocr-result";
import { ocrDocumentStructure } from "@/api/lib/document-understanding/layers";
import type { DocumentStructure } from "@/api/lib/document-understanding/layers";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { LIMITS } from "@/api/lib/limits";

/**
 * Pages as the OCR text assembled them: each page's text is its lines joined
 * by line breaks, and the pages are joined by `OCR_PAGE_SEPARATOR`.
 */
export const ocrResultStructure = (result: {
  payload: {
    pages: readonly {
      lines: readonly { text: string }[];
      origin?: "file" | undefined;
    }[];
  };
  text: DocumentOcrResult["text"];
  truncated: DocumentOcrResult["truncated"];
}): DocumentStructure =>
  ocrDocumentStructure({
    format: PDF_MIME_TYPE,
    maxChars: LIMITS.extractedContentMaxChars,
    pageReadabilities: result.payload.pages.map(({ lines, origin }) => {
      if (origin === "file") {
        return "text";
      }
      return lines.length === 0 ? "unreadable" : "ocr";
    }),
    pageSeparatorChars: OCR_PAGE_SEPARATOR.length,
    pageTextLengths: result.payload.pages.map((page) =>
      page.lines.reduce(
        (length, line, index) =>
          length + line.text.length + (index > 0 ? 1 : 0),
        0,
      ),
    ),
    textCharCount: result.text.length,
    textTruncated: result.truncated,
  });

/** Store the structure an OCR run read for its file. */
export const recordOcrDocumentStructure = async (
  database: Parameters<typeof recordDocumentStructure>[0],
  run: Pick<
    typeof documentProcessingRuns.$inferSelect,
    | "entityId"
    | "entityVersionId"
    | "fieldId"
    | "organizationId"
    | "sourceFileId"
    | "sourceSha256Hex"
    | "workspaceId"
  >,
  result: Parameters<typeof ocrResultStructure>[0],
): Promise<boolean> =>
  await recordDocumentStructure(database, {
    source: "ocr",
    structure: ocrResultStructure(result),
    target: {
      entityId: run.entityId,
      entityVersionId: run.entityVersionId,
      fieldId: run.fieldId,
      organizationId: run.organizationId,
      sourceFileId: run.sourceFileId,
      sourceSha256Hex: run.sourceSha256Hex,
      workspaceId: run.workspaceId,
    },
  });
