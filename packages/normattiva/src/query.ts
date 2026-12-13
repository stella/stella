import { validateIsoDate } from "./urn.js";

export const ORDER_TYPES = ["recente", "vecchio"] as const;
type OrderType = (typeof ORDER_TYPES)[number];

export type NormattivaSearchQuery = {
  /** Words searched in title and full text. */
  text?: string | undefined;
  /** Words searched in the title only. */
  title?: string | undefined;
  /** Act denomination, e.g. "DECRETO LEGISLATIVO" (see `listActTypes`). */
  denominazioneAtto?: string | undefined;
  /** Bounds on the enactment date (YYYY-MM-DD). */
  enactedFrom?: string | undefined;
  enactedTo?: string | undefined;
  /** Bounds on the Gazzetta Ufficiale publication date (YYYY-MM-DD). */
  publishedFrom?: string | undefined;
  publishedTo?: string | undefined;
  /** Acts in force ("vigenza") on this date (YYYY-MM-DD). */
  inForceOn?: string | undefined;
  /** Provision number, e.g. 448. */
  numero?: number | undefined;
  /** Year of enactment, e.g. 2001. */
  anno?: number | undefined;
  /** @default "recente" (newest first) */
  orderType?: OrderType | undefined;
};

const DATE_FILTERS = [
  "enactedFrom",
  "enactedTo",
  "publishedFrom",
  "publishedTo",
  "inForceOn",
] as const satisfies readonly (keyof NormattivaSearchQuery)[];

const hasText = (value: string | undefined): value is string =>
  value !== undefined && value.trim() !== "";

/**
 * Whether the query needs `/ricerca/avanzata`. The two endpoints read `text`
 * differently: the simple one matches all words and honours a quoted phrase,
 * the advanced one matches any word and ignores quotes.
 */
export const isAdvancedQuery = (query: NormattivaSearchQuery): boolean =>
  hasText(query.title) ||
  hasText(query.denominazioneAtto) ||
  DATE_FILTERS.some((filter) => query[filter] !== undefined) ||
  query.numero !== undefined ||
  query.anno !== undefined;

/**
 * Why the API would not answer this query as asked, or null. It answers 422
 * to a query without a criterion, and drops a date filter it cannot read.
 */
export const searchQueryProblem = (
  query: NormattivaSearchQuery,
): string | null => {
  if (!hasText(query.text) && !isAdvancedQuery(query)) {
    return "A search needs text or at least one filter";
  }
  const badDate = DATE_FILTERS.find((filter) => {
    const date = query[filter];
    return date !== undefined && !validateIsoDate(date);
  });
  return badDate === undefined
    ? null
    : `${badDate} is not a calendar date written YYYY-MM-DD`;
};

type Paginazione = {
  paginaCorrente: number;
  numeroElementiPerPagina: number;
};

export type SearchRequestBody = {
  testoRicerca?: string;
  titoloRicerca?: string;
  denominazioneAtto?: string;
  dataInizioEmanazione?: string;
  dataFineEmanazione?: string;
  dataInizioPubProvvedimento?: string;
  dataFinePubProvvedimento?: string;
  vigenza?: string;
  numeroProvvedimento?: number;
  annoProvvedimento?: number;
  orderType: OrderType;
  paginazione: Paginazione;
};

/**
 * The JSON body of `/ricerca/semplice` and `/ricerca/avanzata`. Only the
 * filters that are set are sent: the API reads an empty one as a constraint.
 */
export const buildSearchBody = (
  query: NormattivaSearchQuery,
  paginazione: Paginazione,
): SearchRequestBody => ({
  ...(hasText(query.text) ? { testoRicerca: query.text.trim() } : {}),
  ...(hasText(query.title) ? { titoloRicerca: query.title.trim() } : {}),
  ...(hasText(query.denominazioneAtto)
    ? { denominazioneAtto: query.denominazioneAtto.trim() }
    : {}),
  ...(query.enactedFrom === undefined
    ? {}
    : { dataInizioEmanazione: query.enactedFrom }),
  ...(query.enactedTo === undefined
    ? {}
    : { dataFineEmanazione: query.enactedTo }),
  ...(query.publishedFrom === undefined
    ? {}
    : { dataInizioPubProvvedimento: query.publishedFrom }),
  ...(query.publishedTo === undefined
    ? {}
    : { dataFinePubProvvedimento: query.publishedTo }),
  ...(query.inForceOn === undefined ? {} : { vigenza: query.inForceOn }),
  ...(query.numero === undefined ? {} : { numeroProvvedimento: query.numero }),
  ...(query.anno === undefined ? {} : { annoProvvedimento: query.anno }),
  orderType: query.orderType ?? "recente",
  paginazione,
});
