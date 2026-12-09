/**
 * Closed vocabularies of the host reopen queue, kept apart from the queue's
 * owner so the schema can declare its CHECKs from them without importing the
 * module that reads the schema.
 */

/** Why a host's resolved citations are decided again. */
export const CITATION_HOST_REOPEN_REASONS = [
  "identifier-withdrawn",
  "identity-moved",
  "supplement-absorbed",
  "date-repaired",
] as const;
export type CitationHostReopenReason =
  (typeof CITATION_HOST_REOPEN_REASONS)[number];

/**
 * How a drain step for one host last failed. A refused graph lock, a lost
 * lock wait (its timeout or a deadlock) or a run the load governor holds back
 * is not a failure: the page rolled back whole, and counts no attempt.
 */
export const CITATION_HOST_REOPEN_FAILURES = [
  "statement-timeout",
  "unexpected",
] as const;
export type CitationHostReopenFailure =
  (typeof CITATION_HOST_REOPEN_FAILURES)[number];
