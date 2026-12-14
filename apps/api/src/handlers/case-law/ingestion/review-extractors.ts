// parser-output-unchanged: [case-law-reviews] Register the existing Czech planner without changing its inputs.
import { panic } from "better-result";

import { decisionDocketGrammarForJurisdiction } from "@stll/api-contract/decision-docket-grammar";
import { readDecisionDocketReference } from "@stll/api-contract/decision-docket-reference";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import { decisionCitationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { planCzechAppealReviews } from "@/api/handlers/case-law/ingestion/cz-appeal-reviews";
import { CASE_LAW_REVIEW_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/review-outcomes";
import {
  readsDecisionReviews,
  type ReviewExtractionCountry,
} from "@/api/lib/case-law/review-coverage";

/** Null preserves existing edges when an observation supplies no new evidence. */
type PlanDecisionReviewsOptions = {
  country: string;
  sections: readonly DecisionSection[];
  metadata: Record<string, unknown>;
};

const planCzechReviews = ({
  sections,
  metadata,
}: PlanDecisionReviewsOptions) => {
  const header = sections
    .filter((section) => section.type === "header")
    .map((section) => section.text)
    .join("\n");
  const publisherReviews = metadata["publisherReviews"];
  if (
    header.length === 0 &&
    (publisherReviews === undefined ||
      (Array.isArray(publisherReviews) && publisherReviews.length === 0))
  ) {
    return null;
  }
  const holding = sections
    .filter((section) => section.type === "ruling")
    .map((section) => section.text);
  return planCzechAppealReviews({ header, holding, metadata }).map((review) => {
    const reference = readDecisionDocketReference(review.reviewedCaseNumber, {
      grammar: decisionDocketGrammarForJurisdiction("CZE"),
    });
    if (reference === null) {
      return panic(
        "Czech appeal extraction produced an invalid reviewed docket",
      );
    }
    // A docket the grammar read always has a key; the bound helper is the
    // one every citation_key writer uses.
    const reviewedCitationKey =
      decisionCitationKeyOf({
        caseNumber: reference.family.formatted,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      }) ?? panic("A parsed Czech reviewed docket has no citation key");
    return {
      ...review,
      reviewedCitationKey,
      reviewedDocketFamilyKey: reference.family.canonical,
      reviewedSheetNumber:
        reference.selector.kind === "sheet" ? reference.selector.value : null,
      parserVersion: CASE_LAW_REVIEW_EXTRACTION_VERSION,
    };
  });
};

const extractors = { CZE: planCzechReviews } as const satisfies Record<
  ReviewExtractionCountry,
  typeof planCzechReviews
>;

export const planDecisionReviews = (options: PlanDecisionReviewsOptions) =>
  readsDecisionReviews(options.country)
    ? extractors[options.country](options)
    : null;
