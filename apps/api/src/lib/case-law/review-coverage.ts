// parser-output-unchanged: [case-law-reviews] Name the jurisdictions the existing extractor already reads.
/**
 * Jurisdictions whose appeal reviews ingestion extracts. A decision from any
 * other jurisdiction answers `not_read`, never an empty review list.
 */
export const REVIEW_EXTRACTION_COUNTRIES = ["CZE"] as const;

export type ReviewExtractionCountry =
  (typeof REVIEW_EXTRACTION_COUNTRIES)[number];

export const readsDecisionReviews = (
  country: string,
): country is ReviewExtractionCountry =>
  REVIEW_EXTRACTION_COUNTRIES.some((reviewed) => reviewed === country);
