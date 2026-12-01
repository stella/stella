/**
 * Reads a file's structure from its bytes, inside the extraction worker:
 * PDF pages through PDFium, spreadsheet sheets and office headings through
 * anydoc's document model. The worker reads a DOCX's Folio blocks itself
 * (`docxReading`), as the owner of Folio parses of scanned bytes. Untrusted
 * bytes are parsed only in the worker, never in the API process.
 */
import { toDocument } from "@firecrawl/anydoc";
import { Result } from "better-result";

import {
  fileReading,
  linkHeadings,
  pdfReading,
  sheetReading,
} from "@/api/lib/document-understanding/layers";
import type { DocumentStructureReading } from "@/api/lib/document-understanding/layers";
import { isSpreadsheetMimeType } from "@/api/lib/document-understanding/structure-protocol";
import {
  openPdfiumDocument,
  PDFIUM_PASSWORD_ERROR,
} from "@/api/lib/files/pdfium";
import {
  isOfficeDocumentMimeType,
  normalizeMimeType,
} from "@/api/lib/search/extractable-mime-types";
import { PDF_MIME_TYPE } from "@/api/mime-types";

const readPdf = async (
  bytes: Uint8Array,
): Promise<DocumentStructureReading | null> => {
  const opened = await openPdfiumDocument(bytes);
  if (opened.isErr()) {
    // Any other load failure leaves the text-derived structure in place.
    return opened.error.code === PDFIUM_PASSWORD_ERROR
      ? fileReading("encrypted")
      : null;
  }
  const document = opened.value;
  try {
    const pagesWithText: boolean[] = [];
    for (let index = 0; index < document.pageCount; index += 1) {
      const page = document.pageHasText(index);
      pagesWithText.push(page.isOk() && page.value);
    }
    return pdfReading(pagesWithText);
  } finally {
    document.close();
  }
};

const CONVERTER_READABILITY = {
  encrypted: "encrypted",
  needsOcr: "unreadable",
  unsupported: "unsupported",
} as const;

const converterReadability = (error: unknown) => {
  if (!(error instanceof Error) || !("code" in error)) {
    return null;
  }
  const { code } = error;
  return code === "encrypted" || code === "needsOcr" || code === "unsupported"
    ? CONVERTER_READABILITY[code]
    : null;
};

const inlineText = (
  content: readonly { text?: string | undefined }[] | undefined,
): string => content?.map((inline) => inline.text ?? "").join("") ?? "";

const readOffice = async (
  bytes: Uint8Array,
  mimeType: string,
): Promise<Result<DocumentStructureReading | null, unknown>> => {
  const converted = await Result.tryPromise({
    try: async () => await toDocument(bytes),
    catch: (cause: unknown) => cause,
  });
  if (converted.isErr()) {
    // A converter-declared outcome describes the file; anything else fails.
    const readability = converterReadability(converted.error);
    return readability === null
      ? Result.err(converted.error)
      : Result.ok(fileReading(readability));
  }
  const document = converted.value;
  if (isSpreadsheetMimeType(mimeType)) {
    return Result.ok(sheetReading(document.blocks));
  }
  return Result.ok({
    ...fileReading("text"),
    ...linkHeadings(
      document.blocks.flatMap((block) => {
        // The document model's kinds are a const enum; read as plain text.
        const kind: string = block.kind;
        return kind === "heading"
          ? [
              {
                level: block.level ?? 1,
                text: inlineText(block.content),
                blockId: null,
              },
            ]
          : [];
      }),
    ),
  });
};

/**
 * The structural reading of one file, or null when its format has none and
 * the extracted text alone describes it. A read the parser could not finish
 * is returned as the error, for the worker to report.
 */
export const readDocumentStructure = async ({
  bytes,
  mimeType,
}: {
  bytes: Uint8Array;
  mimeType: string;
}): Promise<Result<DocumentStructureReading | null, unknown>> => {
  const normalized = normalizeMimeType(mimeType);
  if (normalized === PDF_MIME_TYPE) {
    return Result.ok(await readPdf(bytes));
  }
  if (isOfficeDocumentMimeType(normalized)) {
    return await readOffice(bytes, normalized);
  }
  return Result.ok(null);
};
