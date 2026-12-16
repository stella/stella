import type { CaseLawIncompleteAnswerEvent } from "@stll/api-contract/case-law-answer-completeness";
import {
  caseLawPageOutcome,
  type CaseLawPagePhases,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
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
 * Counts a search page's stops, whichever phase met them, under three
 * reasons: one ends a cursor chain, one a request, and one leaves an empty
 * page whose cursor reads on. A skipped partial pass is counted where it is
 * skipped.
 */
export const reportCaseLawSearchStops = (phases: CaseLawPagePhases): void => {
  const outcome = caseLawPageOutcome(phases);
  const reason =
    outcome.type === SEARCH_PAGINATION_COMPLETE.type ? null : outcome.reason;
  reportCaseLawIncompleteAnswer({
    surface: "search",
    reason: "pagination_truncated",
    count:
      reason === SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET.reason ? 1 : 0,
  });
  reportCaseLawIncompleteAnswer({
    surface: "search",
    reason: "scan_budget_spent",
    count: reason === SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason ? 1 : 0,
  });
  reportCaseLawIncompleteAnswer({
    surface: "search",
    reason: "empty_page_continued",
    count: reason === SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.reason ? 1 : 0,
  });
};
