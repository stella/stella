// The API's own objects keep its field names and values; `urn` on a search hit
// and the page envelope are this client's.

export const SEARCH_HIT_TEXT_FIELDS = [
  "titoloAtto",
  "descrizioneAtto",
  "denominazioneAtto",
  "numeroProvvedimento",
  "annoProvvedimento",
  "dataEmanazione",
  "dataGU",
  "numeroGU",
  "codiceRedazionale",
] as const;

/** One act of a `listaAtti` result page. */
export type RawSearchHit = Record<
  (typeof SEARCH_HIT_TEXT_FIELDS)[number],
  string | null
>;

export type NormattivaSearchHit = RawSearchHit & {
  /**
   * NIR URN derived from the hit's type, enactment date and number, to chain
   * into `getActByUrn`; null when one of them is missing.
   */
  urn: string | null;
};

export type NormattivaSearchPage = {
  hits: NormattivaSearchHit[];
  /** The requested 1-based page. */
  page: number;
  /** The requested page size. */
  pageSize: number;
  /** Acts matching the query across all pages, when the API reports it. */
  totalHits: number | null;
  totalPages: number | null;
};

export const ACT_ARTICLE_TEXT_FIELDS = [
  "titolo",
  "sottoTitolo",
  "articoloHtml",
  "tipoProvvedimentoDescrizione",
  "tipoProvvedimentoCodice",
  "articoloDataInizioVigenza",
  "articoloDataFineVigenza",
] as const;

export const ACT_ARTICLE_NUMBER_FIELDS = [
  "annoProvvedimento",
  "meseProvvedimento",
  "giornoProvvedimento",
  "numeroProvvedimento",
] as const;

/**
 * One article of an act with the act's metadata, as `/atto/dettaglio-atto-urn`
 * returns it. `articoloHtml` is the article text. The vigenza dates are
 * `YYYYMMDD`; an end of `99999999` means the version is still in force.
 */
export type NormattivaActArticle = Record<
  (typeof ACT_ARTICLE_TEXT_FIELDS)[number],
  string | null
> &
  Record<(typeof ACT_ARTICLE_NUMBER_FIELDS)[number], number | null>;

/**
 * A resolved URN: one article, or every publication the URN matches (an act
 * and its republication answer one URN). `urn` is the spelling that was sent.
 */
export type NormattivaActDetail =
  | { type: "act"; urn: string; act: NormattivaActArticle }
  | { type: "candidates"; urn: string; candidates: NormattivaActArticle[] };

/** An entry of the act-type vocabulary. */
export type NormattivaActType = {
  /** Short code, e.g. "PLL". */
  code: string;
  /** Denomination, e.g. "DECRETO LEGISLATIVO": the search filter value. */
  name: string;
};
