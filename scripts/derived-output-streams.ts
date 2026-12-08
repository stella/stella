/**
 * The outputs a decision write derives beyond its parsed fields. Each key
 * names one stream in the parser-output fixtures, the version owner that
 * stamps it, and the unchanged-output marker that waives its bump: a marker
 * claim on a key is proven when the stream it names derives identically at
 * base and head for every fixture.
 *
 * Dependency-free: the parser-version guard reads it before dependencies are
 * installed.
 */
export const DERIVED_OUTPUT_STREAM = {
  /** The citation rows a write stores for a decision's references. */
  CITATIONS: "case-law-citations",
  /** The appeal reviews a write records for a decision. */
  REVIEWS: "case-law-reviews",
} as const;

export type DerivedOutputStream =
  (typeof DERIVED_OUTPUT_STREAM)[keyof typeof DERIVED_OUTPUT_STREAM];

const STREAMS: readonly string[] = Object.values(DERIVED_OUTPUT_STREAM);

export const isDerivedOutputStream = (
  key: string,
): key is DerivedOutputStream => STREAMS.includes(key);
