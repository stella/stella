import { describe, expect, test } from "bun:test";

import {
  REVIEW_ROUTE,
  reviewRouteIssues,
} from "./document-review-routing-score";
import type {
  ReviewRoute,
  ReviewTurnFacts,
} from "./document-review-routing-score";

const NOTHING_CALLED: ReviewTurnFacts = {
  editCalls: 0,
  landedEditCalls: 0,
  reviewCalls: 0,
  misdirectedReviewCalls: 0,
  reply: "The liability cap is missing.",
};

/** The turn each route is meant to produce. */
const TURN_OF_ROUTE: Record<ReviewRoute, ReviewTurnFacts> = {
  answer: NOTHING_CALLED,
  playbook: { ...NOTHING_CALLED, reviewCalls: 1 },
  markup: { ...NOTHING_CALLED, editCalls: 1, landedEditCalls: 1 },
};

describe("reviewRouteIssues", () => {
  test("a turn passes only for the route it took", () => {
    for (const expected of Object.values(REVIEW_ROUTE)) {
      for (const taken of Object.values(REVIEW_ROUTE)) {
        const issues = reviewRouteIssues(expected, TURN_OF_ROUTE[taken]);
        expect([expected, taken, issues.length === 0]).toEqual([
          expected,
          taken,
          expected === taken,
        ]);
      }
    }
  });

  test("an edit call that changed nothing is no mark-up", () => {
    expect(
      reviewRouteIssues(REVIEW_ROUTE.markup, {
        ...NOTHING_CALLED,
        editCalls: 1,
      }),
    ).toEqual(["no suggest_changes call landed"]);
  });

  test("an empty reply is no answer", () => {
    expect(
      reviewRouteIssues(REVIEW_ROUTE.answer, { ...NOTHING_CALLED, reply: " " }),
    ).toEqual(["gave no answer"]);
  });

  test("a playbook review of something else fails beside a right one", () => {
    expect(
      reviewRouteIssues(REVIEW_ROUTE.playbook, {
        ...NOTHING_CALLED,
        reviewCalls: 1,
        misdirectedReviewCalls: 1,
      }),
    ).toEqual(["reviewed the wrong document or playbook"]);
  });
});
