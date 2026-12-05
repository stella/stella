// parser-output-unchanged: The full-read text check is named for reuse with an identical result; parsed documents are unchanged.
// parser-output-unchanged: A held document records the page reader's unusable classification on its marker; parsed documents are unchanged.
// parser-output-unchanged: Ordered document holds only annotate listing-only observations.
import { Result } from "better-result";

import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

import {
  AdapterFetchError,
  relayAdapterFetchError,
} from "./adapter-fetch-error";
import type { IngestionResult, OrderedDocumentHold } from "./ingestion-types";
import type { OrderedDocumentHoldState } from "./ordered-document-hold-state";
import {
  isUnusablePublisherAnswer,
  PublisherPageError,
} from "./publisher-page";
import { PublisherRateLimitRefusalError } from "./publisher-transport-internal";
import { UNAVAILABLE_CYCLES_BEFORE_MARKING } from "./read-outcome";

export type { OrderedDocumentHold } from "./ingestion-types";
export {
  DOCUMENT_CANARY_SKIP_REASONS,
  type DocumentCanarySkip,
  type DocumentCanarySkipReason,
  MAX_DOCUMENT_CANARY_SKIPS,
  ORDERED_DOCUMENT_HOLD_KEY,
  orderedDocumentHoldState,
  type OrderedDocumentHoldState,
} from "./ordered-document-hold-state";
export { type HeldDocumentMarker } from "./read-outcome";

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
      prior.skippedCanaries !== undefined
        ? { skippedCanaries: prior.skippedCanaries }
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
        ...(isUnusablePublisherAnswer(error)
          ? { answerClassification: "unusable" as const }
          : {}),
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

/**
 * Whether a decision text holds anything once trimmed: the text test of
 * {@link hasFullyReadDocument}, and of a stored text read back for it.
 */
export const hasDocumentText = (text: string | null | undefined): boolean =>
  Boolean(text?.trim());

/** These document walks require usable decision text beyond the listing and detail. */
export const hasFullyReadDocument = (decision: IngestionResult): boolean =>
  decision.isListingOnly !== true &&
  decision.plainTextOutcome.type === "accepted" &&
  hasDocumentText(decision.fulltext);
