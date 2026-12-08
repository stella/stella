// parser-output-unchanged: The canary skip set records why each stored decision was stepped over; listings and parsed documents are unchanged.
// parser-output-unchanged: The saved hold distinguishes secondary surfaces without changing decision projections.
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

const holdState = v.pipe(
  v.object({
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
