// parser-output-unchanged: One more identity reason is named; only the source that returns it uses it, and parsed documents stay unchanged.
// parser-output-unchanged: The crawl consumes a transient identity reason. Listing metadata and parsed documents stay unchanged.
// parser-output-unchanged: Identity run planning partitions existing decisions after parsing and adds only crawl bookkeeping.
// parser-output-unchanged: names why a listed item was not built; parsed decisions are unchanged.
import { panic, TaggedError } from "better-result";

import { declareFailureClass } from "@stll/errors";

import { AdapterFetchError } from "./adapter-fetch-error";
import type { IngestionResult } from "./ingestion-types";

/** Why an adapter could not produce a listed item. */
export const ITEM_BUILD_FAILURE_KIND = {
  IDENTITY_UNPROVED: "identity_unproved",
  /** Built and refused; its typed rejected input is in the page's `decisions`. */
  REFUSED_TYPED: "refused_typed",
  /**
   * The item's own read failed and nothing keys it, so the page holds no row
   * for it. A listed item with an identity is never this: its failed read is
   * an unread listed item, stored listing-only and retried.
   */
  READ_FAILED: "read_failed",
  /** The listing member is not a shape the adapter reads. */
  LISTING_INVALID: "listing_invalid",
  /** The listing member states no identity the adapter keys a decision on. */
  UNKEYABLE: "unkeyable",
  /** The build failed after the read; the page holds no row for it. */
  BUILD_FAILED: "build_failed",
} as const;

export type ItemBuildFailureKind =
  (typeof ITEM_BUILD_FAILURE_KIND)[keyof typeof ITEM_BUILD_FAILURE_KIND];

/**
 * The reconciliation slices, first to last in walk order, whose walk lists an
 * item again. A page that passes an unread item it cannot name marks them
 * owed, so a walk that reads them whole recovers it.
 */
export type ReconciliationSliceBounds = {
  readonly fromSlice: string;
  readonly toSlice: string;
};

/**
 * The source's next walk window: the slices near the tip its next walk lists.
 * What an unread item that names no slice of its own marks owed, so a page
 * never passes an item nothing recovers.
 */
export const WALK_WINDOW_REWALK = "walk_window";

/** What recovers an unread item once its page passes it. */
export type ItemRewalk = ReconciliationSliceBounds | typeof WALK_WINDOW_REWALK;

/**
 * One listed item a page did not produce, and why.
 *
 * `reference` is the publisher's own name for the item (a document id or a
 * docket) for the operator who reads the record, or null when the listing
 * member states none.
 */
export type ItemBuildFailure =
  | {
      kind: typeof ITEM_BUILD_FAILURE_KIND.IDENTITY_UNPROVED;
      reference: string;
      rewalk: ReconciliationSliceBounds;
      reason: IdentityFailure["reason"];
    }
  | {
      kind: typeof ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED;
      reference: string | null;
    }
  | {
      kind: typeof ITEM_BUILD_FAILURE_KIND.READ_FAILED;
      reference: string | null;
      /** The publisher's answer, or null when none arrived. */
      httpStatus: number | null;
      /**
       * What recovers the item once its page passes it: its own slices, or
       * the source's next walk window where nothing the item states names one.
       */
      rewalk: ItemRewalk;
    }
  | {
      kind: typeof ITEM_BUILD_FAILURE_KIND.LISTING_INVALID;
      reference: string | null;
    }
  | {
      kind: typeof ITEM_BUILD_FAILURE_KIND.UNKEYABLE;
      reference: string | null;
    }
  | {
      kind: typeof ITEM_BUILD_FAILURE_KIND.BUILD_FAILED;
      reference: string | null;
    };

type ListingItemErrorKind =
  | typeof ITEM_BUILD_FAILURE_KIND.LISTING_INVALID
  | typeof ITEM_BUILD_FAILURE_KIND.UNKEYABLE;

/**
 * A listing member the adapter cannot ingest. Nothing was fetched for it, so
 * it is never graded as a publisher outage: the publisher answered, and the
 * row it listed is unusable as stated.
 */
export class ListingItemError extends TaggedError("ListingItemError")<{
  message: string;
  adapterKey: string;
  kind: ListingItemErrorKind;
}> {
  static {
    declareFailureClass(this, "publisher_record_unusable");
  }
}

/**
 * The record for an item whose build failed with `error`. `rewalk` names the
 * slices that list the item again, should the failure be its read.
 */
export const itemBuildFailureOf = (
  error: unknown,
  reference: string | null,
  rewalk: ItemRewalk,
): ItemBuildFailure => {
  if (error instanceof ListingItemError) {
    return { kind: error.kind, reference };
  }
  if (error instanceof AdapterFetchError) {
    return {
      kind: ITEM_BUILD_FAILURE_KIND.READ_FAILED,
      reference,
      httpStatus: error.httpStatus ?? null,
      rewalk,
    };
  }
  return { kind: ITEM_BUILD_FAILURE_KIND.BUILD_FAILED, reference };
};

export const DETAIL_IDENTITY = {
  MISSING: "detail-identity-missing",
  MISMATCH: "detail-identity-mismatch",
  UNREADABLE_DOCKET: "detail-unreadable-docket",
} as const;

export type IdentityFailure = {
  reason: (typeof DETAIL_IDENTITY)[keyof typeof DETAIL_IDENTITY];
  slice: string;
};

// A symbol survives assembly spreads but stays out of serialized parser output.
const unverifiedIdentity = Symbol("unverifiedIdentity");

export const unverifiedListing = (
  sourceDocumentId: string,
  reason: IdentityFailure["reason"],
) => {
  if (!sourceDocumentId) {
    return panic("An identity refusal requires a keyed listing");
  }
  return {
    fields: {
      sourceDocumentId,
      isListingOnly: true,
      [unverifiedIdentity]: reason,
    },
    metadata: { detailStatus: reason },
  } as const;
};

type AdapterDecision =
  | IngestionResult
  | (IngestionResult & ReturnType<typeof unverifiedListing>["fields"]);

/** Keep the listing in publisher order, including the slice that can recover it. */
export const crawlDecision = (
  decision: AdapterDecision,
  slice: string,
): IngestionResult => {
  if (!(unverifiedIdentity in decision)) {
    return decision;
  }
  const { [unverifiedIdentity]: reason, ...listing } = decision;
  return { ...listing, identityFailure: { reason, slice } };
};

const IDENTITY_RUN_LIMIT = 10;

/** A caught-up source can revisit the same page on every walk. Only
 * consecutive refusals observed together can establish a source stop. */
export const planIdentityFailures = (decisions: IngestionResult[]) => {
  if (!decisions.some((decision) => decision.identityFailure)) {
    return { stop: false, ready: decisions, held: [], unsettled: [] };
  }
  let run = 0;
  let stop = false;
  const ready: IngestionResult[] = [];
  const held: IngestionResult[] = [];
  const unsettled: ItemBuildFailure[] = [];
  for (const decision of decisions) {
    const failure = decision.identityFailure;
    if (!failure) {
      if (
        !decision.isListingOnly &&
        decision.plainTextOutcome.type === "accepted"
      ) {
        run = 0;
      }
      ready.push(decision);
      continue;
    }
    run++;
    stop ||= run >= IDENTITY_RUN_LIMIT;
    held.push(decision);
    unsettled.push({
      kind: ITEM_BUILD_FAILURE_KIND.IDENTITY_UNPROVED,
      reference:
        decision.sourceDocumentId ?? panic("Missing refused listing identity"),
      reason: failure.reason,
      rewalk: { fromSlice: failure.slice, toSlice: failure.slice },
    });
  }
  return { stop, ready, held, unsettled };
};
