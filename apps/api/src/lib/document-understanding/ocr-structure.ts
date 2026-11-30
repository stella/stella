/** The structure layer an OCR run records for the scanned PDF it read. */

import type { DocumentOcrResult } from "@/api/lib/document-processing-ocr-result";
import { OCR_PAGE_SEPARATOR } from "@/api/lib/document-processing-ocr-result";
import { ocrDocumentStructure } from "@/api/lib/document-understanding/layers";
import type { DocumentStructure } from "@/api/lib/document-understanding/layers";
import { LIMITS } from "@/api/lib/limits";
import { PDF_MIME_TYPE } from "@/api/mime-types";

/**
 * Pages as the OCR text assembled them: each page's text is its lines joined
 * by line breaks, and the pages are joined by `OCR_PAGE_SEPARATOR`.
 */
export const ocrResultStructure = (
  result: Pick<DocumentOcrResult, "payload" | "text" | "truncated">,
): DocumentStructure =>
  ocrDocumentStructure({
    format: PDF_MIME_TYPE,
    maxChars: LIMITS.extractedContentMaxChars,
    pageLineCounts: result.payload.pages.map((page) => page.lines.length),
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
