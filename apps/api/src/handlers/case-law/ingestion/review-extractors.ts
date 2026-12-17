import { panic } from "better-result";

import { decisionDocketGrammarForJurisdiction } from "@stll/api-contract/decision-docket-grammar";
import { readDecisionDocketReference } from "@stll/api-contract/decision-docket-reference";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import { decisionCitationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { planCzechAppealReviews } from "@/api/handlers/case-law/ingestion/cz-appeal-reviews";
import { planEuReviews } from "@/api/handlers/case-law/ingestion/eu-appeal-reviews";
import { REVIEW_EXTRACTION_VERSIONS } from "@/api/handlers/case-law/ingestion/review-outcomes";
import {
  readsDecisionReviews,
  type ReviewExtractionCountry,
} from "@/api/lib/case-law/review-coverage";
import { logger } from "@/api/lib/observability/logger";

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
      parserVersion: REVIEW_EXTRACTION_VERSIONS.CZE,
    };
  });
};

/**
 * An act whose CELEX number names no case supplies no evidence: its stored
 * links are kept as they are, and the refusal is logged with its reason.
 */
const planEuropeanReviews = ({ metadata }: PlanDecisionReviewsOptions) => {
  const planned = planEuReviews({ metadata });
  if (planned === null || Array.isArray(planned)) {
    return planned;
  }
  logger.warn("case_law.eu_review.celex_refused", {
    celex: String(metadata["celex"]),
    reason: planned.reason,
  });
  return null;
};

const extractors = {
  CZE: { plan: planCzechReviews, version: REVIEW_EXTRACTION_VERSIONS.CZE },
  EU: { plan: planEuropeanReviews, version: REVIEW_EXTRACTION_VERSIONS.EU },
} as const satisfies Record<ReviewExtractionCountry, unknown>;

/** The version a row read by this jurisdiction's extractor is stamped with. */
export const reviewExtractionVersionOf = (country: string): number =>
  readsDecisionReviews(country)
    ? extractors[country].version
    : panic("No review extractor reads this jurisdiction");

export const planDecisionReviews = (options: PlanDecisionReviewsOptions) =>
  readsDecisionReviews(options.country)
    ? extractors[options.country].plan(options)
    : null;
