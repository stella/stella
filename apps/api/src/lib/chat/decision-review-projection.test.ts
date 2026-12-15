import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  DECISION_REVIEW_BRANCHES,
  type DecisionReviews,
  decisionReviewsSchema,
  noDecisionReviewFound,
} from "@stll/api-contract/case-law-reviews";
import { misKeyedBranches } from "@stll/api-contract/keyed-variant";

import { projectionPayload } from "../projection-totality";
import { DECISION_REVIEWS_PROJECTION } from "./decision-review-projection";

test.each([
  { outcome: "upheld" as const, status: "upheld" as const },
  { outcome: "pending" as const, status: "under_review" as const },
])(
  "$outcome review evidence preserves public handles and qualifies missing links",
  ({ outcome, status }) => {
    const link = {
      reviewingDecisionId: "019dd78d-2e0c-7000-955a-63d713b246ba",
      reviewingCaseNumber: "7 As 32/2025-30",
      reviewingCourt: "Nejvyšší správní soud",
      reviewedDecisionId: "01a03050-4387-76b6-aae3-4b05db9a0238",
      reviewedCaseNumber: "25 A 20/2024-35",
      reviewedCourt: "Krajský soud v Ostravě",
      reviewedDecisionDate: "2025-01-16",
      outcome,
      source: "opening" as const,
      evidenceStatus: "opening_only" as const,
    };
    const evidence = {
      status,
      basis: "available_corpus" as const,
      reviewedBy: [link],
      reviews: [],
      reviewedByTruncated: false,
      reviewsTruncated: false,
    };
    expect(projectionPayload(DECISION_REVIEWS_PROJECTION, evidence)).toEqual(
      evidence,
    );
    expect(
      projectionPayload(DECISION_REVIEWS_PROJECTION, noDecisionReviewFound()),
    ).toMatchObject({
      status: "none_found",
      basis: "available_corpus",
      reason: "no_link_in_corpus",
    });
  },
);

test("every status the contract knows passes through the chat projection unchanged", () => {
  const link = {
    reviewingDecisionId: "019dd78d-2e0c-7000-955a-63d713b246ba",
    reviewingCaseNumber: "C-611/22 P",
    reviewingCourt: "Court of Justice",
    reviewedDecisionId: "01a03050-4387-76b6-aae3-4b05db9a0238",
    reviewedCaseNumber: "T-227/21",
    reviewedCourt: "General Court",
    reviewedDecisionDate: "2022-07-13",
    outcome: "set_aside_in_whole_or_part" as const,
    source: "metadata" as const,
    evidenceStatus: "metadata_only" as const,
  };
  const statuses = new Set(
    Object.values(DECISION_REVIEW_BRANCHES).flatMap(({ entries }) =>
      "options" in entries.status
        ? entries.status.options
        : [entries.status.literal],
    ),
  );
  expect(misKeyedBranches("status", DECISION_REVIEW_BRANCHES)).toEqual([]);
  expect(Object.keys(DECISION_REVIEW_BRANCHES).toSorted()).toEqual(
    [...statuses].toSorted(),
  );
  for (const [status, branch] of Object.entries(DECISION_REVIEW_BRANCHES)) {
    const value = v.parse(decisionReviewsSchema, {
      status,
      ...("reason" in branch.entries
        ? { reason: branch.entries.reason.literal }
        : {}),
      basis: "available_corpus",
      reviewedBy: [link],
      reviews: [link],
      reviewedByTruncated: false,
      reviewsTruncated: false,
    });
    expect(projectionPayload(DECISION_REVIEWS_PROJECTION, value)).toEqual(
      value,
    );
  }
});

test("chat carries actionable review coverage", () => {
  const unread = {
    status: "not_read",
    reason: "reviews_not_extracted_check_court_register",
    basis: "available_corpus",
    reviewedBy: [],
    reviews: [],
    reviewedByTruncated: false,
    reviewsTruncated: false,
  } satisfies DecisionReviews;
  expect(v.parse(DECISION_REVIEWS_PROJECTION, unread)).toEqual(unread);
});
