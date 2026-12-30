/** Maximum processing attempts for one durable document run. */
export const DOCUMENT_PROCESSING_MAX_ATTEMPTS = 5;

/**
 * Persisted-output contract: v2 adds page geometry and a searchable PDF,
 * v3 switches recognition to the local PP-OCR pipeline (line boxes are in
 * PDF point coordinates). v4 uses the native renderer in the API image.
 */
export const DOCUMENT_OCR_PROCESSOR_VERSION = 4;

/** Both OCR providers refuse documents beyond this page count. */
export const OCR_MAX_PAGES = 500;
export const OCR_RENDER_MAX_SIDE = 3600;

/**
 * File names the local OCR worker loads from the configured model
 * directory; `fetch-ocr-models.ts` downloads and pins them.
 */
export const OCR_LOCAL_MODEL_FILES = {
  detection: "ppocr-v5-mobile-det.onnx",
  recognition: "ppocr-v5-latin-rec.onnx",
} as const;

/** Persisted-output contract for sandboxed native text extraction. */
export const DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION = 1;

/**
 * Run error codes another attempt cannot clear: the stored file is gone, the
 * store withholds it, or its parser refuses its bytes.
 */
export const DOCUMENT_SOURCE_FAILURE_CODE = {
  fileMissing: "source_file_missing",
  accessDenied: "storage_access_denied",
  /** The store answers a withheld key and an absent one alike. */
  accessDeniedOrFileMissing: "source_refused_or_missing",
  parserFailed: "parser_failed",
} as const;

export type DocumentSourceFailureCode =
  (typeof DOCUMENT_SOURCE_FAILURE_CODE)[keyof typeof DOCUMENT_SOURCE_FAILURE_CODE];

/** Implementation-neutral document state exposed beyond the processing slice. */
export const DOCUMENT_PROCESSING_KIND = "document-processing";
export const DOCUMENT_PROCESSING_REQUIRED_STATUS = "requires_processing";
export const DOCUMENT_PROCESSING_FAILURE_CODE = "document_processing_failed";

export type DocumentOcrLine = {
  box: readonly [number, number, number, number];
  confidence: number;
  text: string;
};

/**
 * One page of the composed text. A page the file has its own text for, or that
 * is empty, comes from the file and holds that text as one line whose box is
 * the whole page.
 */
export type DocumentOcrPage = {
  origin?: "file";
  height: number;
  lines: DocumentOcrLine[];
  width: number;
};

export type DocumentOcrPayload = {
  pages: DocumentOcrPage[];
  version: 1;
};

export const serializeDocumentOcrPayload = (
  payload: DocumentOcrPayload,
): string => JSON.stringify(payload);

/**
 * The kinds the document processing worker claims: it extracts, reads and
 * records files. A `description` run calls a model as a member, which only
 * the API's background workers can, so the processing worker never takes one.
 */
export const DOCUMENT_PROCESSING_WORKER_KINDS = [
  "native-extraction",
  "ocr",
  "structure",
] as const;

/** The kinds the document description worker claims. */
export const DOCUMENT_DESCRIPTION_WORKER_KINDS = ["description"] as const;
