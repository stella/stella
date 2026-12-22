/**
 * The closed vocabularies the citation graph is read in.
 *
 * Here rather than beside the queries because a projection declares them too,
 * and shared API lib code may not import a handler slice.
 * `citation-vocabulary.test.ts` holds the treatment list and the polarity
 * domain to each other in both directions, so neither can move alone.
 */

import type { ConstantMap } from "../constant-map";

/**
 * One side of the citation graph, seen from a decision: the decisions it
 * cites (`outgoing`) or the decisions that cite it (`incoming`). Citing is
 * not relying: the graph carries the citations that distinguish, reject or
 * depart from the cited decision alongside the ones that follow it, so only
 * `CITATION_TREATMENTS` says how a court used what it cited.
 */
export const CITATION_DIRECTIONS = ["incoming", "outgoing"] as const;
export type CitationDirection = (typeof CITATION_DIRECTIONS)[number];

/**
 * The same two sides as a reader asks for them. The graph's own vocabulary is
 * incoming/outgoing; the rename happens in `GRAPH_DIRECTION`, once, and every
 * agent-facing surface reads these names.
 */
export const CITATION_READ_DIRECTIONS = ["cites", "cited_by"] as const;
export type CitationReadDirection = (typeof CITATION_READ_DIRECTIONS)[number];

export const GRAPH_DIRECTION = {
  cites: "outgoing",
  cited_by: "incoming",
} as const satisfies Record<CitationReadDirection, CitationDirection>;

/**
 * How the citing text treats the cited decision, as the display reads it.
 *
 * `unclassified` folds a row the classifier never reached (`null`) together
 * with one it reached and could not answer (`unknown`): neither is a reading
 * of the text, so neither may pose as one. Every other stored polarity is a
 * reading and passes through by name, including `mixed`, which is the one the
 * pipeline derives: the citing decision departed from the cited one at one
 * mention and relied on it at another.
 */
export const CITATION_TREATMENTS = [
  "negative",
  "neutral",
  "positive",
  "supportive",
  "mixed",
  "unclassified",
] as const;
export type CitationTreatment = (typeof CITATION_TREATMENTS)[number];

// parser-output-unchanged: [case-law-citations] occurringTreatments filters recorded counts for display after extraction.
/** Only the treatments that occur, in the vocabulary's order. */
export const occurringTreatments = (
  counts: Readonly<Record<CitationTreatment, number>>,
): Partial<Record<CitationTreatment, number>> =>
  Object.fromEntries(
    CITATION_TREATMENTS.flatMap((treatment) =>
      counts[treatment] > 0 ? [[treatment, counts[treatment]] as const] : [],
    ),
  );

/** The classifier tier or review that owns the stored polarity. */
export const CITATION_POLARITY_SOURCES = [
  "rule",
  "system-one",
  "llm",
  "review",
] as const;
export type CitationPolaritySource = (typeof CITATION_POLARITY_SOURCES)[number];

/** The opinion the citing text explicitly identifies; absence is not majority. */
export const CITED_PARTS = [
  "majority",
  "dissent",
  "concurrence",
  "not-stated",
] as const;
export const CITED_PART = {
  MAJORITY: CITED_PARTS[0],
  DISSENT: CITED_PARTS[1],
  CONCURRENCE: CITED_PARTS[2],
  NOT_STATED: CITED_PARTS[3],
} as const satisfies ConstantMap<CitedPart>;
export type CitedPart = (typeof CITED_PARTS)[number];

// parser-output-unchanged: [case-law-citations] adds the served cited-part vocabulary read at answer time; the stored part is unchanged.
/** The stored part, or that nobody looked for one in the citing text. */
export const SERVED_CITED_PARTS = [...CITED_PARTS, "not-checked"] as const;
export type ServedCitedPart = (typeof SERVED_CITED_PARTS)[number];
