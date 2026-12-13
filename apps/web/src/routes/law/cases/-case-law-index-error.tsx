import { lazy, Suspense, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";

import { QuerySuspenseBoundary } from "@/components/query-suspense-boundary";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  activeCaseLawFilterCount,
  decisionDateRange,
  dropCaseLawFilters,
  validDecisionDate,
  withQuery,
} from "@/features/case-law/case-law-index-search.logic";
import { decisionFilterFacets } from "@/features/case-law/decision-filter-facets.logic";
import {
  caseLawDecisionKeys,
  decisionFacetsOptions,
} from "@/features/case-law/queries/decisions";
import { getMessageLocale } from "@/i18n/i18n-store";
import { resolveCaseLawRouteCountry } from "@/lib/case-law-route";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { PublicLawListFailure } from "@/routes/law/-components/public-law-list-failure";

const LazyDecisionFilterPopover = lazy(async () => {
  const module =
    await import("@/features/case-law/components/decision-filter-popover");
  return { default: module.DecisionFilterPopover };
});

const LazyCaseLawErrorSearch = lazy(async () => {
  const [{ PublicLawSearch }, { useCaseLawAskScope }] = await Promise.all([
    import("@/components/public-law-search"),
    import("@/features/case-law/components/case-law-search"),
  ]);
  const CaseLawErrorSearch = ({
    country,
    maxLength,
    onQueryChange,
    onSubmit,
    placeholder,
    query,
    searchLabel,
  }: {
    country: string;
    maxLength: number;
    onQueryChange: (value: string) => void;
    onSubmit: () => void;
    placeholder: string;
    query: string;
    searchLabel: string;
  }) => {
    const askScope = useCaseLawAskScope(country);
    return (
      <PublicLawSearch
        askScope={askScope}
        maxLength={maxLength}
        onQueryChange={onQueryChange}
        onSubmit={onSubmit}
        placeholder={placeholder}
        query={query}
        searchLabel={searchLabel}
      />
    );
  };
  return { default: CaseLawErrorSearch };
});

/** The route boundary reads only URL controls and independent corpus facets. */
export const PublicCaseLawIndexError = (props: ErrorComponentProps) => {
  const t = useTranslations();
  const search = useSearch({ from: "/law/cases/", select: (value) => value });
  const navigate = useNavigate({ from: "/law/cases/" });
  const queryClient = useQueryClient();
  const country = resolveCaseLawRouteCountry({
    country: search.country,
    locale: getMessageLocale(),
  });
  const [query, setQuery] = useState(search.q ?? "");
  const facetsQuery = useQuery({
    ...decisionFacetsOptions(country ?? ""),
    enabled: country !== null,
  });
  const facetsView = queryView(facetsQuery);
  useQueryViewError(facetsView, "PublicCaseLawIndexError.facets:failure");
  const facets = decisionFilterFacets({
    browse:
      facetsView.type === "items"
        ? facetsView.items
        : {
            country: [],
            court: [],
            year: [],
          },
    search: null,
  });
  const recoverSearch = (next: typeof search) => {
    detached(
      navigate({ search: { ...next, page: undefined } }),
      "cases.error-navigate",
    );
  };

  return (
    <main className="flex min-h-0 flex-1 flex-col gap-4 p-4">
      <h1 className="sr-only">{t("common.caseLaw")}</h1>
      <QuerySuspenseBoundary
        area="case-law-index-error-search"
        errorFallback={() => null}
        suspenseFallback={null}
      >
        <LazyCaseLawErrorSearch
          country={country ?? ""}
          maxLength={SEARCH_QUERY_MAX_LENGTH}
          onQueryChange={setQuery}
          onSubmit={() => recoverSearch(withQuery(search, query))}
          placeholder={t("caseLaw.searchPlaceholder")}
          query={query}
          searchLabel={t("caseLaw.searchLabel")}
        />
      </QuerySuspenseBoundary>
      <QueryViewFeedback view={facetsView} />
      <Suspense fallback={null}>
        <LazyDecisionFilterPopover
          activeFilterCount={activeCaseLawFilterCount(search)}
          dateRange={decisionDateRange(search)}
          rail={{ type: "ready", facets }}
          onDateRangeChange={(range) =>
            recoverSearch({
              ...dropCaseLawFilters(withQuery(search, query), [
                "from",
                "to",
                "year",
              ]),
              from: validDecisionDate(range.from),
              to: validDecisionDate(range.to),
            })
          }
          onSelect={(key, value) =>
            recoverSearch(
              value === undefined
                ? dropCaseLawFilters(withQuery(search, query), [key])
                : { ...withQuery(search, query), [key]: value },
            )
          }
          selection={{
            court: search.court,
            lang: search.lang,
            sourceId: search.sourceId,
            type: search.type,
          }}
        />
      </Suspense>
      <PublicLawListFailure
        {...props}
        reset={() => {
          detached(
            (async () => {
              await queryClient.resetQueries({
                queryKey: caseLawDecisionKeys.all,
                predicate: ({ state }) => state.status === "error",
              });
              await navigate({ search, replace: true });
            })(),
            "cases.error-retry",
          );
        }}
      />
    </main>
  );
};
