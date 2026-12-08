/**
 * The official interest-rate series statutes refer to. Each series has ONE
 * owner here: its publisher, the document its whole history is read from, and
 * the bounds a parsed history must meet before it is stored. Nothing else in
 * stella spells these URLs or keeps a copy of the rates.
 */

export const REFERENCE_RATE_SERIES_IDS = ["cz-cnb-repo", "ecb-mro"] as const;

export type ReferenceRateSeriesId = (typeof REFERENCE_RATE_SERIES_IDS)[number];

/**
 * The most changes one history may list. Both histories hold under 200 since
 * the series began and grow by a few a year; a longer answer is refused, so a
 * stored history always reads back whole within this bound.
 */
export const REFERENCE_RATE_MAX_CHANGES = 2000;

export type ReferenceRateSeriesDefinition = {
  /** Who sets and publishes the rate. */
  publisher: string;
  /** The rate's name as its publisher uses it. */
  name: string;
  /** The publisher document holding the complete change history. */
  sourceUrl: string;
  format: "cnb-repo-history-text" | "ecb-sdmx-csv";
  /**
   * A parsed history shorter than this is a truncated answer, never a real
   * one: both publishers list every change since the 1990s.
   */
  minimumChanges: number;
};

export const REFERENCE_RATE_SERIES = {
  // ČNB's own list of every two-week repo rate change since 1995, dated by the
  // day each rate applies from.
  "cz-cnb-repo": {
    publisher: "Česká národní banka",
    name: "2T repo sazba",
    sourceUrl:
      "https://www.cnb.cz/cs/casto-kladene-dotazy/.galleries/vyvoj_repo_historie.txt",
    format: "cnb-repo-history-text",
    minimumChanges: 100,
  },
  // The ECB Data Portal's key-rate series: the fixed rate of the main
  // refinancing operations, one observation per change, dated by the day it
  // takes effect.
  "ecb-mro": {
    publisher: "European Central Bank",
    name: "Main refinancing operations fixed rate",
    sourceUrl:
      "https://data-api.ecb.europa.eu/service/data/FM/B.U2.EUR.4F.KR.MRR_FR.LEV?format=csvdata&detail=dataonly",
    format: "ecb-sdmx-csv",
    minimumChanges: 40,
  },
} as const satisfies Record<
  ReferenceRateSeriesId,
  ReferenceRateSeriesDefinition
>;
