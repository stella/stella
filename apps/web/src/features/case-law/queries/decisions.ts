import {
  environmentManager,
  queryOptions,
  skipToken,
  useQuery,
} from "@tanstack/react-query";
import type { Query, QueryKey } from "@tanstack/react-query";
import { Result } from "better-result";

import { servedDecisionAiUse } from "@stll/api-contract/case-law-body-source";
import type { DecisionAiUse } from "@stll/api-contract/case-law-body-source";
import type { CaseLawScopedFilters } from "@stll/api-contract/case-law-filter-scope";
import type { PublicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import type { DecisionBodyUnavailableReason } from "@stll/api-contract/case-law-text-field";
import {
  type DecisionListSort,
  DEFAULT_CASE_LAW_SEARCH_FACETS,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_NOT_COUNTED,
  type SearchExcerpt,
  searchPageEnd,
  type SearchSort,
} from "@stll/api-contract/search";
import { servedBodyUnavailableReason } from "@stll/decision-reader/decision-body-state.logic";
import { DOCUMENT_WINDOW_KIND } from "@stll/legal-ast/document-window";
import type { DocumentWindowKind } from "@stll/legal-ast/document-window";

import {
  DEFAULT_PUBLIC_LAW_PAGE_SIZE,
  type PublicLawPageSize,
} from "@/components/public-law-table/public-law-route-pagination.logic";
import { decisionStaleTime } from "@/features/case-law/decision-answer.logic";
import { defaultCaseLawReadingLanguages } from "@/features/case-law/reading-languages";
import {
  shouldRetrySearch,
  shouldRetryServerSearch,
  withRetryAfterDetail,
} from "@/features/case-law/search-busy.logic";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import {
  APIError,
  shouldRetryAPIRequest,
  unwrapApiResponse,
} from "@/lib/errors/api";
import {
  PUBLIC_LAW_READ_TIMEOUT_MS,
  type PublicLawData,
  unwrapPublicLawResponse,
} from "@/lib/public-law-api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * Legal-vocabulary alternatives for a search's words, as the expansion
 * endpoint answers them and the search accepts them.
 */
type CaseLawQueryAlternatives = NonNullable<
  Parameters<typeof api.case.decisions.search.post>[0]["alternatives"]
>;

/**
 * One result set: a search of some words, in one of the search's orders, or
 * the browse listing, in one of the listing's. A union so an order can only
 * travel with the request that serves it.
 */
export type DecisionListFilters = DecisionListScope &
  (
    | {
        search: string;
        /** How the search orders its hits; absent for the default. */
        sort?: SearchSort;
      }
    | {
        search?: undefined;
        /** Which way the listing walks the decision dates. */
        sort: DecisionListSort;
      }
  );

type DecisionListScope = {
  /**
   * Words ORed in beside the reader's own. Present only when there are some,
   * so a search without them keeps the key the route loader primed.
   */
  alternatives?: CaseLawQueryAlternatives;
  court?: string;
  country: string;
  dateFrom?: string;
  dateTo?: string;
  decisionType?: string;
  /**
   * How much of the matched passage a hit carries. Required rather than
   * defaulted here, so a caller that forgets it cannot silently pin the
   * results to one length; a browse listing carries no passage and ignores it.
   */
  excerpt: SearchExcerpt;
  language?: string;
  sourceId?: SafeId<"caseLawSource">;
  /**
   * Require every word the query carries, function words included. Present
   * only when the reader asked for it: the endpoint's default is the lenient
   * search, and sending `false` would claim a choice nobody made.
   */
  strict?: true;
};

/** Root segment every cached read of a public decision shares. */
const DECISION_KEY_ROOT = "case-law-decisions";

export const caseLawDecisionKeys = {
  all: [DECISION_KEY_ROOT],
  coverage: () => [...caseLawDecisionKeys.all, "coverage"],
  facets: (country: string | undefined) => [
    ...caseLawDecisionKeys.all,
    "facets",
    { country },
  ],
  latest: (country: string, readingLanguages: readonly string[]) => [
    ...caseLawDecisionKeys.all,
    "latest",
    { country, readingLanguages },
  ],
  status: (country: string) => [
    ...caseLawDecisionKeys.all,
    "status",
    { country },
  ],
  // Total over the key's fields: a filter that reaches the request body
  // cannot be left out of the cache identity, or a result set cached without
  // it would answer a request made with it.
  page: (key: DecisionListKey) => [
    ...caseLawDecisionKeys.all,
    "page",
    {
      alternatives: key.alternatives,
      court: key.court,
      country: key.country,
      dateFrom: key.dateFrom,
      dateTo: key.dateTo,
      decisionType: key.decisionType,
      excerpt: key.search === undefined ? undefined : key.excerpt,
      language: key.language,
      page: key.page,
      pageSize: key.pageSize,
      readingLanguages: key.readingLanguages,
      search: key.search,
      sort: key.sort,
      sourceId: key.sourceId,
      strict: key.strict,
    } satisfies Record<keyof DecisionListKey, unknown>,
  ],
  // The description of a search's result set: every filter that reaches its
  // request, and nothing that places or draws a page.
  searchDescription: (key: SearchDescriptionKey) => [
    ...caseLawDecisionKeys.all,
    "search-description",
    {
      alternatives: key.alternatives,
      court: key.court,
      country: key.country,
      dateFrom: key.dateFrom,
      dateTo: key.dateTo,
      decisionType: key.decisionType,
      language: key.language,
      search: key.search,
      sort: key.sort,
      sourceId: key.sourceId,
      strict: key.strict,
    } satisfies Record<keyof SearchDescriptionKey, unknown>,
  ],
  byId: (decisionId: string, caseFileCursor?: string) =>
    caseFileCursor === undefined
      ? [...caseLawDecisionKeys.all, decisionId]
      : [...caseLawDecisionKeys.all, decisionId, { caseFileCursor }],
  summary: (decisionId: string) => [
    ...caseLawDecisionKeys.all,
    "summary",
    decisionId,
  ],
  bySlug: (key: DecisionBySlugKey) => [
    ...caseLawDecisionKeys.all,
    "slug",
    {
      country: key.country,
      language: key.language,
      slug: key.slug,
      caseFileCursor: key.caseFileCursor,
    } satisfies Record<keyof DecisionBySlugKey, unknown>,
  ],
  /** A page's read of a decision: its head, beside the whole read's key. */
  pageRead: (source: DecisionPageSource) =>
    source.kind === "id"
      ? [
          ...caseLawDecisionKeys.byId(source.decisionId, source.caseFileCursor),
          DOCUMENT_WINDOW_KIND.head,
        ]
      : [...caseLawDecisionKeys.bySlug(source.key), DOCUMENT_WINDOW_KIND.head],
};

/**
 * The cache identity of one page of a result set. The page size belongs in it
 * because it decides where the page begins: page 3 read 25 at a time is a
 * different slice from page 3 read 100 at a time.
 */
type DecisionListKey = DecisionListFilters & {
  page: number;
  pageSize: PublicLawPageSize;
  /**
   * The reader's languages, for a listing: they choose which version of a
   * multilingual decision stands for it. Absent for a search, whose row is
   * the version that matched.
   */
  readingLanguages: readonly string[] | undefined;
};

type DecisionBySlugKey = {
  caseFileCursor?: string | undefined;
  country: PublicCaseLawCountry;
  language?: string | undefined;
  slug: string;
};

/** A search's result set: its words, filters and order, without a page. */
export type SearchDescriptionKey = Omit<
  Extract<DecisionListFilters, { search: string }>,
  "excerpt"
>;

/** What a search's result set holds and how many decisions it counts. */
export type SearchDescription = PublicLawData<
  typeof api.case.decisions.search.facets.post
>;

/** The facets of one result set, as the search's description reports them. */
export type SearchFacets = NonNullable<SearchDescription["facets"]>;

/**
 * The filters a search's request carries, shared by the page and the
 * description so the two describe one result set.
 */
const searchRequestFilters = (filters: SearchDescriptionKey) => ({
  ...(filters.court !== undefined && { court: filters.court }),
  country: filters.country,
  ...(filters.sourceId !== undefined && { sourceId: filters.sourceId }),
  ...(filters.dateFrom !== undefined && { dateFrom: filters.dateFrom }),
  ...(filters.dateTo !== undefined && { dateTo: filters.dateTo }),
  ...(filters.decisionType !== undefined && {
    decisionType: filters.decisionType,
  }),
  ...(filters.language !== undefined && { language: filters.language }),
  ...(filters.sort !== undefined && { sort: filters.sort }),
  ...(filters.strict !== undefined && { strict: filters.strict }),
  ...(filters.alternatives !== undefined && {
    alternatives: filters.alternatives,
  }),
});

/**
 * The description of a search's result set: the facets the rail draws and
 * the total. Its own request, asked beside the first page rather than inside
 * it, so the hits are drawn without waiting for counts over the whole result
 * set. The values are the ones the page would have carried.
 */
export const searchDescriptionOptions = (listFilters: DecisionListFilters) => {
  const filters = searchDescriptionKey(listFilters);
  // The public corpus: no write of this client changes it.
  return resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.searchDescription(
        filters ?? { country: listFilters.country, search: "" },
      ),
      // A browse listing describes nothing: the rail draws the corpus's facets.
      queryFn:
        filters === null
          ? skipToken
          : async ({ signal }) =>
              // A read posted as a search body, like the search itself: the
              // results page's own surface, with no automation capability.
              await invokeAppOnlyWrite(
                "case-law.search.facets.read",
                async () => {
                  const response = await api.case.decisions.search.facets.post(
                    {
                      query: filters.search,
                      // The facets the filter rail draws: every one but the
                      // court/year matrix.
                      facets: [...DEFAULT_CASE_LAW_SEARCH_FACETS],
                      ...searchRequestFilters(filters),
                    },
                    {
                      fetch: {
                        signal: AbortSignal.any([
                          signal,
                          AbortSignal.timeout(PUBLIC_LAW_READ_TIMEOUT_MS),
                        ]),
                      },
                    },
                  );
                  return unwrapPublicLawResponse(
                    response.error === null
                      ? response
                      : {
                          ...response,
                          error: withRetryAfterDetail(
                            response.error,
                            response.headers,
                          ),
                        },
                    "describePublicCaseLawSearch",
                  );
                },
              ),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      retry: shouldRetrySearch,
    }),
    { type: "independent" },
  );
};

/** A search's description key, or null for a browse listing. */
const searchDescriptionKey = (
  filters: DecisionListFilters,
): SearchDescriptionKey | null => {
  if (filters.search === undefined) {
    return null;
  }
  const { excerpt: _excerpt, ...key } = filters;
  return key;
};

export type CaseLawBrowseFacets = PublicLawData<
  typeof api.case.decisions.facets.get
>;

/** Facets of the whole corpus, or of one jurisdiction when `country` is given. */
export const decisionFacetsOptions = (country: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.facets(country),
      queryFn: async ({ signal }) => {
        const response = await api.case.decisions.facets.get({
          query: { country },
          fetch: { signal },
        });

        const data = unwrapPublicLawResponse(
          response,
          "listPublicCaseLawFacets",
        );

        return data;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      retry: shouldRetryAPIRequest,
    }),
    { type: "independent" },
  );

type DecisionFilterValidationOptions = CaseLawScopedFilters & {
  country: string;
};
export const decisionFilterValidationOptions = (
  filters: DecisionFilterValidationOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["case-law", "filter-validation", filters],
      queryFn: async ({ signal }) => {
        const response = await api.case.decisions["filter-validation"].get({
          query: filters,
          fetch: { signal },
        });
        return unwrapPublicLawResponse(
          response,
          "validatePublicCaseLawFilters",
        );
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      // This read only corrects the URL. During SSR, let resultsOrOutage
      // keep the requested filters instead of holding a render slot in backoff.
      retry: environmentManager.isServer() ? false : shouldRetryAPIRequest,
    }),
    { type: "independent" },
  );

/**
 * The newest decisions of a jurisdiction's largest courts: the browse page's
 * shelf, each multilingual decision in the version the reader reads first.
 */
export const latestDecisionsOptions = (
  country: string,
  readingLanguages: readonly string[] = defaultCaseLawReadingLanguages(),
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.latest(country, readingLanguages),
      queryFn: async ({ signal }) => {
        const response = await api.case.decisions.latest.get({
          query: { country, readingLanguages: readingLanguages.join(",") },
          fetch: { signal },
        });

        const data = unwrapPublicLawResponse(
          response,
          "listLatestPublicCaseLawDecisions",
        );

        return data;
      },
      // A shelf with no court may be one that could not be read: ask again.
      staleTime: ({ state }) =>
        state.data?.courts.length === 0 ? 0 : ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

// Frozen live manual adapters in the last API without schedule negotiation
// (df78ebd6967). Remove this fallback once those servers and cached replies
// have drained. A negotiated answer always owns its schedule.
const LEGACY_MANUAL_SOURCES: readonly string[] = [
  "cz-ns-sbirka",
  "es-tc-boe",
  "it-constitutional",
];

type CorpusStatus = PublicLawData<typeof api.case.decisions.status.get>;
type StatusSource = CorpusStatus["sources"][number];

const legacyManualSource = ({ adapterKey, health }: StatusSource) =>
  LEGACY_MANUAL_SOURCES.includes(adapterKey) &&
  health.state !== "disabled" &&
  health.state !== "snapshot" &&
  health.state !== "on-request";

// A legacy headline includes manual activity. The browser has no standing
// attempt history from which to reconstruct it.
const LEGACY_HEADLINE = {
  health: "unknown",
  latestSourceSyncAt: null,
  sourcesBehind: 0,
} as const;

type CoverageCountry = Extract<
  PublicLawData<typeof api.case.coverage.get>,
  { countries: readonly unknown[] }
>["countries"][number];

const legacyCountry = (country: CoverageCountry): CoverageCountry => {
  if (!country.sources.some(legacyManualSource)) {
    return country;
  }
  return {
    ...country,
    ...LEGACY_HEADLINE,
    sources: country.sources.map((source) => {
      if (!legacyManualSource(source)) {
        return source;
      }
      const { health, lastSyncAt } = source;
      return {
        ...source,
        health: {
          state: "on-request",
          lastSyncAt,
          failure:
            health.state === "failing"
              ? { since: health.since, failedAttempts: health.failedAttempts }
              : null,
          ...(health.storedCount && { storedCount: health.storedCount }),
        },
      };
    }),
  };
};

/** How much case law the database holds and when it last changed. */
export const caseLawCorpusStatusOptions = (country: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.status(country),
      queryFn: async ({ signal }) => {
        const response = await api.case.decisions.status.get({
          query: { country, sourceHealth: "schedule" },
          fetch: { signal },
        });

        const data = unwrapPublicLawResponse(
          response,
          "readPublicCaseLawCorpusStatus",
        );

        if (
          data.sourceHealth === undefined &&
          data.sources.some(legacyManualSource)
        ) {
          return {
            ...data,
            ...LEGACY_HEADLINE,
            sources: data.sources.filter(
              (source) => !legacyManualSource(source),
            ),
          };
        }
        return data;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/**
 * How much case law the corpus holds per country and per source, and how
 * fresh each source is. Every country in one read: the page's subject is the
 * whole picture, so there is nothing to scope it to.
 */
export const caseLawCoverageOptions = () =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.coverage(),
      queryFn: async ({ signal }) => {
        const response = await api.case.coverage.get({
          query: { sourceHealth: "schedule" },
          fetch: { signal },
        });

        const data = unwrapPublicLawResponse(
          response,
          "readPublicCaseLawCoverage",
        );
        return "countries" in data && data.sourceHealth === undefined
          ? { ...data, countries: data.countries.map(legacyCountry) }
          : data;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

type DecisionsPageOptionsInput = {
  filters: DecisionListFilters;
  /** One-based; at most `caseLawDeepestPage(pageSize)`. */
  page: number;
  pageSize?: PublicLawPageSize | undefined;
  /**
   * The reader's languages (`useCaseLawReadingLanguages`). A loader, which
   * cannot run hooks, reads the UI language alone.
   */
  readingLanguages?: readonly string[] | undefined;
};

/**
 * One page of decisions, addressed by its number. The search and the browse
 * listing both take an offset, so any page up to the deepest one is a single
 * request, however far it is from the page the reader is on.
 */
export const decisionsPageOptions = ({
  filters,
  page,
  pageSize = DEFAULT_PUBLIC_LAW_PAGE_SIZE,
  readingLanguages = defaultCaseLawReadingLanguages(),
}: DecisionsPageOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.page({
        ...filters,
        page,
        pageSize,
        readingLanguages:
          filters.search === undefined ? readingLanguages : undefined,
      }),
      queryFn: async ({ signal }) => {
        const offset = (page - 1) * pageSize;

        if (filters.search !== undefined) {
          const { excerpt, ...searchFilters } = filters;
          // The hits alone: the facets and the total are the description's,
          // asked beside this page (`searchDescriptionOptions`).
          const response = await api.case.decisions.search.post(
            {
              query: searchFilters.search,
              limit: pageSize,
              ...(offset > 0 && { offset }),
              excerpt,
              ...searchRequestFilters(searchFilters),
            },
            {
              fetch: {
                signal: AbortSignal.any([
                  signal,
                  AbortSignal.timeout(PUBLIC_LAW_READ_TIMEOUT_MS),
                ]),
              },
            },
          );

          const data = unwrapPublicLawResponse(
            response.error === null
              ? response
              : {
                  ...response,
                  error: withRetryAfterDetail(response.error, response.headers),
                },
            "searchPublicCaseLawDecisions",
          );

          return {
            decisions: data.hits.map((h) => ({
              id: toSafeId<"caseLawDecision">(h.decisionId),
              caseNumber: h.caseNumber,
              caseNumberType: h.caseNumberType,
              slug: h.slug,
              ecli: h.ecli,
              identifiers: h.identifiers,
              court: h.court,
              courtAbbreviation: h.courtAbbreviation,
              courtTier: h.courtTier,
              country: h.country,
              language: h.language,
              languageAlternates: h.languageAlternates,
              decisionDate: h.decisionDate,
              decisionType: h.decisionType,
              decisionTypeKind: h.decisionTypeKind,
              sourceUrl: h.sourceUrl,
              headnote: h.headnote,
              headline: h.headline,
              textAvailability: h.textAvailability,
              match: h.match,
              missingTerms: h.missingTerms,
              anchorId: h.anchorId,
              citationCount: h.citationCount,
              createdAt: h.createdAt,
            })),
            // What follows the page, from everything the search answered: a
            // missing cursor alone never proves the results ended.
            end: searchPageEnd({
              nextCursor: data.nextCursor,
              paginationOutcome: data.paginationOutcome,
              reach: data.pageReach,
            }),
            total: data.total,
            relaxedHitCount: data.relaxedHitCount,
            // What the search answered, beside what it found: the query it
            // required and what it did not require of the one it was given.
            answered: { queryUsed: data.queryUsed, warnings: data.warnings },
          };
        }

        const response = await api.case.decisions.get({
          query: {
            limit: pageSize,
            ...(offset > 0 && { offset }),
            sort: filters.sort,
            ...(filters.court !== undefined && {
              court: filters.court,
            }),
            country: filters.country,
            ...(filters.sourceId !== undefined && {
              sourceId: filters.sourceId,
            }),
            ...(filters.dateFrom !== undefined && {
              dateFrom: filters.dateFrom,
            }),
            ...(filters.dateTo !== undefined && {
              dateTo: filters.dateTo,
            }),
            ...(filters.decisionType !== undefined && {
              decisionType: filters.decisionType,
            }),
            ...(filters.language !== undefined && {
              language: filters.language,
            }),
            readingLanguages: readingLanguages.join(","),
          },
          fetch: {
            signal: AbortSignal.any([
              signal,
              AbortSignal.timeout(PUBLIC_LAW_READ_TIMEOUT_MS),
            ]),
          },
        });

        const data = unwrapPublicLawResponse(
          response,
          "listPublicCaseLawDecisions",
        );

        return {
          decisions: data.items,
          // The listing reads a keyset in one statement: no budget can stop it.
          end: searchPageEnd({
            nextCursor: data.nextCursor,
            paginationOutcome: SEARCH_PAGINATION_COMPLETE,
            reach: SEARCH_PAGE_REACH.REACHED,
          }),
          total: SEARCH_TOTAL_NOT_COUNTED,
          relaxedHitCount: 0,
          // A listing answers no query, so there is nothing it could have
          // required less of and nothing to report about it.
          answered: null,
        };
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      retry: environmentManager.isServer()
        ? shouldRetryServerSearch
        : shouldRetrySearch,
    }),
    { type: "independent" },
  );

type UsePrefetchedDecisionPageInput = Omit<
  DecisionsPageOptionsInput,
  "page"
> & {
  /** The page to have ready, or null when there is none to warm. */
  page: number | null;
};

/**
 * Keeps the page after the one on screen in the cache, so stepping to it
 * draws at once. An observer rather than an effect: it starts the fetch when
 * there is a page to warm, never re-renders the caller (it reads nothing), and
 * holds the page in the cache for as long as the reader might step to it.
 */
export const usePrefetchedDecisionPage = ({
  filters,
  page,
  pageSize,
  readingLanguages,
}: UsePrefetchedDecisionPageInput) => {
  useQuery({
    ...decisionsPageOptions({
      filters,
      page: page ?? 1,
      pageSize,
      readingLanguages,
    }),
    enabled: page !== null,
    notifyOnChangeProps: [],
  });
};

type RefineCaseLawQueryOptions = {
  country: string;
  locale: string;
  query: string;
};

/**
 * The reader's search rewritten by the model into the words the
 * jurisdiction's decisions use. Plain words the case-law search requires,
 * never boolean syntax. Authenticated and metered, unlike the reads above.
 */
export const refineCaseLawQuery = async (body: RefineCaseLawQueryOptions) =>
  unwrapApiResponse(await api.case.decisions.search.refine.post(body));

type CaseLawQueryExpansionOptions = {
  /** The organization whose model and usage answer; part of the identity. */
  activeOrganizationId: string;
  country: string;
  query: string;
  /** Reports a failed expansion; the search then runs as typed. */
  onFailure: (error: unknown) => void;
};

type CaseLawQueryExpansion = Awaited<
  ReturnType<typeof api.case.decisions.search.expand.post>
>["data"];

/**
 * Payment required, forbidden, and over quota: the organization's answer.
 * Conflict and too large: the member's own computer does not take it.
 */
const EXPANSION_DECLINED_STATUSES: ReadonlySet<number> = new Set([
  402, 403, 409, 413, 429,
]);

const DECLINED_EXPANSION = {
  alternatives: [],
  outcome: "none",
} satisfies NonNullable<CaseLawQueryExpansion>;

/** A request that failed on the way: searched as typed, asked again later. */
const DEGRADED_EXPANSION = {
  alternatives: [],
  outcome: "degraded",
} satisfies NonNullable<CaseLawQueryExpansion>;

/**
 * The legal-vocabulary alternatives the model proposes for a search, for a
 * signed-in reader. Held for the session, so every page of one search is
 * asked with the same alternatives the first page was; the server pins them
 * in the cursor either way. A failure is reported and degrades to none: the
 * expansion may widen a search, never stop one.
 */
export const caseLawQueryExpansionOptions = ({
  activeOrganizationId,
  country,
  onFailure,
  query,
}: CaseLawQueryExpansionOptions) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...caseLawDecisionKeys.all,
        "expansion",
        { activeOrganizationId, country, query },
      ],
      queryFn: async ({ signal }) => {
        const result = await Result.tryPromise({
          try: async () =>
            unwrapApiResponse(
              await api.case.decisions.search.expand.post(
                { country, query },
                { fetch: { signal } },
              ),
            ),
          catch: (error: unknown) => error,
        });
        if (result.isOk()) {
          return result.value;
        }
        // The organization declining the spend (no grant, no plan, no quota),
        // or nothing that can run it for this member, is an answer, not a
        // fault: settled, unreported, not asked again.
        if (
          APIError.is(result.error) &&
          EXPANSION_DECLINED_STATUSES.has(result.error.status)
        ) {
          return DECLINED_EXPANSION;
        }
        if (!signal.aborted) {
          onFailure(result.error);
        }
        return DEGRADED_EXPANSION;
      },
      // A settled answer holds for the session; a degraded one is asked again
      // the next time the search is, as the server does not cache it either.
      staleTime: ({ state }) =>
        state.data?.outcome === "degraded" ? 0 : Number.POSITIVE_INFINITY,
      retry: false,
    }),
    { type: "no-live-refresh" },
  );

/**
 * A served decision, its AI permission and the reason it lacks a body read
 * through the contract, as another release's API may state either.
 */
const servedDecision = <
  T extends {
    aiUse: DecisionAiUse;
    bodyUnavailableReason?: DecisionBodyUnavailableReason | null | undefined;
  },
>(
  decision: T,
) => ({
  ...decision,
  aiUse: servedDecisionAiUse(decision.aiUse),
  ...(decision.bodyUnavailableReason !== undefined && {
    bodyUnavailableReason: servedBodyUnavailableReason(
      decision.bodyUnavailableReason,
    ),
  }),
});

/** One decision by id, whole or its head (see `decisionPageOptions`). */
const readDecisionById = async (
  {
    caseFileCursor,
    decisionId,
  }: { caseFileCursor?: string | undefined; decisionId: string },
  window: DocumentWindowKind,
  signal: AbortSignal,
) =>
  servedDecision(
    unwrapPublicLawResponse(
      await api.case
        .decisions({ decisionId: toSafeId<"caseLawDecision">(decisionId) })
        .get({
          query: {
            window,
            ...(caseFileCursor === undefined ? {} : { caseFileCursor }),
          },
          fetch: { signal },
        }),
      "readPublicCaseLawDecision",
    ),
  );

/** One decision by its slug, whole or its head. */
const readDecisionBySlug = async (
  { caseFileCursor, country, language, slug }: DecisionBySlugKey,
  window: DocumentWindowKind,
  signal: AbortSignal,
) =>
  servedDecision(
    unwrapPublicLawResponse(
      await api.case.decisions["by-slug"]({ slug }).get({
        query: {
          country,
          window,
          ...(caseFileCursor === undefined ? {} : { caseFileCursor }),
          ...(language === undefined ? {} : { language }),
        },
        fetch: { signal },
      }),
      "readPublicCaseLawDecisionBySlug",
    ),
  );

export const decisionOptions = (decisionId: string, caseFileCursor?: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.byId(decisionId, caseFileCursor),
      queryFn: async ({ signal }) =>
        await readDecisionById(
          { caseFileCursor, decisionId },
          DOCUMENT_WINDOW_KIND.whole,
          signal,
        ),
      staleTime: ({ state }) => decisionStaleTime(state.data),
    }),
    // The public law corpus: no write of this client changes it.
    { type: "independent" },
  );

export const decisionCardSummaryOptions = (decisionId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.summary(decisionId),
      queryFn: async ({ signal }) =>
        unwrapPublicLawResponse(
          await api.case
            .decisions({ decisionId: toSafeId<"caseLawDecision">(decisionId) })
            .summary.get({ fetch: { signal } }),
          "readPublicCaseLawDecisionSummary",
        ),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/**
 * A cache filter matching every read that holds one decision, whichever key
 * brought it in.
 *
 * The id route and the canonical slug route read the same decision under
 * different keys, and the slug key carries the URL's language segment rather
 * than the decision's own, so a read is recognised by the decision it holds
 * instead of by rebuilding a key that may not match.
 */
export const publicDecisionReadFilter = (decisionId: string) => ({
  predicate: (query: Query): boolean =>
    isPublicDecisionReadKey(query.queryKey) &&
    holdsDecision(query.state.data, decisionId),
});

/** Whether a cached key was cut by one of the reads above. */
const isPublicDecisionReadKey = (queryKey: QueryKey): boolean =>
  queryKey.at(0) === DECISION_KEY_ROOT;

/** Whether a cached read resolved to the decision asked about. */
const holdsDecision = (data: unknown, decisionId: string): boolean =>
  typeof data === "object" &&
  data !== null &&
  "id" in data &&
  data.id === decisionId;

/**
 * Where a decision page's read sits: the id address reads by id, the
 * canonical address by its slug.
 */
export type DecisionPageSource =
  | { kind: "id"; decisionId: string; caseFileCursor?: string | undefined }
  | { kind: "slug"; key: DecisionBySlugKey };

/**
 * A decision page's read: it carries the decision's head (`documentWindow`),
 * so a server render holds a bounded document; `useDecisionDocument` reads
 * the rest in the browser. The route's loader fills the entry and the page
 * reads it back from the query cache, so the document reaches the browser
 * once, in the dehydrated cache, never in the route's loader data.
 */
export const decisionPageOptions = (source: DecisionPageSource) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.pageRead(source),
      queryFn: async ({ signal }) =>
        source.kind === "id"
          ? await readDecisionById(source, DOCUMENT_WINDOW_KIND.head, signal)
          : await readDecisionBySlug(
              source.key,
              DOCUMENT_WINDOW_KIND.head,
              signal,
            ),
      staleTime: ({ state }) => decisionStaleTime(state.data),
    }),
    // The public law corpus: no write of this client changes it.
    { type: "independent" },
  );

export const decisionBySlugOptions = ({
  caseFileCursor,
  country,
  language,
  slug,
}: DecisionBySlugKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: caseLawDecisionKeys.bySlug({
        caseFileCursor,
        country,
        ...(language === undefined ? {} : { language }),
        slug,
      }),
      queryFn: async ({ signal }) =>
        await readDecisionBySlug(
          { caseFileCursor, country, language, slug },
          DOCUMENT_WINDOW_KIND.whole,
          signal,
        ),
      staleTime: ({ state }) => decisionStaleTime(state.data),
    }),
    // The public law corpus: no write of this client changes it.
    { type: "independent" },
  );
