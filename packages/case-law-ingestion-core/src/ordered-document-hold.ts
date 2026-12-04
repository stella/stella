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
import { UNAVAILABLE_CYCLES_BEFORE_MARKING } from "./read-outcome";

export const ORDERED_DOCUMENT_HOLD_KEY = "orderedDocumentHold";

const heldDocumentMarker = v.object({
  type: v.literal("document-held"),
  scope: v.literal("document"),
  stopKind: v.picklist([
    INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    INGESTION_STOP_KIND.SOURCE_UNREACHABLE,
    INGESTION_STOP_KIND.ADAPTER_ERROR,
  ]),
  consecutiveCycles: v.pipe(v.number(), v.integer(), v.minValue(1)),
  reason: v.string(),
  status: v.optional(v.number()),
  retryAfter: v.optional(v.string()),
  cooldownUntil: v.optional(v.string()),
});

export type HeldDocumentMarker = v.InferOutput<typeof heldDocumentMarker>;

export const readHeldDocumentMarker = (
  value: unknown,
): HeldDocumentMarker | undefined => {
  const parsed = v.safeParse(heldDocumentMarker, value);
  return parsed.success ? parsed.output : undefined;
};

const holdState = v.object({
  documentId: v.string(),
  marker: heldDocumentMarker,
  probeAttempted: v.optional(v.boolean()),
});

export type OrderedDocumentHoldState = v.InferOutput<typeof holdState>;

export type OrderedDocumentHold = {
  state: OrderedDocumentHoldState;
  listing: IngestionResult;
  successor?: IngestionResult;
  /** A failed successor probe controls the halt, while the marker stays on the held row. */
  probeFailure?: AdapterFetchError;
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

export const mayProbeAfterDocumentRefusal = (
  prior: OrderedDocumentHoldState | undefined,
  listing: IngestionResult,
  now: number,
): prior is OrderedDocumentHoldState =>
  prior !== undefined &&
  prior.documentId === listing.sourceDocumentId &&
  prior.probeAttempted !== true &&
  prior.marker.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
  prior.marker.consecutiveCycles >= UNAVAILABLE_CYCLES_BEFORE_MARKING &&
  cooldownElapsed(prior.marker.cooldownUntil, now);

export const mayProbeAfterDocumentFailure = ({
  state: { marker },
}: OrderedDocumentHold): boolean =>
  marker.stopKind !== INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
  marker.consecutiveCycles >= UNAVAILABLE_CYCLES_BEFORE_MARKING;

/** These document walks require usable decision text beyond the listing and detail. */
export const hasFullyReadDocument = (decision: IngestionResult): boolean =>
  decision.isListingOnly !== true &&
  decision.plainTextOutcome.type === "accepted" &&
  Boolean(decision.fulltext?.trim());

export const provedSuccessorOf = (
  { state }: OrderedDocumentHold,
  successor: IngestionResult | undefined,
): IngestionResult | undefined =>
  state.marker.consecutiveCycles >= UNAVAILABLE_CYCLES_BEFORE_MARKING &&
  successor !== undefined &&
  successor.sourceDocumentId !== undefined &&
  successor.sourceDocumentId !== state.documentId &&
  hasFullyReadDocument(successor)
    ? successor
    : undefined;

export type DocumentSuccessor<Row> = { row: Row; nextCursor: string };

/** Probe one next listing position and read at most that position's document. */
export const probeOrderedDocument = async <Row>({
  hold,
  locate,
  read,
}: {
  hold: OrderedDocumentHold;
  locate: () => Promise<
    Result<DocumentSuccessor<Row> | undefined, AdapterFetchError>
  >;
  read: (
    row: Row,
  ) => Promise<Result<IngestionResult | undefined, AdapterFetchError>>;
}): Promise<{ hold: OrderedDocumentHold; nextCursor?: string }> => {
  const probed = { ...hold, state: { ...hold.state, probeAttempted: true } };
  const located = await locate();
  if (located.isErr()) {
    return { hold: { ...probed, probeFailure: located.error } };
  }
  if (located.value === undefined) {
    return { hold: probed };
  }
  const readResult = await read(located.value.row);
  if (readResult.isErr()) {
    return { hold: { ...probed, probeFailure: readResult.error } };
  }
  const successor = provedSuccessorOf(hold, readResult.value);
  if (successor === undefined) {
    return { hold: probed };
  }
  return {
    hold: { ...probed, successor },
    nextCursor: located.value.nextCursor,
  };
};
