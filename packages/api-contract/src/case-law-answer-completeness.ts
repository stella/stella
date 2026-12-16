export const CASE_LAW_ANSWER_SURFACE = {
  analysis: "analysis",
  research: "research",
  search: "search",
  ingestionLinking: "ingestion-linking",
} as const;

export type CaseLawAnswerSurface =
  (typeof CASE_LAW_ANSWER_SURFACE)[keyof typeof CASE_LAW_ANSWER_SURFACE];

export const CASE_LAW_INCOMPLETE_REASON = {
  "ingestion-linking": [
    "pending-link",
    "link-failed",
    "linked-at-stale-revision",
  ],
  analysis: ["deadline", "incomplete_output", "invalid_output"],
  research: [
    "cited_passage_unknown",
    "passage_budget",
    "passage_duplicate",
    "passage_invalid",
    "passage_truncated",
    "retrieved_passage_invalid",
  ],
  search: [
    "empty_page_continued",
    "facets_unavailable",
    "highlight_missing",
    "identity_row_dropped",
    "pagination_truncated",
    "rehydration_row_dropped",
    "relaxed_top_up_skipped",
    "scan_budget_spent",
    "snippet_missing",
    "term_decision_counts_skipped",
  ],
} as const satisfies Record<CaseLawAnswerSurface, readonly string[]>;

export type CaseLawIncompleteReason<TSurface extends CaseLawAnswerSurface> =
  (typeof CASE_LAW_INCOMPLETE_REASON)[TSurface][number];

export type CaseLawIncompleteAnswerEvent = {
  [TSurface in CaseLawAnswerSurface]: {
    surface: TSurface;
    reason: CaseLawIncompleteReason<TSurface>;
    count: number;
  };
}[CaseLawAnswerSurface];
