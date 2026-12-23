// parser-output-unchanged: Failure identity kinds classify retained ingestion evidence; adapter parser inputs and output are unchanged.
export const INGESTION_FAILURE_IDENTITY_KIND = {
  SOURCE_DOCUMENT: "source-document",
  PROVIDED_RECORD: "provided-record",
  CAPTURED_INPUT: "captured-input",
} as const;

export type IngestionFailureIdentityKind =
  (typeof INGESTION_FAILURE_IDENTITY_KIND)[keyof typeof INGESTION_FAILURE_IDENTITY_KIND];

// A named first value preserves Drizzle's required nonempty tuple.
export const INGESTION_FAILURE_IDENTITY_KINDS = [
  INGESTION_FAILURE_IDENTITY_KIND.SOURCE_DOCUMENT,
  ...Object.values(INGESTION_FAILURE_IDENTITY_KIND).filter(
    (kind) => kind !== INGESTION_FAILURE_IDENTITY_KIND.SOURCE_DOCUMENT,
  ),
] as const;

/** Park kinds the pipeline records for review. */
export const INGESTION_PARK_KIND = {
  /** A declared record's publisher identity names no consistent host. */
  HELD_IDENTITY_CONFLICT: "held-identity-conflict",
  /** A record about a decision no source holds yet; it waits for that one. */
  HELD_UNMATCHED: "held-unmatched",
  /** The listing identifies the record, but its unread detail names the court. */
  UNREAD_DETAIL: "unread-detail",
  /**
   * An observation whose identity a republication link points at another
   * source's decision. No automatic consumer: an operator resolves it, for
   * example by linking the pair again with this source's row canonical.
   */
  FOREIGN_OWNER: "foreign-owner",
} as const;
