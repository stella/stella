// parser-output-unchanged: Failure identity kinds classify retained ingestion evidence; adapter parser inputs and output are unchanged.
import { sha256Hex } from "@stll/sha256/bun";

import type { SafeId } from "@/api/lib/branded-types";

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

/** The kinds that park an input for the decision it reached. */
const DECISION_PARK_KINDS = [
  INGESTION_PARK_KIND.FOREIGN_OWNER,
  INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
] as const;

type DecisionParkIdentityOptions = {
  kind: (typeof DECISION_PARK_KINDS)[number];
  decisionId: SafeId<"caseLawDecision">;
  /** The publisher document the input is, where it names one. */
  sourceDocumentId: string | undefined;
};

/**
 * The record identity of an input parked for a stored decision. Such an input
 * can carry a publisher id nothing links to that decision, so its record names
 * the decision: a takedown finds it by this key. It names the document too,
 * since a record holds one input's failure and retries: two documents parked
 * for one decision are two records. The digest bounds the key's length.
 */
export const decisionParkIdentity = ({
  kind,
  decisionId,
  sourceDocumentId,
}: DecisionParkIdentityOptions): string =>
  sourceDocumentId === undefined
    ? `${kind}:${decisionId}`
    : `${kind}:${decisionId}:${sha256Hex(sourceDocumentId)}`;

/**
 * The keys an input parked for the decision can have: `bare` itself, and every
 * key that starts with `prefix`. Those sort between `bare` and `end` in any
 * collation, as a digest starts with a hexadecimal digit, so an index on the
 * key bounds the read.
 */
export const decisionParkIdentityRanges = (
  decisionId: SafeId<"caseLawDecision">,
): { bare: string; prefix: string; end: string }[] =>
  DECISION_PARK_KINDS.map((kind) => {
    const bare = decisionParkIdentity({
      kind,
      decisionId,
      sourceDocumentId: undefined,
    });
    return { bare, prefix: `${bare}:`, end: `${bare}:g` };
  });
