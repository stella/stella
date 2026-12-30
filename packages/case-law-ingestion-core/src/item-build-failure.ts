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
} as const;

export type IdentityFailure = {
  reason: (typeof DETAIL_IDENTITY)[keyof typeof DETAIL_IDENTITY];
  slice: string;
};

/** Keep the listing in publisher order, including the slice that can recover it. */
export const crawlDecision = (
  decision: IngestionResult,
  slice: string,
): IngestionResult => {
  const reason: unknown = decision.metadata["detailStatus"];
  if (
    reason !== DETAIL_IDENTITY.MISSING &&
    reason !== DETAIL_IDENTITY.MISMATCH
  ) {
    return decision;
  }
  if (!decision.isListingOnly || !decision.sourceDocumentId) {
    return panic("An identity refusal requires a keyed listing");
  }
  return { ...decision, identityFailure: { reason, slice } };
};

export const IDENTITY_TAIL_KEY = "detailIdentityTail";
const IDENTITY_RUN_LIMIT = 3;
// Findok collects ten files per page, the smaller of the two publishers' page sizes.
const UNVERIFIED_PAGE_MINIMUM = 10;

export const loadIdentityTail = (config: Record<string, unknown> | null) => {
  const stored = config?.[IDENTITY_TAIL_KEY];
  if (stored === undefined) {
    return 0;
  }
  if (
    typeof stored !== "number" ||
    !Number.isSafeInteger(stored) ||
    stored < 1 ||
    stored > IDENTITY_RUN_LIMIT
  ) {
    return panic("Invalid identity run at source checkpoint");
  }
  return stored;
};

/** Only an advanced page contributes to the next page's prefix. A replay
 * cannot extend its own run. Empty verification pages supply no evidence. */
export const planIdentityFailures = (
  decisions: IngestionResult[],
  prior: number,
) => {
  if (prior === 0 && !decisions.some((decision) => decision.identityFailure)) {
    return { stop: false, tail: 0, ready: decisions, held: [], unsettled: [] };
  }
  const pending = new Set<IngestionResult>();
  let run: IngestionResult[] = [];
  let crossed = false;
  let proven = false;
  let failures = 0;
  for (const decision of decisions) {
    if (decision.identityFailure) {
      failures++;
      run.push(decision);
      if (!proven && prior > 0 && prior + run.length >= IDENTITY_RUN_LIMIT) {
        crossed = true;
      }
      if (run.length === IDENTITY_RUN_LIMIT) {
        for (const member of run) {
          pending.add(member);
        }
      } else if (run.length > IDENTITY_RUN_LIMIT) {
        pending.add(decision);
      }
    } else if (
      !decision.isListingOnly &&
      decision.plainTextOutcome.type === "accepted"
    ) {
      proven = true;
      run = [];
    }
  }
  const stop =
    crossed ||
    (failures > 0 && decisions.length >= UNVERIFIED_PAGE_MINIMUM && !proven);
  const tail = Math.min(IDENTITY_RUN_LIMIT, run.length + (proven ? 0 : prior));
  const ready: IngestionResult[] = [];
  const held: IngestionResult[] = [];
  const unsettled: ItemBuildFailure[] = [];
  for (const decision of decisions) {
    const failure = decision.identityFailure;
    if (!failure || (!stop && !pending.has(decision))) {
      ready.push(decision);
      continue;
    }
    held.push(decision);
    unsettled.push({
      kind: ITEM_BUILD_FAILURE_KIND.IDENTITY_UNPROVED,
      reference:
        decision.sourceDocumentId ?? panic("Missing refused listing identity"),
      reason: failure.reason,
      rewalk: { fromSlice: failure.slice, toSlice: failure.slice },
    });
  }
  return { stop, tail, ready, held, unsettled };
};
