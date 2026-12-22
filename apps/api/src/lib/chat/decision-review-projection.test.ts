import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  type DecisionReviews,
  decisionReviewsSchema,
  noDecisionReviewFound,
} from "@stll/api-contract/case-law-reviews";

import { projectionPayload } from "../projection-totality";
import { READ_CASE_LAW_CITATIONS_PROJECTION } from "./case-law-citation-projection";
import { DECISION_REVIEWS_PROJECTION } from "./decision-review-projection";
import { projectForChat } from "./projection-schema";
import { createChatRefRegistry } from "./ref-registry";

const decisionId = "01a03050-4387-76b6-aae3-4b05db9a0238";

const expectChatEvidence = (appealReviews: DecisionReviews) => {
  const payload = projectionPayload(READ_CASE_LAW_CITATIONS_PROJECTION, {
    appealReviews,
    decisionId,
    citations: [],
    direction: "cited_by",
    tracking: "partly_tracked",
    linkedOnlyByEcli: [],
    doctrineAvailability: "available",
    nextCursor: null,
  } satisfies v.InferInput<typeof READ_CASE_LAW_CITATIONS_PROJECTION>);
  const expected = structuredClone(payload);
  const result = projectForChat({
    payload,
    schema: READ_CASE_LAW_CITATIONS_PROJECTION,
    refRegistry: createChatRefRegistry(),
    dehydration: {
      args: { decision_id: decisionId, direction: payload.direction },
      resolvedMatterParams: {},
      resolvedEntityParams: {},
      dehydratedEntityRefs: new Map(),
      inputTargets: [],
    },
    source: "run-registry-tool",
    toolName: "read_case_law_citations",
  });
  expect(result).toEqual(Result.ok(expected));
};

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
      reviewedDecisionId: decisionId,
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
      reviews: [
        { ...link, reviewingDecisionId: decisionId, reviewedDecisionId: null },
      ],
      reviewedByTruncated: false,
      reviewsTruncated: false,
    };
    expectChatEvidence(evidence);

    const tooLong = `${decisionId}0`;
    for (const invalid of [
      { ...evidence, reviewedBy: [{ ...link, reviewingDecisionId: tooLong }] },
      { ...evidence, reviews: [{ ...link, reviewedDecisionId: tooLong }] },
    ]) {
      expect(v.safeParse(decisionReviewsSchema, invalid).success).toBe(false);
      expect(v.safeParse(DECISION_REVIEWS_PROJECTION, invalid).success).toBe(
        false,
      );
    }
  },
);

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
  expectChatEvidence(unread);
  expectChatEvidence(noDecisionReviewFound());
});
