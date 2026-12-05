// parser-output-unchanged: The canary skip set records why each stored decision was stepped over; listings and parsed documents are unchanged.
// parser-output-unchanged: The same hold-state schema is read from a narrower module.
import * as v from "valibot";

import { heldDocumentMarker } from "./read-outcome";

export const ORDERED_DOCUMENT_HOLD_KEY = "orderedDocumentHold";

export const MAX_DOCUMENT_CANARY_SKIPS = 32;

/**
 * Why a stored decision was stepped over as the held document's canary:
 * its publisher no longer serves it as stored, or the text its corpus
 * object holds is empty. Both spend the same bounded skip set.
 */
export const DOCUMENT_CANARY_SKIP_REASONS = [
  "removed",
  "stored-text-empty",
] as const;

export type DocumentCanarySkipReason =
  (typeof DOCUMENT_CANARY_SKIP_REASONS)[number];

const canarySkip = v.object({
  id: v.string(),
  reason: v.picklist(DOCUMENT_CANARY_SKIP_REASONS),
});

export type DocumentCanarySkip = v.InferOutput<typeof canarySkip>;

const holdState = v.object({
  documentId: v.string(),
  marker: heldDocumentMarker,
  canaryAttempted: v.optional(v.boolean()),
  skippedCanaries: v.optional(
    v.pipe(v.array(canarySkip), v.maxLength(MAX_DOCUMENT_CANARY_SKIPS)),
  ),
});

export type OrderedDocumentHoldState = v.InferOutput<typeof holdState>;

export const orderedDocumentHoldState = (
  config: Record<string, unknown> | null,
): OrderedDocumentHoldState | undefined => {
  const parsed = v.safeParse(holdState, config?.[ORDERED_DOCUMENT_HOLD_KEY]);
  return parsed.success ? parsed.output : undefined;
};
