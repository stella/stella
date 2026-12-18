// parser-output-unchanged: names why a listed item was not built; parsed decisions are unchanged.
import { TaggedError } from "better-result";

import { declareFailureClass } from "@stll/errors";

import { AdapterFetchError } from "./adapter-fetch-error";

/** Why an adapter could not produce a listed item. */
export const ITEM_BUILD_FAILURE_KIND = {
  /** Built and refused; its typed rejected input is in the page's `decisions`. */
  REFUSED_TYPED: "refused_typed",
  /** The item's own read failed; the page holds no row for it. */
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
 * One listed item a page did not produce, and why.
 *
 * `reference` is the publisher's own name for the item (a document id or a
 * docket) for the operator who reads the record, or null when the listing
 * member states none.
 */
export type ItemBuildFailure =
  | {
      kind: typeof ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED;
      reference: string | null;
    }
  | {
      kind: typeof ITEM_BUILD_FAILURE_KIND.READ_FAILED;
      reference: string | null;
      /** The publisher's answer, or null when none arrived. */
      httpStatus: number | null;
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

/** The record for an item whose build failed with `error`. */
export const itemBuildFailureOf = (
  error: unknown,
  reference: string | null,
): ItemBuildFailure => {
  if (error instanceof ListingItemError) {
    return { kind: error.kind, reference };
  }
  if (error instanceof AdapterFetchError) {
    return {
      kind: ITEM_BUILD_FAILURE_KIND.READ_FAILED,
      reference,
      httpStatus: error.httpStatus ?? null,
    };
  }
  return { kind: ITEM_BUILD_FAILURE_KIND.BUILD_FAILED, reference };
};
