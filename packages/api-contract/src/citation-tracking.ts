/**
 * How far the documents that could cite something are read for their
 * citations: all of them, some, or none. Only `tracked` supports reading an
 * empty list, or a count of zero, as no citation.
 */
export const CITATION_TRACKINGS = [
  "tracked",
  "partly_tracked",
  "not_tracked",
] as const;
export type CitationTracking = (typeof CITATION_TRACKINGS)[number];

export const citationTracking = <Citing>(
  citing: readonly Citing[],
  isRead: (citing: Citing) => boolean,
): CitationTracking => {
  const read = citing.filter(isRead).length;
  if (read === 0) {
    return "not_tracked";
  }
  return read === citing.length ? "tracked" : "partly_tracked";
};

/** The count a reader may be told: null where a zero would not be one. */
export const trackedCitationCount = (
  count: number,
  tracking: CitationTracking,
): number | null => (count === 0 && tracking !== "tracked" ? null : count);
