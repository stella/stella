import { expect, test } from "bun:test";

import { EU_ECLI_COURT_REGISTRY } from "@stll/api-contract/case-law-courts";

import { emptyReviewAnswerOf } from "./review-coverage";

test("the court, never the jurisdiction, decides that nothing is said about appeals", () => {
  expect(
    [
      { country: "EU", court: EU_ECLI_COURT_REGISTRY.C.name },
      { country: "EU", court: EU_ECLI_COURT_REGISTRY.T.name },
      { country: "EU", court: "Civil Service Tribunal" },
      { country: "CZE", court: "Nejvyšší soud" },
      { country: "SVK", court: "Najvyšší súd Slovenskej republiky" },
    ].map(emptyReviewAnswerOf),
  ).toEqual([
    "not_applicable",
    // EU coverage is pending: a General Court ruling stays unread.
    null,
    null,
    "none_found",
    null,
  ]);
});
