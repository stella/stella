import {
  DOCX_MIME_TYPE,
  ODS_MIME_TYPE,
  PDF_MIME_TYPE,
  XLS_MIME_TYPE,
  XLSB_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";

/**
 * The API side of the structure reading: which formats have one and the
 * extraction-worker mode that answers it. Kept free of parser imports, so the
 * API process never loads the readers that parse untrusted bytes.
 */
import {
  isOfficeDocumentMimeType,
  normalizeMimeType,
} from "@/api/lib/search/extractable-mime-types";

/** Extraction-worker mode that answers a PDF's own text page by page as JSON. */
export const PDF_PAGES_WORKER_MODE = "pdf-pages";

/** Extraction-worker mode that answers a file's structural reading as JSON. */
export const DOCUMENT_STRUCTURE_WORKER_MODE = "document-structure";

/** Formats read as sheets rather than as headed text. */
export const isSpreadsheetMimeType = (mimeType: string): boolean =>
  [ODS_MIME_TYPE, XLS_MIME_TYPE, XLSB_MIME_TYPE, XLSX_MIME_TYPE]
    .map(normalizeMimeType)
    .includes(normalizeMimeType(mimeType));

/** Formats the structure reader has a reading for. */
export const hasDocumentStructureReader = (mimeType: string): boolean => {
  const normalized = normalizeMimeType(mimeType);
  return (
    normalized === PDF_MIME_TYPE ||
    normalized === DOCX_MIME_TYPE ||
    isOfficeDocumentMimeType(normalized)
  );
};

/** Formats whose extracted text is converter-written Markdown. */
export const extractsMarkdownText = (mimeType: string): boolean =>
  isOfficeDocumentMimeType(normalizeMimeType(mimeType));
