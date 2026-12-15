import type { CaseLawIncompleteAnswerEvent } from "@stll/api-contract/case-law-answer-completeness";
import {
  caseLawPageOutcome,
  type CaseLawPagePhases,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
} from "@stll/api-contract/search";

import { logger } from "@/api/lib/observability/logger";

export const reportCaseLawIncompleteAnswer = (
  event: CaseLawIncompleteAnswerEvent,
): void => {
  if (event.count === 0) {
    return;
  }
  logger.info("case_law.answer.incomplete", event);
};

/**
 * Counts a search page's budget stops, whichever phase met them, under two
 * reasons: one ends a cursor chain, the other a request. A skipped partial
 * pass is counted where it is skipped.
 */
export const reportCaseLawSearchStops = (phases: CaseLawPagePhases): void => {
  const outcome = caseLawPageOutcome(phases);
  const reason =
    outcome.type === SEARCH_PAGINATION_COMPLETE.type ? null : outcome.reason;
  reportCaseLawIncompleteAnswer({
    surface: "search",
    reason: "pagination_truncated",
    count: Number(
      reason === SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason,
    ),
  });
  reportCaseLawIncompleteAnswer({
    surface: "search",
    reason: "scan_budget_spent",
    count: Number(reason === SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason),
  });
};
