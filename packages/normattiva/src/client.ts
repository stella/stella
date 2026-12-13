import { Result } from "better-result";

import {
  NormattivaNotFoundError,
  NormattivaResponseError,
  NormattivaUnavailableError,
  NormattivaValidationError,
} from "./errors.js";
import type { NormattivaError } from "./errors.js";
import { toOpenDataUrn } from "./normalize-urn.js";
import {
  readActArticles,
  readActTypes,
  readApiError,
  readSearchPage,
} from "./parse.js";
import {
  buildSearchBody,
  isAdvancedQuery,
  searchQueryProblem,
} from "./query.js";
import type { NormattivaSearchQuery } from "./query.js";
import { NORMATTIVA_API_ORIGIN } from "./transport.js";
import type {
  NormattivaRequest,
  NormattivaResponseBody,
  NormattivaTransport,
} from "./transport.js";
import type {
  NormattivaActDetail,
  NormattivaActType,
  NormattivaSearchHit,
  NormattivaSearchPage,
  RawSearchHit,
} from "./types.js";
import { buildActUrn, validateUrn } from "./urn.js";

// The production environment of the public, keyless OpenData API.
const BASE = `${NORMATTIVA_API_ORIGIN}/t/normattiva.api/bff-opendata/v1/api/v1`;

const SEARCH_SIMPLE_ENDPOINT = `${BASE}/ricerca/semplice`;
const SEARCH_ADVANCED_ENDPOINT = `${BASE}/ricerca/avanzata`;
const ACT_BY_URN_ENDPOINT = `${BASE}/atto/dettaglio-atto-urn`;
const ACT_TYPES_ENDPOINT = `${BASE}/tipologiche/denominazione-atto`;

/** The API accepts larger pages; the maximum is this client's own bound. */
export const NORMATTIVA_SEARCH_PAGE_LIMITS = {
  default: 25,
  maximum: 100,
} as const;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_UNPROCESSABLE = 422;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

type Answer = { status: number; body: NormattivaResponseBody };

const send = async (
  request: NormattivaRequest,
  transport: NormattivaTransport,
): Promise<Result<Answer, NormattivaError>> => {
  const response = await transport(request);
  if (response.isErr()) {
    return Result.err(response.error);
  }
  const { status } = response.value;
  if (status === HTTP_TOO_MANY_REQUESTS || status >= HTTP_SERVER_ERROR) {
    return Result.err(
      new NormattivaUnavailableError({
        message: `Normattiva is not answering (HTTP ${String(status)})`,
      }),
    );
  }
  return Result.ok(response.value);
};

const postJson = async (
  endpoint: string,
  body: unknown,
  transport: NormattivaTransport,
): Promise<Result<Answer, NormattivaError>> =>
  await send(
    { method: "POST", url: new URL(endpoint), jsonBody: JSON.stringify(body) },
    transport,
  );

const jsonOf = (body: NormattivaResponseBody): unknown =>
  body.type === "json" ? body.value : undefined;

/** The API's own words for an error status, when it sent any. */
const apiError = ({ body }: Answer) => readApiError(jsonOf(body));

const unreadable = ({ status, body }: Answer, what: string) =>
  new NormattivaResponseError({
    message:
      status === HTTP_OK
        ? `Normattiva returned ${what} this client cannot read`
        : `Normattiva answered HTTP ${String(status)} to a request for ${what}`,
    httpStatus: status,
    apiCode: readApiError(jsonOf(body)).code,
  });

const isRefusedInput = (status: number): boolean =>
  status === HTTP_BAD_REQUEST || status === HTTP_UNPROCESSABLE;

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const ISO_DATE_LENGTH = 10;

const withUrn = (hit: RawSearchHit): NormattivaSearchHit => {
  const { denominazioneAtto, dataEmanazione, numeroProvvedimento } = hit;
  if (
    denominazioneAtto === null ||
    dataEmanazione === null ||
    numeroProvvedimento === null
  ) {
    return { ...hit, urn: null };
  }
  // dataEmanazione is a timestamp ("2005-09-06T00:00:00Z"); the URN takes the date.
  const built = buildActUrn({
    denominazioneAtto,
    date: dataEmanazione.slice(0, ISO_DATE_LENGTH),
    numero: numeroProvvedimento,
  });
  return { ...hit, urn: built.type === "urn" ? built.urn : null };
};

export type NormattivaSearchOptions = NormattivaSearchQuery & {
  /** 1-based page number. @default 1 */
  page?: number | undefined;
  /** Results per page. @default 25, at most 100 */
  limit?: number | undefined;
};

const isPositiveInteger = (value: number): boolean =>
  Number.isInteger(value) && value >= 1;

/**
 * Search Italian consolidated legislation, newest act first by default. A
 * query with any filter beyond `text` goes to the advanced endpoint. A page
 * past the last one is an empty page, not an error.
 */
export const searchLegislation = async (
  options: NormattivaSearchOptions,
  transport: NormattivaTransport,
): Promise<Result<NormattivaSearchPage, NormattivaError>> => {
  const {
    page = 1,
    limit = NORMATTIVA_SEARCH_PAGE_LIMITS.default,
    ...query
  } = options;
  const problem =
    isPositiveInteger(page) && isPositiveInteger(limit)
      ? searchQueryProblem(query)
      : "page and limit are positive integers";
  if (problem !== null) {
    return Result.err(
      new NormattivaValidationError({ message: problem, httpStatus: null }),
    );
  }

  const pageSize = Math.min(limit, NORMATTIVA_SEARCH_PAGE_LIMITS.maximum);
  const answer = await postJson(
    isAdvancedQuery(query) ? SEARCH_ADVANCED_ENDPOINT : SEARCH_SIMPLE_ENDPOINT,
    buildSearchBody(query, {
      paginaCorrente: page,
      numeroElementiPerPagina: pageSize,
    }),
    transport,
  );
  if (answer.isErr()) {
    return Result.err(answer.error);
  }
  const { status, body } = answer.value;
  if (isRefusedInput(status)) {
    const { code, message } = apiError(answer.value);
    return Result.err(
      new NormattivaValidationError({
        message: `Normattiva refused the search: ${message ?? code ?? "no reason given"}`,
        httpStatus: status,
      }),
    );
  }
  // Any other status is a failure, 404 included: no result is an empty page.
  const read = status === HTTP_OK ? readSearchPage(jsonOf(body)) : null;
  if (read === null) {
    return Result.err(unreadable(answer.value, "a search page"));
  }
  return Result.ok({
    hits: read.hits.map(withUrn),
    page,
    pageSize,
    totalHits: read.totalHits,
    totalPages: read.totalPages,
  });
};

// ---------------------------------------------------------------------------
// Act detail by URN
// ---------------------------------------------------------------------------

/**
 * Fetch one article of an act by NIR URN. The URN is first rewritten into the
 * spelling the API resolves (`toOpenDataUrn`), so a normattiva.it link URN
 * works too. Without an article selector the API returns the first article.
 */
export const getActByUrn = async (
  urn: string,
  transport: NormattivaTransport,
): Promise<Result<NormattivaActDetail, NormattivaError>> => {
  const resolved = toOpenDataUrn(urn);
  if (!validateUrn(resolved)) {
    return Result.err(
      new NormattivaValidationError({
        message: "Expected a NIR URN, e.g. urn:nir:stato:legge:2001-12-28;448",
        httpStatus: null,
      }),
    );
  }
  const answer = await postJson(
    ACT_BY_URN_ENDPOINT,
    { urn: resolved },
    transport,
  );
  if (answer.isErr()) {
    return Result.err(answer.error);
  }
  const { status, body } = answer.value;
  if (status === HTTP_NOT_FOUND) {
    return Result.err(
      new NormattivaNotFoundError({
        message: "Normattiva has no act, or no such article, at this URN",
        urn: resolved,
      }),
    );
  }
  if (isRefusedInput(status)) {
    return Result.err(
      new NormattivaValidationError({
        message: `Normattiva refused the URN: ${apiError(answer.value).message ?? "no reason given"}`,
        httpStatus: status,
      }),
    );
  }
  const articles = status === HTTP_OK ? readActArticles(jsonOf(body)) : null;
  const [first, ...rest] = articles ?? [];
  if (first === undefined) {
    return Result.err(unreadable(answer.value, "an act"));
  }
  return Result.ok(
    rest.length === 0
      ? { type: "act", urn: resolved, act: first }
      : { type: "candidates", urn: resolved, candidates: [first, ...rest] },
  );
};

// ---------------------------------------------------------------------------
// Act-type vocabulary
// ---------------------------------------------------------------------------

/** The act-type vocabulary: the exact `denominazioneAtto` filter values. */
export const listActTypes = async (
  transport: NormattivaTransport,
): Promise<Result<NormattivaActType[], NormattivaError>> => {
  const answer = await send(
    { method: "GET", url: new URL(ACT_TYPES_ENDPOINT) },
    transport,
  );
  if (answer.isErr()) {
    return Result.err(answer.error);
  }
  const { status, body } = answer.value;
  const actTypes = status === HTTP_OK ? readActTypes(jsonOf(body)) : null;
  return actTypes === null
    ? Result.err(unreadable(answer.value, "the act types"))
    : Result.ok(actTypes);
};
