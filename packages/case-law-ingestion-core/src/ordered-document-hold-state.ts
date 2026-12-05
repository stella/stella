// parser-output-unchanged: The saved hold distinguishes secondary surfaces without changing decision projections.
// parser-output-unchanged: The same hold-state schema is read from a narrower module.
import * as v from "valibot";

import { heldDocumentMarker } from "./read-outcome";

export const ORDERED_DOCUMENT_HOLD_KEY = "orderedDocumentHold";

export const MAX_DOCUMENT_CANARY_SKIPS = 32;

const CANARY_PUBLISHER_PARTS = ["notice", "formex"] as const;
export type CanaryPublisherPart = (typeof CANARY_PUBLISHER_PARTS)[number];

const holdState = v.object({
  documentId: v.string(),
  canaryPart: v.optional(v.picklist(CANARY_PUBLISHER_PARTS)),
  marker: heldDocumentMarker,
  canaryAttempted: v.optional(v.boolean()),
  removedCanaryIds: v.optional(
    v.pipe(v.array(v.string()), v.maxLength(MAX_DOCUMENT_CANARY_SKIPS)),
  ),
});

export type OrderedDocumentHoldState = v.InferOutput<typeof holdState>;

export const orderedDocumentHoldState = (
  config: Record<string, unknown> | null,
): OrderedDocumentHoldState | undefined => {
  const parsed = v.safeParse(holdState, config?.[ORDERED_DOCUMENT_HOLD_KEY]);
  return parsed.success ? parsed.output : undefined;
};
