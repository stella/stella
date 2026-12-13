import type { QueryClient } from "@tanstack/react-query";
import { notFound, redirect } from "@tanstack/react-router";

import { DEFAULT_SEARCH_EXCERPT } from "@stll/api-contract/search";

import {
  publicLawPageSearchValue,
  publicLawPageSize,
} from "@/components/public-law-table/public-law-route-pagination.logic";
import { hasActiveCaseLawFilter } from "@/features/case-law/case-law-index-search.logic";
import { toCaseLawCountryParam } from "@/features/case-law/case-law-jurisdiction";
import {
  caseLawLandingPage,
  caseLawPageEvidence,
  caseLawPageNumber,
} from "@/features/case-law/case-law-route-pages.logic";
import { prefetchSearchDescription } from "@/features/case-law/decision-filter-facets";
import {
  decisionFilterValidationOptions,
  decisionsPageOptions,
} from "@/features/case-law/queries/decisions";
import { getMessageLocale } from "@/i18n/i18n-store";
import { resolveCaseLawRouteCountry } from "@/lib/case-law-route";
import { ensureRouteQueryData } from "@/lib/react-query";

import { correctedCaseLawFilterSearch } from "./-case-law-filter-scope.logic";
import { loadDecisionSearch, resultsOrOutage } from "./-case-law-route-helpers";
import type { CaseLawIndexSearch } from "./-case-law-search-schema";

export const beforeLoadPublicCaseLawIndex = async ({
  context: { queryClient },
  search,
}: {
  context: { queryClient: QueryClient };
  search: CaseLawIndexSearch;
}) => {
  const country = resolveCaseLawRouteCountry({
    country: search.country,
    locale: getMessageLocale(),
  });
  if (country === null) {
    notFound({ throw: true });
    return;
  }
  const countryParam = toCaseLawCountryParam(country);

  if (
    search.court !== undefined ||
    search.lang !== undefined ||
    search.type !== undefined ||
    search.sourceId !== undefined
  ) {
    const validation = await resultsOrOutage(
      ensureRouteQueryData(
        queryClient,
        decisionFilterValidationOptions({
          country,
          court: search.court,
          lang: search.lang,
          type: search.type,
          sourceId: search.sourceId,
        }),
      ),
    );
    if (validation !== null && validation.removed.length > 0) {
      redirect({
        to: "/law/cases",
        search: (previous) =>
          correctedCaseLawFilterSearch({
            search: previous,
            country,
            validation,
          }) ?? previous,
        replace: true,
        throw: true,
      });
    }
  }

  // Only a request that names nothing goes home; a jurisdiction alone is
  // the browse slice the home's country links and the crawler follow.
  if (
    search.q === undefined &&
    search.country === undefined &&
    !hasActiveCaseLawFilter(search)
  ) {
    redirect({
      to: "/law",
      search: { country: countryParam },
      replace: true,
      throw: true,
    });
  }

  const pageSize = publicLawPageSize(search.pageSize);
  const wanted = caseLawPageNumber(search.page, pageSize);
  let reached = wanted;
  const { createDecisionFiltersFromSearch: filtersFromSearch } =
    await loadDecisionSearch();
  const filters = filtersFromSearch(
    { ...search, country: countryParam },
    { excerpt: DEFAULT_SEARCH_EXCERPT },
  );
  const firstPageOptions = decisionsPageOptions({
    filters,
    page: 1,
    pageSize,
  });

  if (wanted > 1) {
    prefetchSearchDescription({ filters, queryClient });
    const readPage = async (page: number) =>
      await resultsOrOutage(
        ensureRouteQueryData(
          queryClient,
          decisionsPageOptions({ filters, page, pageSize }),
        ),
      );
    const [firstPage] = await Promise.all([
      resultsOrOutage(ensureRouteQueryData(queryClient, firstPageOptions)),
      readPage(wanted),
    ]);
    if (firstPage !== null) {
      reached = await caseLawLandingPage({
        evidenceOn: async (page) => {
          const read = await readPage(page);
          return read === null
            ? { type: "unknown" }
            : caseLawPageEvidence(read);
        },
        pageSize,
        total: firstPage.total,
        wanted,
      });
    }
  }
  const page = publicLawPageSearchValue(reached);
  if (search.country !== countryParam || search.page !== page) {
    redirect({
      to: "/law/cases",
      search: { ...search, country: countryParam, page },
      replace: true,
      throw: true,
    });
  }
};
