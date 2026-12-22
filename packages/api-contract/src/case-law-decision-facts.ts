/**
 * The publisher metadata keys the decision reader prints as facts, single
 * values before lists. The decision read bounds publisher metadata and keeps
 * these keys ahead of the rest, so a fact the reader prints is never cut in
 * favour of one it does not.
 */
export const DECISION_FACT_METADATA_KEYS = [
  "precedentialStatus",
  "subjectOfProceeding",
  "legalArea",
  "legalAreas",
  "keywords",
] as const;

export type DecisionFactMetadataKey =
  (typeof DECISION_FACT_METADATA_KEYS)[number];
