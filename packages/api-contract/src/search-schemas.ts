import * as v from "valibot";

import {
  type CaseLawSearchPaginationOutcome,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
  type SearchPageReach,
  type SearchPaginationOutcome,
  type ToolSearchPaginationOutcome,
} from "./search";

// A page's end parsed off the wire has the contract's own types, so every
// reader of a parsed page sees the contract's declarations, not a copy.

const searchPaginationOutcomeUnion = v.union([
  v.object({ type: v.literal(SEARCH_PAGINATION_COMPLETE.type) }),
  v.object({
    type: v.literal(SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.type),
    reason: v.literal(SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason),
  }),
  v.object({
    type: v.literal(SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.type),
    reason: v.literal(SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason),
  }),
  v.object({
    type: v.literal(SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.type),
    reason: v.literal(SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.reason),
  }),
]);

const caseLawSearchPaginationOutcomeUnion = v.union([
  searchPaginationOutcomeUnion,
  v.object({
    type: v.literal(SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET.type),
    reason: v.literal(
      SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET.reason,
    ),
  }),
]);

const toolSearchPaginationOutcomeUnion = v.union([
  caseLawSearchPaginationOutcomeUnion,
  v.object({
    type: v.literal(SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET.type),
    reason: v.literal(SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET.reason),
  }),
]);

const searchPageReachUnion = v.union([
  v.literal(SEARCH_PAGE_REACH.REACHED),
  v.literal(SEARCH_PAGE_REACH.SCAN_BUDGET),
]);

/** Whether two types hold exactly the same values. */
type SameValues<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

// Each schema parses exactly the type it is named by: a member added to
// either side alone fails here.
true satisfies SameValues<
  v.InferOutput<typeof searchPaginationOutcomeUnion>,
  SearchPaginationOutcome
>;
true satisfies SameValues<
  v.InferOutput<typeof caseLawSearchPaginationOutcomeUnion>,
  CaseLawSearchPaginationOutcome
>;
true satisfies SameValues<
  v.InferOutput<typeof toolSearchPaginationOutcomeUnion>,
  ToolSearchPaginationOutcome
>;
true satisfies SameValues<
  v.InferOutput<typeof searchPageReachUnion>,
  SearchPageReach
>;

/** How an HTTP search page ended. */
export const SEARCH_PAGINATION_OUTCOME_SCHEMA: v.GenericSchema<SearchPaginationOutcome> =
  searchPaginationOutcomeUnion;

/** How a case-law search page ended, partial matches included. */
export const CASE_LAW_SEARCH_PAGINATION_OUTCOME_SCHEMA: v.GenericSchema<CaseLawSearchPaginationOutcome> =
  caseLawSearchPaginationOutcomeUnion;

/** How a search page an agent tool answered ended, its time budget included. */
export const TOOL_SEARCH_PAGINATION_OUTCOME_SCHEMA: v.GenericSchema<ToolSearchPaginationOutcome> =
  toolSearchPaginationOutcomeUnion;

/** Whether a page addressed by offset was placed. */
export const SEARCH_PAGE_REACH_SCHEMA: v.GenericSchema<SearchPageReach> =
  searchPageReachUnion;
