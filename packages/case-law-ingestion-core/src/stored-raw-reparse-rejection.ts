// parser-output-unchanged: [case-law-citations] a rejection tag names a replay outcome; no citation is read from it.
// parser-output-unchanged: the unsettled-document tag names a file that was not read; parsed payloads are the same.
// parser-output-unchanged: The rejection tag distinguishes a held CourtListener record without changing published payloads.
// parser-output-unchanged: the replay rejection values move unchanged from ingestion-types.
/**
 * Why a stored payload produced no result. Enumerated so a caller can report
 * each cause separately: "10 rows rejected" hides whether the parser broke or
 * the rows predate a metadata field.
 */
export const STORED_RAW_REPARSE_REJECTION = {
  /** The row lacks a field the adapter needs to rebuild the result. */
  INCOMPLETE_METADATA: "incomplete-metadata",
  /** Re-parsing would target a different decision than the selected row. */
  IDENTITY_MISMATCH: "identity-mismatch",
  /** Historical normalization erased source distinctions the parser needs. */
  RAW_FIDELITY_LOST: "raw-fidelity-lost",
  /** The stored media type is not one this adapter parses. */
  UNSUPPORTED_CONTENT: "unsupported-content",
  /** The payload parsed to nothing that could be stored as a decision. */
  NO_DOCUMENT: "no-document",
  /**
   * The stored file's pages do not settle what its text is. It says nothing
   * about whether the file holds a document, so a stored one always stays.
   */
  UNSETTLED_DOCUMENT: "unsettled-document",
  /** Repeated primary text makes the decision's structure ambiguous. */
  UNRESOLVED_OVERLAP: "unresolved-overlap",
  /** The payload is a supplement to another decision, not one of its own. */
  SUPPLEMENT: "supplement",
} as const;

export type StoredRawReparseRejection =
  (typeof STORED_RAW_REPARSE_REJECTION)[keyof typeof STORED_RAW_REPARSE_REJECTION];
