import { Result } from "better-result";
// parser-output-unchanged: Ordered document holds only annotate listing-only observations.
import * as v from "valibot";

import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

import {
  AdapterFetchError,
  relayAdapterFetchError,
} from "./adapter-fetch-error";
import type { IngestionResult } from "./ingestion-types";
import { PublisherPageError } from "./publisher-page";
import { PublisherRateLimitRefusalError } from "./publisher-transport-internal";
import {
  heldDocumentMarker,
  UNAVAILABLE_CYCLES_BEFORE_MARKING,
} from "./read-outcome";

export { type HeldDocumentMarker } from "./read-outcome";

export const ORDERED_DOCUMENT_HOLD_KEY = "orderedDocumentHold";

export const MAX_DOCUMENT_CANARY_SKIPS = 32;

const holdState = v.object({
  documentId: v.string(),
  marker: heldDocumentMarker,
  canaryAttempted: v.optional(v.boolean()),
  removedCanaryIds: v.optional(
    v.pipe(v.array(v.string()), v.maxLength(MAX_DOCUMENT_CANARY_SKIPS)),
  ),
});

export type OrderedDocumentHoldState = v.InferOutput<typeof holdState>;

export type OrderedDocumentHold = {
  state: OrderedDocumentHoldState;
  listing: IngestionResult;
  /** Adapter position immediately after the held row. */
  resumeCursor?: string;
};

export const orderedDocumentHoldState = (
  config: Record<string, unknown> | null,
): OrderedDocumentHoldState | undefined => {
  const parsed = v.safeParse(holdState, config?.[ORDERED_DOCUMENT_HOLD_KEY]);
  return parsed.success ? parsed.output : undefined;
};

const ownedCooldown = (error: AdapterFetchError): string | undefined => {
  if (error instanceof PublisherPageError) {
    return error.cooldownUntil;
  }
  if (error instanceof PublisherRateLimitRefusalError) {
    const expiry = new Date(error.cooldownUntilEpochMs);
    return Number.isFinite(expiry.getTime()) ? expiry.toISOString() : undefined;
  }
  return undefined;
};

export const cooldownOf = (error: AdapterFetchError): string | undefined =>
  ownedCooldown(error) ??
  (error.cause instanceof AdapterFetchError
    ? ownedCooldown(error.cause)
    : undefined);

export const heldDocumentReason = (
  { documentId, marker }: OrderedDocumentHoldState,
  detail = marker.reason,
): string =>
  `Listed document ${documentId} held (${marker.stopKind}, ${marker.consecutiveCycles} consecutive cycles): ${detail}`;

export const relayHeldDocument = (
  error: AdapterFetchError,
  state: OrderedDocumentHoldState | undefined,
): AdapterFetchError =>
  state === undefined
    ? error
    : relayAdapterFetchError(error, {
        message: heldDocumentReason(state, error.message),
      });

export const orderedDocumentFailure = ({
  prior,
  listing,
  error,
}: {
  prior: OrderedDocumentHoldState | undefined;
  listing: IngestionResult;
  error: AdapterFetchError;
}): OrderedDocumentHold | undefined => {
  const { stopKind, httpStatus, retryAfter } = error;
  const documentId = listing.sourceDocumentId;
  if (
    documentId === undefined ||
    stopKind === INGESTION_STOP_KIND.INTERNAL_ERROR ||
    stopKind === INGESTION_STOP_KIND.DEADLINE
  ) {
    return undefined;
  }
  const same =
    prior?.documentId === documentId && prior.marker.stopKind === stopKind;
  const consecutiveCycles = Math.min(
    (same ? prior.marker.consecutiveCycles : 0) + 1,
    UNAVAILABLE_CYCLES_BEFORE_MARKING,
  );
  const cooldownUntil = cooldownOf(error);
  return {
    listing,
    state: {
      documentId,
      ...(prior?.documentId === documentId &&
      prior.removedCanaryIds !== undefined
        ? { removedCanaryIds: prior.removedCanaryIds }
        : {}),
      marker: {
        type: "document-held",
        scope: "document",
        stopKind,
        consecutiveCycles,
        reason: error.message,
        ...(httpStatus === undefined ? {} : { status: httpStatus }),
        ...(retryAfter === undefined ? {} : { retryAfter }),
        ...(cooldownUntil === undefined ? {} : { cooldownUntil }),
      },
    },
  };
};

const cooldownElapsed = (value: string | undefined, now: number): boolean => {
  if (value === undefined) {
    return true;
  }
  const expiry = Result.try(
    () => Temporal.Instant.from(value).epochMilliseconds,
  );
  return expiry.isOk() && expiry.value <= now;
};

export const isHeldRefusalDueForCanary = (
  prior: OrderedDocumentHoldState | undefined,
  listing: IngestionResult,
  now: number,
): prior is OrderedDocumentHoldState =>
  prior !== undefined &&
  prior.documentId === listing.sourceDocumentId &&
  prior.marker.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
  mayReadDocumentCanary(prior, now);

export const mayReadDocumentCanary = (
  { marker, canaryAttempted }: OrderedDocumentHoldState,
  now: number,
): boolean =>
  marker.consecutiveCycles >= UNAVAILABLE_CYCLES_BEFORE_MARKING &&
  canaryAttempted !== true &&
  cooldownElapsed(marker.cooldownUntil, now);

/** These document walks require usable decision text beyond the listing and detail. */
export const hasFullyReadDocument = (decision: IngestionResult): boolean =>
  decision.isListingOnly !== true &&
  decision.plainTextOutcome.type === "accepted" &&
  Boolean(decision.fulltext?.trim());
