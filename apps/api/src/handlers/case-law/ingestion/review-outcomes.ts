/**
 * The version of the appeal review stream. `scripts/check-parser-versions.ts`
 * requires it to rise whenever the review producer's closure changes.
 */
export const CASE_LAW_REVIEW_EXTRACTION_VERSION = 5;

/**
 * The version each jurisdiction's rows are stamped with: the stream version
 * at which that extractor's output last changed. A stream bump moves only the
 * extractors whose output changes, so rows another extractor read keep their
 * stamp. No entry exceeds the stream version and the newest equals it.
 */
export const REVIEW_EXTRACTION_VERSIONS: Readonly<
  Record<"CZE" | "EU", number>
> = {
  CZE: 4,
  EU: 5,
};
