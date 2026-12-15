import * as v from "valibot";

import {
  type CaseLawSearchPaginationOutcome,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
} from "@stll/api-contract/search";

import { projectionBranch } from "../chat/projection-fields";

/** What a model does about a scan that stopped: nothing it can page reads on. */
const SCAN_BUDGET_HINT =
  "The search stopped before it read every match and no cursor reaches the rest. Narrow the search.";

type ToolSearchOutcome =
  | CaseLawSearchPaginationOutcome
  | typeof SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET;

/** A search outcome as a tool answers it: a stopped scan says what to do. */
export const toolSearchOutcome = (outcome: ToolSearchOutcome) => {
  if (outcome.type === SEARCH_PAGINATION_COMPLETE.type) {
    return outcome;
  }
  return outcome.reason === SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason
    ? { ...outcome, hint: SCAN_BUDGET_HINT }
    : outcome;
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
