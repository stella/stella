/** A live graph can establish recorded links, never their absence. */
export const CITATION_TRACKINGS = ["partly_tracked", "not_tracked"] as const;
export type CitationTracking = (typeof CITATION_TRACKINGS)[number];

export const citationTracking = <Citing>(
  citing: readonly Citing[],
  isRead: (citing: Citing) => boolean,
): CitationTracking => (citing.some(isRead) ? "partly_tracked" : "not_tracked");

/** Only a positive lower bound is informative to a reader. */
export const trackedCitationCount = (count: number): number | null =>
  count > 0 ? count : null;
