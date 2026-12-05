// parser-output-unchanged: The saved hold distinguishes secondary surfaces without changing decision projections.
// parser-output-unchanged: The same hold-state schema is read from a narrower module.
import * as v from "valibot";

import { heldDocumentMarker } from "./read-outcome";

export const ORDERED_DOCUMENT_HOLD_KEY = "orderedDocumentHold";

export const MAX_DOCUMENT_CANARY_SKIPS = 32;

const CANARY_PUBLISHER_PARTS = ["notice", "formex"] as const;
export type CanaryPublisherPart = (typeof CANARY_PUBLISHER_PARTS)[number];

export type PublisherPartAbsence =
  | { part: "notice"; status: 404 | 410 }
  | { part: "formex"; evidence: "gone" | "not-located" };

const partProbeTarget = v.variant("type", [
  v.object({
    type: v.literal("notice"),
    celex: v.string(),
    languageUri: v.string(),
  }),
  v.object({ type: v.literal("formex"), manifestationUri: v.string() }),
]);
export type PartProbeTarget = v.InferOutput<typeof partProbeTarget>;

const HOLD_ORIGINS = ["crawl", "reconciliation"] as const;
export type DocumentHoldOrigin = (typeof HOLD_ORIGINS)[number];

const holdState = v.object({
  documentId: v.string(),
  origin: v.optional(v.picklist(HOLD_ORIGINS), "crawl"),
  canaryPart: v.optional(v.picklist(CANARY_PUBLISHER_PARTS)),
  marker: heldDocumentMarker,
  canaryAttempted: v.optional(v.boolean()),
  nextCanaryAt: v.optional(v.string()),
  partWaitKey: v.optional(v.string()),
  partProbeRevision: v.optional(v.string()),
  partProbeTarget: v.optional(partProbeTarget),
  recoveryProbe: v.optional(v.literal("held-part")),
  recoveryProbeOutcome: v.optional(
    v.picklist(["refused", "unavailable", "no-address"]),
  ),
  removedCanaryIds: v.optional(
    v.pipe(v.array(v.string()), v.maxLength(MAX_DOCUMENT_CANARY_SKIPS)),
  ),
});

export type OrderedDocumentHoldState = Omit<
  v.InferOutput<typeof holdState>,
  "origin"
> & {
  origin?: DocumentHoldOrigin;
};

export const orderedDocumentHoldState = (
  config: Record<string, unknown> | null,
): OrderedDocumentHoldState | undefined => {
  const parsed = v.safeParse(holdState, config?.[ORDERED_DOCUMENT_HOLD_KEY]);
  return parsed.success ? parsed.output : undefined;
};

export const publisherPartHoldKey = (state: OrderedDocumentHoldState): string =>
  state.partWaitKey ??
  `${state.origin ?? "crawl"}|${state.canaryPart ?? ""}|${state.documentId}`;
