import { TaggedError } from "better-result";

import { declareFailureClass, declareFingerprintFields } from "@stll/errors";

import { WorkRefusal } from "@/api/lib/load/work-admission";

export const DOCUMENT_PARSER_LIMIT_CODE =
  "document_processing_limit_exceeded" as const;

export const DOCUMENT_PARSER_LIMIT_MESSAGE =
  "This document could not be processed within safety limits. Download the original file, open and re-save it in Word, and upload it again.";

export type DocumentParserLimitReason = "timeout" | "memory" | "size";

/**
 * Raised when a bounded document-parser worker exceeds its time or memory
 * limit. Distinct from an unexpected worker crash (`SubprocessError`): this
 * is a normal, actionable 422 refusal for the caller and a terminal failure
 * for retryable queues (invalidated automatically when the parser version
 * changes).
 */
export class DocumentParserLimitError extends TaggedError(
  "DocumentParserLimitError",
)<{
  readonly message: string;
  readonly reason: DocumentParserLimitReason;
  readonly op: string;
}> {
  static {
    declareFailureClass(this, "publisher_resource_limit");
    declareFingerprintFields(this, ["reason"]);
  }
}

export const isDocumentParserLimitError = (
  error: unknown,
): error is DocumentParserLimitError => DocumentParserLimitError.is(error);

/**
 * Transient DOCX worker failures (`WorkRefusal` busy/queue-full or a
 * `timeout` under load) are NOT properties of the document and must be retried
 * by queues/ingestion rather than recorded as permanent parse failures.
 */
export const isTransientDocxParserError = (error: unknown): boolean =>
  WorkRefusal.is(error) ||
  (DocumentParserLimitError.is(error) && error.reason === "timeout");
