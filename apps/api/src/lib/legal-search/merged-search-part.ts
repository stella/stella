import { panic } from "better-result";
import * as v from "valibot";

import {
  type CaseLawSearchPaginationOutcome,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  type SearchPageReach,
  type SearchScanTruncation,
} from "@stll/api-contract/search";

/**
 * Where one part of a merged search (a phrasing, a country) stands between
 * the merged answer's pages. A part a budget stopped is not asked again, but
 * unlike one that ended it keeps its stop, so no later page of the merged
 * answer reads as complete.
 */
export type MergedSearchPart =
  /** Not asked yet, or its first page runs again. */
  | { type: "first" }
  | { type: "continues"; cursor: string }
  /** Its results ended on an earlier page. */
  | { type: "ended" }
  /** A budget stopped it on an earlier page with results possibly left. */
  | { type: "stopped"; outcome: SearchScanTruncation };

const STOPPED_OUTCOMES = {
  [SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason]:
    SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  [SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason]:
    SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
} as const satisfies Record<
  SearchScanTruncation["reason"],
  SearchScanTruncation
>;

/** A first page in the wire form: never an engine cursor, which is never empty. */
const FIRST_PAGE_WIRE = "";

/**
 * A part as a merged cursor carries it: a string continues it (empty: its
 * first page), `null` ended it, and `{ stopped }` names the budget that
 * stopped it.
 */
export const mergedSearchPartWireSchema = v.union([
  v.string(),
  v.null(),
  v.strictObject({
    stopped: v.picklist([
      SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason,
      SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason,
    ]),
  }),
]);

export type MergedSearchPartWire = v.InferOutput<
  typeof mergedSearchPartWireSchema
>;

export const mergedSearchPartWire = (
  part: MergedSearchPart,
): MergedSearchPartWire => {
  switch (part.type) {
    case "first":
      return FIRST_PAGE_WIRE;
    case "continues":
      return part.cursor;
    case "ended":
      return null;
    case "stopped":
      return { stopped: part.outcome.reason };
    default:
      part satisfies never;
      return panic("Unhandled merged search part");
  }
};

/** A part read back from its wire form; absent is a part not asked yet. */
export const mergedSearchPartFromWire = (
  wire: MergedSearchPartWire | undefined,
): MergedSearchPart => {
  if (wire === undefined || wire === FIRST_PAGE_WIRE) {
    return { type: "first" };
  }
  if (wire === null) {
    return { type: "ended" };
  }
  return typeof wire === "string"
    ? { type: "continues", cursor: wire }
    : { type: "stopped", outcome: STOPPED_OUTCOMES[wire.stopped] };
};

/** A part read from untrusted JSON, or null when it is not one. */
export const readMergedSearchPart = (
  value: unknown,
): MergedSearchPart | null => {
  const read = v.safeParse(mergedSearchPartWireSchema, value);
  return read.success ? mergedSearchPartFromWire(read.output) : null;
};

/**
 * Where a part stands after the page it answered. Partial matches left
 * unread run its first page again (that phase runs on a first page only). A
 * page with no cursor ended the part when it read every match and reached
 * the page; otherwise a budget stopped it, and a scan that only fell short of
 * the page stopped on its scan budget.
 */
export const mergedSearchPartAfter = ({
  nextCursor,
  paginationOutcome,
  pageReach,
}: {
  nextCursor: string | null;
  paginationOutcome: CaseLawSearchPaginationOutcome;
  pageReach: SearchPageReach;
}): MergedSearchPart => {
  const continued =
    nextCursor === null
      ? null
      : ({ type: "continues", cursor: nextCursor } as const);
  switch (paginationOutcome.type) {
    case SEARCH_PAGINATION_COMPLETE.type:
      if (continued !== null) {
        return continued;
      }
      return pageReach === SEARCH_PAGE_REACH.REACHED
        ? { type: "ended" }
        : { type: "stopped", outcome: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET };
    case "truncated":
      switch (paginationOutcome.reason) {
        case SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET.reason:
          return { type: "first" };
        case SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason:
        case SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason:
          return continued ?? { type: "stopped", outcome: paginationOutcome };
        default:
          paginationOutcome satisfies never;
          return panic("Unhandled case-law pagination stop");
      }
    default:
      paginationOutcome satisfies never;
      return panic("Unhandled case-law pagination outcome");
  }
};

/** Whether any part can still answer a further page. */
export const mergedSearchContinues = (
  parts: readonly MergedSearchPart[],
): boolean =>
  parts.some(({ type }) => type === "first" || type === "continues");

/**
 * The outcome a part that is not asked again adds to the merged page:
 * complete for one that ended, its stop for one a budget stopped.
 */
export const settledPartOutcome = (
  part: Extract<MergedSearchPart, { type: "ended" | "stopped" }>,
): CaseLawSearchPaginationOutcome =>
  part.type === "ended" ? SEARCH_PAGINATION_COMPLETE : part.outcome;
