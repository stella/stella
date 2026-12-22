import { panic } from "better-result";
import * as v from "valibot";

import {
  type CaseLawSearchPaginationOutcome,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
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
  | { type: "stopped"; outcome: SearchBudgetStop };

/** A stop with no cursor left; an empty page always carries one. */
type SearchBudgetStop = Exclude<
  SearchScanTruncation,
  typeof SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE
>;

const STOPPED_OUTCOMES = {
  [SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason]:
    SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  [SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason]:
    SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
} as const satisfies Record<SearchBudgetStop["reason"], SearchBudgetStop>;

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

type AnsweredSearchPage = {
  nextCursor: string | null;
  paginationOutcome: CaseLawSearchPaginationOutcome;
  pageReach: SearchPageReach;
};

/**
 * What a page says of its results, read from its outcome and its reach
 * together. A page with no cursor that did not reach its slots stopped on
 * its scan budget even when its outcome reads complete, so the stop is
 * stated on that page itself, not only on later ones. Every reader of a
 * search page takes its outcome from here.
 */
export const answeredPageOutcome = ({
  nextCursor,
  paginationOutcome,
  pageReach,
}: AnsweredSearchPage): CaseLawSearchPaginationOutcome =>
  nextCursor === null &&
  paginationOutcome.type === SEARCH_PAGINATION_COMPLETE.type &&
  pageReach !== SEARCH_PAGE_REACH.REACHED
    ? SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET
    : paginationOutcome;

export type AnsweredSearchPart = {
  /** What the page says of the part's results; a stop never reads complete. */
  outcome: CaseLawSearchPaginationOutcome;
  /** Where the part stands for the merged answer's next page. */
  next: MergedSearchPart;
};

/**
 * A part after the page it answered. Partial matches left unread run its
 * first page again (that phase runs on a first page only); a cursor continues
 * it; with none, a complete outcome ended it and a stop keeps its outcome.
 */
export const answeredSearchPart = (
  page: AnsweredSearchPage,
): AnsweredSearchPart => {
  const outcome = answeredPageOutcome(page);
  const continued =
    page.nextCursor === null
      ? null
      : ({ type: "continues", cursor: page.nextCursor } as const);
  const next = ((): MergedSearchPart => {
    switch (outcome.type) {
      case SEARCH_PAGINATION_COMPLETE.type:
        return continued ?? { type: "ended" };
      case "truncated":
        switch (outcome.reason) {
          case SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET.reason:
            return { type: "first" };
          case SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason:
          case SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason:
            return continued ?? { type: "stopped", outcome };
          case SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.reason:
            return (
              continued ?? panic("An empty page answered without a cursor")
            );
          default:
            outcome satisfies never;
            return panic("Unhandled case-law pagination stop");
        }
      default:
        outcome satisfies never;
        return panic("Unhandled case-law pagination outcome");
    }
  })();
  return { outcome, next };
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
