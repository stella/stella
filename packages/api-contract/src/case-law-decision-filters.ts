import * as v from "valibot";

/**
 * The longest court a decision filter names, in UTF-8 bytes. A filter names a
 * court as the corpus stores it; the longest stored names are CourtListener's
 * `full_name`, at most 200 ASCII characters, and every other publisher's
 * court names are far shorter, in any script. A byte bound, not a character
 * one, keeps the parameter inside a query string's limit.
 */
export const CASE_LAW_COURT_FILTER_MAX_BYTES = 256;

/**
 * The longest decision type a filter names, in UTF-8 bytes: the 128
 * characters the column holds, as the ASCII and Latin type names publishers
 * state (`Rozsudek`, `Opinion`) spell them.
 */
export const CASE_LAW_DECISION_TYPE_FILTER_MAX_BYTES = 128;

/** A court a decision filter names, as the corpus stores it. */
export const caseLawCourtFilterSchema = v.pipe(
  v.string(),
  v.maxLength(512),
  v.maxBytes(CASE_LAW_COURT_FILTER_MAX_BYTES),
);

/** A decision type a filter names, as the publisher states it. */
export const caseLawDecisionTypeFilterSchema = v.pipe(
  v.string(),
  v.maxLength(128),
  v.maxBytes(CASE_LAW_DECISION_TYPE_FILTER_MAX_BYTES),
);
