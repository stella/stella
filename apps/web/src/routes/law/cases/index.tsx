import { createFileRoute } from "@tanstack/react-router";
import { panic } from "better-result";

import {
  createCaseLawDecisionPath,
  createCaseLawDecisionRouteParams,
} from "@stll/api-contract/case-law-decision-route";
import { DEFAULT_SEARCH_EXCERPT } from "@stll/api-contract/search";

import { publicLawPageSize } from "@/components/public-law-table/public-law-route-pagination.logic";
import { publicCaseLawHubPathFor } from "@/features/case-law/browse-hub-path";
import {
  createCaseLawIndexPath,
  decisionDateRange,
} from "@/features/case-law/case-law-index-search.logic";
import {
  caseLawCountryScope,
  publicCaseLawCountryFromParam,
} from "@/features/case-law/case-law-jurisdiction";
import { caseLawPageNumber } from "@/features/case-law/case-law-route-pages.logic";
import type { Decision } from "@/features/case-law/components/decision-table";
import {
  prefetchDecisionFacetsAfterSearch,
  prefetchSearchDescription,
} from "@/features/case-law/decision-filter-facets";
import { PUBLIC_LAW_SEARCH_STATE } from "@/features/case-law/public-law-results-state.logic";
import { decisionsPageOptions } from "@/features/case-law/queries/decisions";
import { getTranslator } from "@/i18n/i18n-store";
import { pageTitle } from "@/lib/page-title";
import { SEARCH_UNAVAILABLE_STATUS } from "@/lib/public-law-api";
import {
  createLegalCollectionJsonLd,
  createPublicLawCanonicalUrl,
  createPublicLawHead,
} from "@/lib/public-law-seo";
import { routeLoadMode } from "@/lib/query-view.logic";
import { ensureRouteQueryData } from "@/lib/react-query";
import { ssrStatusHeaders } from "@/ssr-response-status";

import { PublicCaseLawIndexError } from "./-case-law-index-error";
import { PublicCaseLawIndex } from "./-case-law-index.page";
import { PublicCaseLawIndexPending } from "./-case-law-index.pending";
import { loadDecisionSearch, resultsOrOutage } from "./-case-law-route-helpers";
import type { CaseLawIndexSearch } from "./-case-law-search-schema";
import { searchSchema } from "./-case-law-search-schema";

const EMPTY_DECISIONS: readonly Decision[] = [];

const createCaseLawIndexDescription = (search: CaseLawIndexSearch): string => {
  const t = getTranslator();
  const range = decisionDateRange(search);
  const scope = [
    search.court,
    caseLawCountryScope(search.country),
    range.from,
    range.to,
  ]
    .filter(Boolean)
    .join(", ");
  if (scope) {
    return t("caseLaw.seo.scopedDescription", { scope });
  }

  return t("caseLaw.seo.description");
};

/**
 * The rows the document describes: what the crawler reads and what the
 * collection markup lists. Empty while a background load has not produced
 * that page yet, which only a reader with JavaScript ever sees.
 */
const pageDecisions = (
  page: { decisions: readonly Decision[] } | undefined,
): readonly Decision[] => page?.decisions ?? EMPTY_DECISIONS;

export const Route = createFileRoute("/law/cases/")({
  validateSearch: searchSchema,
  // Which questions are drawn, and which words a rewrite replaced, do not
  // change the rows, so neither sends the loader after them again.
  loaderDeps: ({
    search: { questions, rewrite, rewrittenFrom, filterNotice, ...search },
  }) => search,
  // This is a results screen, not an entry screen: with nothing to show
  // results for, the reader belongs on the home. A first visit also starts in
  // the jurisdiction the UI language points at, and the URL says so, so the
  // page and its links agree on the scope. A locale without a matching public
  // country uses the generated list's first entry. Both are server-side
  // redirects because this is a public SSR path: the throw becomes a real
  // HTTP redirect for crawlers and no-JS clients. The blank-page race that
  // no-beforeload-redirect guards against is specific to the client-only
  // _protected subtree.
  beforeLoad: async ({ context, search }) => {
    const { beforeLoadPublicCaseLawIndex } =
      await import("./-case-law-before-load");
    await beforeLoadPublicCaseLawIndex({ context, search });
  },
  loader: async ({ cause, context: { queryClient }, deps }) => {
    const scope =
      publicCaseLawCountryFromParam(deps.country) ??
      panic("The case-law route loaded without a launch-ready country.");
    const { createDecisionFiltersFromSearch: filtersFromSearch } =
      await loadDecisionSearch();
    // The default again: a loader has no browser storage to read the reader's
    // length from, and a reader who never changed it lands on the entry this
    // primes.
    const filters = filtersFromSearch(deps, {
      excerpt: DEFAULT_SEARCH_EXCERPT,
    });
    const pageSize = publicLawPageSize(deps.pageSize);
    const firstPageOptions = decisionsPageOptions({
      filters,
      page: 1,
      pageSize,
    });
    const shownPageOptions = decisionsPageOptions({
      filters,
      page: caseLawPageNumber(deps.page, pageSize),
      pageSize,
    });
    const mode = routeLoadMode({
      cause,
      hasCachedPages:
        queryClient.getQueryData(firstPageOptions.queryKey) !== undefined,
    });

    // A filter, a sort or a page step on a page that is already drawn: the
    // toolbar, the headers and the pager are all still correct, so awaiting
    // the new rows here would replace a live page with a skeleton for
    // nothing. The components hold the previous rows and swap them in place.
    if (mode === "background") {
      return {
        decisions: pageDecisions(
          queryClient.getQueryData(shownPageOptions.queryKey),
        ),
        search: PUBLIC_LAW_SEARCH_STATE.answered,
      };
    }

    // The search's description (its count, its facets) leaves with the pages
    // and is not awaited: the rows draw without it. The first page and the
    // page the URL names are read together, and a deep arrival finds them in
    // the cache `beforeLoad` filled.
    prefetchSearchDescription({ filters, queryClient });
    const decisionPages = await prefetchDecisionFacetsAfterSearch({
      country: scope,
      queryClient,
      search: resultsOrOutage(
        Promise.all([
          ensureRouteQueryData(queryClient, firstPageOptions),
          ensureRouteQueryData(queryClient, shownPageOptions),
        ]),
      ),
    });

    // The rows are one region of this page, so a search backend that cannot be
    // reached is that region's failure and not the route's: the box and the
    // filters are the URL's own and stay usable. Every other failure is still
    // the error boundary's.
    if (decisionPages === null) {
      return { decisions: [], search: PUBLIC_LAW_SEARCH_STATE.unavailable };
    }

    const [, shownPage] = decisionPages;
    return {
      decisions: pageDecisions(shownPage),
      search: PUBLIC_LAW_SEARCH_STATE.answered,
    };
  },
  // The document is drawn, but it lists nothing and the results it stands for
  // are still out there. 503 tells a crawler to come back for them instead of
  // recording this page as empty.
  headers: ({ loaderData }) =>
    loaderData?.search === PUBLIC_LAW_SEARCH_STATE.unavailable
      ? ssrStatusHeaders(SEARCH_UNAVAILABLE_STATUS)
      : undefined,
  head: ({ loaderData, match }) => {
    const t = getTranslator();
    const search = match.search;
    const title = pageTitle("common.caseLaw");
    const description = createCaseLawIndexDescription(search);
    const path = createCaseLawIndexPath(search);

    return createPublicLawHead({
      canonicalPath: publicCaseLawHubPathFor(match.search.country),
      description,
      jsonLd: createLegalCollectionJsonLd({
        t,
        canonicalUrl: createPublicLawCanonicalUrl(path),
        description,
        kind: "caseLaw",
        items: loaderData
          ? loaderData.decisions.map((decision) => ({
              name: decision.caseNumber,
              url: createPublicLawCanonicalUrl(
                createCaseLawDecisionPath(
                  createCaseLawDecisionRouteParams({
                    caseNumber: decision.caseNumber,
                    country: decision.country,
                    court: decision.court,
                    decisionId: decision.id,
                    language: decision.language,
                    languageAlternates: decision.languageAlternates,
                    slug: decision.slug,
                  }),
                ),
              ),
            }))
          : [],
        name: title,
      }),
      path,
      title,
      type: "website",
    });
  },
  // One page, two states. Only a cold arrival renders the pending one — a
  // filter, a sort or a page step keeps the page it is already on — and what
  // waits there is the page's own shell, with the faces of the box, the
  // toolbar and the pager and the grid in skeleton.
  component: PublicCaseLawIndex,
  errorComponent: PublicCaseLawIndexError,
  pendingComponent: PublicCaseLawIndexPending,
});
