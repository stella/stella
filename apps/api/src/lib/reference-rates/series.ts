/**
 * The official interest-rate series statutes refer to. Each series has ONE
 * owner here: its publisher, the document its whole history is read from, and
 * the bounds a parsed history must meet before it is stored. Nothing else in
 * stella spells these URLs or keeps a copy of the rates.
 */

export const REFERENCE_RATE_SERIES_IDS = [
  "cz-cnb-repo",
  "ecb-mro",
  "de-bundesbank-base",
] as const;

export type ReferenceRateSeriesId = (typeof REFERENCE_RATE_SERIES_IDS)[number];

/**
 * The most changes one history may list. Every history holds under 200 since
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
  format:
    "cnb-repo-history-text" | "ecb-sdmx-csv" | "bundesbank-base-rate-html";
  /**
   * What the history lists. `changes`: a rate applies until the next one
   * listed. `every-half-year`: the publisher states the rate anew for each
   * calendar half-year, changed or not, so a half-year it does not list is
   * unknown, never the rate before it.
   */
  listing: "changes" | "every-half-year";
  /**
   * A parsed history shorter than this is a truncated answer, never a real
   * one: each publisher lists its rate since the series' first year.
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
    listing: "changes",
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
    listing: "changes",
    minimumChanges: 40,
  },
  // The base rate of § 247 BGB. The Bundesbank publishes it only as the table
  // on this page: one row per half-year since 1 July 2002, usually with the
  // next half-year's rate some days before it applies.
  "de-bundesbank-base": {
    publisher: "Deutsche Bundesbank",
    name: "Basiszinssatz",
    sourceUrl:
      "https://www.bundesbank.de/de/bundesbank/organisation/agb-und-regelungen/basiszinssatz-607820",
    format: "bundesbank-base-rate-html",
    listing: "every-half-year",
    minimumChanges: 49,
  },
} as const satisfies Record<
  ReferenceRateSeriesId,
  ReferenceRateSeriesDefinition
>;
