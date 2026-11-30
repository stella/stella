import type { ConstantMap } from "@/api/lib/constant-map";

/**
 * The state whose court a citation names, as the citing sentence marks it
 * beside the court ("Najvyššieho súdu Českej republiky", "Ústavního soudu
 * SR", "Nejvyššího soudu ČSSR"). Read by `detectCitationCourtState`.
 *
 * - `CZE`, `SVK`: the Czech Republic and the Slovak Republic.
 * - `CSK`: Czechoslovakia (ČSR, ČSSR, ČSFR), a state that ended on
 *   1992-12-31; its courts' decisions are read against the corpus that holds
 *   them (`CITATION_COURT_STATE_HOLDINGS`).
 *
 * Closed and persisted, so a CHECK constraint mirrors it in the schema.
 */
export const CITATION_COURT_STATES = ["CZE", "SVK", "CSK"] as const;

export type CitationCourtState = (typeof CITATION_COURT_STATES)[number];

export const CITATION_COURT_STATE = {
  CZE: "CZE",
  SVK: "SVK",
  CSK: "CSK",
} as const satisfies ConstantMap<CitationCourtState>;
