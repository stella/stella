import { EU_ECLI_COURT_REGISTRY } from "@stll/api-contract/case-law-courts";

/**
 * Jurisdictions whose appeal reviews ingestion extracts, and what a decision
 * no review links to may say once the jurisdiction's coverage is ready: a
 * Czech court register search found none, while an EU ruling only has no
 * appeal in the Court's own data. A decision from any other jurisdiction, or
 * one whose coverage is pending, answers `not_read`, never an empty list.
 */
const REVIEW_COVERAGE = {
  CZE: { coverage: "ready", empty: "none_found" },
  // Enable negative answers only after replay and reviewer coverage verification.
  EU: { coverage: "pending", empty: "none_recorded" },
} as const;

export type ReviewExtractionCountry = keyof typeof REVIEW_COVERAGE;

export const readsDecisionReviews = (
  country: string,
): country is ReviewExtractionCountry =>
  Object.hasOwn(REVIEW_COVERAGE, country);

/**
 * Courts no appeal lies against, by the court a ruling names, never by its
 * jurisdiction: the Court of Justice, whose rulings are final, while the
 * General Court's are open to appeal before it.
 */
const COURTS_OF_LAST_INSTANCE: ReadonlySet<string> = new Set([
  EU_ECLI_COURT_REGISTRY.C.name,
]);

/**
 * What a decision no review links to may say: nothing about appeals when no
 * appeal lies against its court; else the negative answer its jurisdiction
 * permits, or null while it permits none.
 */
export const emptyReviewAnswerOf = ({
  country,
  court,
}: {
  country: string;
  court: string;
}):
  | "not_applicable"
  | (typeof REVIEW_COVERAGE)[ReviewExtractionCountry]["empty"]
  | null => {
  if (COURTS_OF_LAST_INSTANCE.has(court)) {
    return "not_applicable";
  }
  return readsDecisionReviews(country) &&
    REVIEW_COVERAGE[country].coverage === "ready"
    ? REVIEW_COVERAGE[country].empty
    : null;
};
