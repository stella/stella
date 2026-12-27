import type { QueryClient } from "@tanstack/react-query";

import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";
import { statuteListSortIsBounded } from "@stll/api-contract/statute-list-sort";
import {
  createStatuteIndexPath,
  createStatutePath,
  createStatuteRouteParams,
} from "@stll/api-contract/statute-route";

import {
  publicLawPageIndex,
  publicLawPageNumber,
  publicLawPageSearchValue,
  publicLawPageSize,
  publicLawPagesToWalk,
  reachablePublicLawPage,
} from "@/components/public-law-table/public-law-pagination.logic";
import { createStatuteFilters } from "@/features/statutes/open-statute-match";
import {
  statuteFacetsOptions,
  type StatuteListFilters,
  type StatuteListItem,
  statutesInfiniteOptions,
} from "@/features/statutes/queries/statutes";
import { readStatuteIntent } from "@/features/statutes/statute-index-search.logic";
import type { StatutesIndexSearch } from "@/features/statutes/statute-index-search.schema";
import { getTranslator } from "@/i18n/i18n-store";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { pageTitle } from "@/lib/page-title";
import {
  createLegalCollectionJsonLd,
  createPublicLawCanonicalUrl,
  createPublicLawHead,
} from "@/lib/public-law-seo";
import { routeLoadMode } from "@/lib/query-view.logic";
import {
  ensureRouteInfiniteQueryData,
  prefetchRouteQuery,
} from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * What the list asks the corpus for: the entry, narrowed by the filters, in
 * the column order the address names while a year bounds it. An address
 * carrying an order but no year (edited by hand) reads the default order
 * rather than a request the API refuses.
 */
export const createStatuteListFilters = (
  country: string,
  search: StatutesIndexSearch,
): StatuteListFilters => ({
  ...createStatuteFilters(country, readStatuteIntent(country, search.q)),
  ...(search.type === undefined ? {} : { documentType: search.type }),
  ...(search.validity === undefined ? {} : { validity: search.validity }),
  ...(search.year === undefined ? {} : { year: search.year }),
  ...(search.order === undefined || !statuteListSortIsBounded(search)
    ? {}
    : { sort: search.order }),
});

/**
 * The page the document describes: its rows are what the crawler reads and
 * what the collection markup lists.
 */
const shownStatutes = (
  walked: { pages: readonly { items: StatuteListItem[] }[] } | undefined,
  page: number | undefined,
): StatuteListItem[] => {
  if (walked === undefined) {
    return [];
  }
  const shown = walked.pages.at(
    publicLawPageIndex(publicLawPageNumber(page), walked.pages.length),
  );
  return shown ? shown.items : [];
};

type LoadPublicStatutesIndexOptions = {
  cause: "enter" | "preload" | "stay";
  country: string;
  queryClient: QueryClient;
  search: StatutesIndexSearch;
};

export const loadPublicStatutesIndex = async ({
  cause,
  country,
  queryClient,
  search,
}: LoadPublicStatutesIndexOptions) => {
  const intent = readStatuteIntent(country, search.q);
  // Full-text runs after hydration so the API receives the visitor's peer address.
  if (intent.type === "text") {
    return { statutes: [] };
  }

  // The type filter's choices: warmed, never awaited, so a slow facet read
  // cannot hold the list back.
  detached(
    prefetchRouteQuery(
      queryClient,
      statuteFacetsOptions(country.toUpperCase()),
      (error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "loadPublicStatutesIndex:failure",
          scope: {
            type: "handler",
            handlerId: "loadPublicStatutesIndex:failure",
          },
        });
      },
    ),
    "statutes.facets-prefetch",
  );
  const options = statutesInfiniteOptions(
    createStatuteListFilters(country, search),
    publicLawPageSize(search.pageSize),
  );
  const cached = queryClient.getQueryData(options.queryKey);

  // A filter, a search or a page step on a list that is already drawn: the
  // components hold the previous rows and swap them in place, so awaiting
  // here would only replace a live page with a skeleton.
  if (
    routeLoadMode({ cause, hasCachedPages: cached !== undefined }) ===
    "background"
  ) {
    return { statutes: shownStatutes(cached, search.page) };
  }

  // `beforeLoad` has already walked a deep link's chain, so this is a cache
  // read for that case and the first fetch otherwise.
  const walked = cached?.pages.length ?? 0;
  const wanted = publicLawPageNumber(search.page);
  const pages = await ensureRouteInfiniteQueryData(
    queryClient,
    resourceQueryOptions(
      {
        ...options,
        ...(wanted > 1 &&
          wanted > walked && { pages: publicLawPagesToWalk(wanted, walked) }),
      },
      { type: "independent" },
    ),
  );

  return { statutes: shownStatutes(pages, search.page) };
};

export const resolveReachableStatutesIndexPage = async ({
  country,
  queryClient,
  search,
}: {
  country: string;
  queryClient: QueryClient;
  search: StatutesIndexSearch;
}): Promise<number | undefined> => {
  if (readStatuteIntent(country, search.q).type === "text") {
    return search.page;
  }
  const options = statutesInfiniteOptions(
    createStatuteListFilters(country, search),
    publicLawPageSize(search.pageSize),
  );
  const walked = queryClient.getQueryData(options.queryKey)?.pages.length ?? 0;
  const wanted = publicLawPageNumber(search.page);
  let reached = walked;
  if (wanted > 1 && wanted > walked) {
    const chain = await ensureRouteInfiniteQueryData(
      queryClient,
      resourceQueryOptions(
        {
          ...options,
          pages: publicLawPagesToWalk(wanted, walked),
        },
        { type: "independent" },
      ),
    );
    reached = chain.pages.length;
  }
  return publicLawPageSearchValue(reachablePublicLawPage(wanted, reached));
};

const createStatutesIndexPath = (
  country: string,
  { q }: StatutesIndexSearch,
): `/law/${string}` => {
  const path = createStatuteIndexPath(country);

  return q ? `${path}?q=${encodeURIComponent(q)}` : path;
};

type StatutesIndexHeadOptions = {
  country: string;
  search: StatutesIndexSearch;
  /** `undefined` where the route has no loaded page to name. */
  statutes:
    | readonly Pick<
        StatuteListItem,
        "country" | "documentType" | "eli" | "id" | "slug" | "title"
      >[]
    | undefined;
};

/**
 * The document head of the list. It names every act it lists, so it lives
 * with the loader and not with the route, which every visit loads.
 */
export const createStatutesIndexHead = ({
  country,
  search,
  statutes,
}: StatutesIndexHeadOptions) => {
  const t = getTranslator();
  const title = pageTitle("statutes.title");
  const description = t("statutes.description");
  const path = createStatutesIndexPath(country, search);

  return createPublicLawHead({
    description,
    indexing: search.q === undefined ? "default" : "noindex",
    jsonLd: createLegalCollectionJsonLd({
      t,
      canonicalUrl: createPublicLawCanonicalUrl(path),
      description,
      kind: "statutes",
      items:
        statutes === undefined
          ? []
          : statutes.map((statute) => ({
              name: statuteDisplayLabel(statute).text,
              url: createPublicLawCanonicalUrl(
                createStatutePath(
                  createStatuteRouteParams({
                    country: statute.country,
                    documentId: statute.id,
                    eli: statute.eli,
                    slug: statute.slug,
                    version: null,
                  }),
                ),
              ),
            })),
      name: title,
    }),
    path,
    title,
    type: "website",
  });
};
