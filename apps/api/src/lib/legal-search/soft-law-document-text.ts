import { readIsolatedPdfTextPages } from "@/api/lib/files/pdf-text-lines";
import { LIMITS } from "@/api/lib/limits";

import { PDF_PAGE_SEPARATOR } from "./document-builders/pdf-text-document-ast";

/** Publisher PDFs have already passed the bounded, allowlisted soft-law fetch boundary. */
export const extractSoftLawPdfText = async (bytes: Uint8Array) => {
  const parsed = await readIsolatedPdfTextPages(
    bytes,
    LIMITS.extractionTimeoutMs,
  );
  if (parsed.isErr()) {
    // Keep the publisher bytes repairable; the durable version exposes the failed extraction.
    return {
      text: null,
      extractionQuality: "extraction_failed" as const,
      extractionFailure: "Could not extract publisher PDF text",
    };
  }
  // A form feed is whitespace. Trimming the joined string would renumber
  // every citation following an empty cover page.
  const text = parsed.value.join(PDF_PAGE_SEPARATOR);
  return text.trim().length
    ? { text, extractionQuality: "text_layer" as const }
    : { text: null, extractionQuality: "needs_ocr" as const };
};
