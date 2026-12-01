import type { ConstantMap } from "@/api/lib/constant-map";

/**
 * The country whose court a citation names, as the citing sentence marks
 * it beside the court ("Najvyššieho súdu Českej republiky", "Ústavního
 * soudu SR", "Nejvyššího soudu ČSSR"). Read by `detectCitationCourtCountry`.
 *
 * - `CZE`, `SVK`: the Czech Republic and the Slovak Republic.
 * - `CSK` (ISO 3166-3): a court before 1993 marked with a Czechoslovak name.
 *   `ČSSR`, `ČSFR` and the full name are the common state; `ČSR` is the
 *   Czechoslovak Republic until 1960 and the Czech Socialist Republic from
 *   1969 to 1990. Both readings are courts whose decisions the Czech corpus
 *   holds before 1993 (`CITATION_COURT_COUNTRY_HOLDINGS`), so one value
 *   serves them.
 *
 * Closed and persisted, so a CHECK constraint mirrors it in the schema.
 */
export const CITATION_COURT_COUNTRIES = ["CZE", "SVK", "CSK"] as const;

export type CitationCourtCountry = (typeof CITATION_COURT_COUNTRIES)[number];

export const CITATION_COURT_COUNTRY = {
  CZE: "CZE",
  SVK: "SVK",
  CSK: "CSK",
} as const satisfies ConstantMap<CitationCourtCountry>;
