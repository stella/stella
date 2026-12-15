import { panic } from "better-result";
import * as v from "valibot";

import {
  type CaseLawSearchPaginationOutcome,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
} from "@stll/api-contract/search";

import { projectionBranch } from "../chat/projection-fields";

/**
 * What a model does about a scan that stopped: no cursor reaches the rest.
 * Worded as the web's message for a stopped search, so both read the same;
 * the CLI states it from its generated contract.
 */
export const SEARCH_STOPPED_HINT =
  "The search stopped before it finished, so there may be results it did not reach. Try a narrower search.";

/** What a model does about an empty page: read on before answering from it. */
const EMPTY_PAGE_HINT =
  "No hit was found in the part read so far; the search has not finished, so this does not mean there are none. Repeat the call with nextCursor as cursor, or narrow the search.";

type ToolSearchOutcome =
  | CaseLawSearchPaginationOutcome
  | typeof SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET;

/** A search outcome as a tool answers it: an unfinished scan says what to do. */
export const toolSearchOutcome = (outcome: ToolSearchOutcome) => {
  if (outcome.type === SEARCH_PAGINATION_COMPLETE.type) {
    return outcome;
  }
  switch (outcome.reason) {
    case SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason:
      return { ...outcome, hint: SEARCH_STOPPED_HINT };
    case SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.reason:
      return { ...outcome, hint: EMPTY_PAGE_HINT };
    case SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason:
    case SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET.reason:
    case SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET.reason:
      return outcome;
    default:
      outcome satisfies never;
      return panic("Unhandled search outcome");
  }
};

export const SEARCH_PAGINATION_OUTCOME_SCHEMA = v.union([
  projectionBranch(
    v.strictObject({ type: v.literal(SEARCH_PAGINATION_COMPLETE.type) }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.literal(SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.type),
      reason: v.literal(SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason),
    }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.literal(SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.type),
      reason: v.literal(SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason),
      hint: v.string(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.literal(SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.type),
      reason: v.literal(SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.reason),
      hint: v.string(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.literal(SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET.type),
      reason: v.literal(SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET.reason),
    }),
  ),
  // Partial matches were due and unread: `nextCursor` runs the phrasing again.
  projectionBranch(
    v.strictObject({
      type: v.literal(SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET.type),
      reason: v.literal(
        SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET.reason,
      ),
    }),
  ),
]);
