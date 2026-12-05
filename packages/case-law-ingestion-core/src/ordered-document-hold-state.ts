// parser-output-unchanged: The canary skip set records why each stored decision was stepped over; listings and parsed documents are unchanged.
// parser-output-unchanged: The same hold-state schema is read from a narrower module.
import * as v from "valibot";

import { heldDocumentMarker } from "./read-outcome";

export const ORDERED_DOCUMENT_HOLD_KEY = "orderedDocumentHold";

export const MAX_DOCUMENT_CANARY_SKIPS = 32;

/**
 * Why a stored decision was stepped over as the held document's canary:
 * its publisher no longer serves it as stored, the text its corpus object
 * holds is empty, or a stored copy of it can never be read back as it is
 * stored. All spend the same bounded skip set.
 */
export const DOCUMENT_CANARY_SKIP_REASONS = [
  "removed",
  "stored-text-empty",
  "stored-copy-unreadable",
] as const;

export type DocumentCanarySkipReason =
  (typeof DOCUMENT_CANARY_SKIP_REASONS)[number];

const canarySkip = v.object({
  id: v.string(),
  reason: v.picklist(DOCUMENT_CANARY_SKIP_REASONS),
  /**
   * The row's corpus content hash and source hash when it was stepped over,
   * so a row stored again with other content is a candidate again: the
   * source hash also changes for a row whose text is only in its own column,
   * which has no content hash. Absent only on an entry carried over from a
   * hold written before they were recorded.
   */
  contentHash: v.optional(v.nullable(v.string())),
  sourceHash: v.optional(v.nullable(v.string())),
  /**
   * When the row was last written, recorded only for a row without a source
   * hash (a legacy row, or one whose raw payload was never stored): its
   * identity then, so a re-store still makes it a candidate again.
   */
  revisedAt: v.optional(v.string()),
});

export type DocumentCanarySkip = v.InferOutput<typeof canarySkip>;

const holdState = v.pipe(
  v.object({
    documentId: v.string(),
    marker: heldDocumentMarker,
    canaryAttempted: v.optional(v.boolean()),
    skippedCanaries: v.optional(
      v.pipe(v.array(canarySkip), v.maxLength(MAX_DOCUMENT_CANARY_SKIPS)),
    ),
    /** The earlier name of the skip set, which held removed candidates only. */
    removedCanaryIds: v.optional(
      v.pipe(v.array(v.string()), v.maxLength(MAX_DOCUMENT_CANARY_SKIPS)),
    ),
  }),
  v.transform(({ removedCanaryIds = [], ...state }) => {
    const { skippedCanaries: skipped = [] } = state;
    const carried = removedCanaryIds
      .filter((id) => !skipped.some((skip) => skip.id === id))
      .map((id): DocumentCanarySkip => ({ id, reason: "removed" }));
    return carried.length === 0
      ? state
      : {
          ...state,
          skippedCanaries: [...skipped, ...carried].slice(
            0,
            MAX_DOCUMENT_CANARY_SKIPS,
          ),
        };
  }),
);

export type OrderedDocumentHoldState = v.InferOutput<typeof holdState>;

export const orderedDocumentHoldState = (
  config: Record<string, unknown> | null,
): OrderedDocumentHoldState | undefined => {
  const parsed = v.safeParse(holdState, config?.[ORDERED_DOCUMENT_HOLD_KEY]);
  return parsed.success ? parsed.output : undefined;
};
