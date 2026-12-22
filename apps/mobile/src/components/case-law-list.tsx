import { Suspense, use, useState, useTransition } from "react";

import { panic, Result } from "better-result";
import { FlatList, RefreshControl, ScrollView, View } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";
import { SEARCH_PAGE_END } from "@stll/api-contract/search";
import type { SearchPageEnd } from "@stll/api-contract/search";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { DecisionRow } from "@/components/decision-row";
import { EmptyCard } from "@/components/empty-state-screen";
import { useHeaderSearch } from "@/components/header-search";
import { LoadFailedCard } from "@/components/load-failure";
import { PagingFooter } from "@/components/retry-button";
import type { PagingState } from "@/components/retry-button";
import { listContentStyle } from "@/components/screen-content";
import { epochMilliseconds } from "@/connection/clock";
import type { ApiError, Load } from "@/state/api-request";
import {
  appendDecisionsPage,
  CASE_LAW_COUNTRIES,
  countryLabel,
  defaultCaseLawCountry,
  listDecisions,
  readNextDecisions,
} from "@/state/case-law";
import type { CaseLawCountry, DecisionsPage } from "@/state/case-law";
import { useAppColors } from "@/theme";

type DecisionsRequest = {
  readonly country: CaseLawCountry;
  readonly load: Promise<Load<DecisionsPage>>;
  readonly query: string;
};

/**
 * The case law of one jurisdiction: its newest decisions, or those matching
 * what was typed into the header's search field once typing paused, as the
 * web's case-law index lists them. A choice of jurisdiction heads the list.
 */
export const CaseLawList = ({ serverUrl }: { serverUrl: string }) => {
  const locale = useLocale();
  const { settledQuery } = useHeaderSearch();
  const query = settledQuery.slice(0, SEARCH_QUERY_MAX_LENGTH).trim();
  const [country, setCountry] = useState<CaseLawCountry>(() =>
    defaultCaseLawCountry(locale),
  );

  return (
    <CaseLawResults
      country={country}
      key={`${country}:${query}`}
      onCountry={setCountry}
      query={query}
      serverUrl={serverUrl}
    />
  );
};

const CaseLawResults = ({
  country,
  onCountry,
  query,
  serverUrl,
}: {
  country: CaseLawCountry;
  onCountry: (country: CaseLawCountry) => void;
  query: string;
  serverUrl: string;
}) => {
  const loadDecisions = async (): Promise<Load<DecisionsPage>> => ({
    loadedAt: epochMilliseconds(),
    result: await listDecisions({ country, fetch, query, serverUrl }),
  });
  const [request, setRequest] = useState<DecisionsRequest>(() => ({
    country,
    load: loadDecisions(),
    query,
  }));
  const [refreshing, startRefresh] = useTransition();
  const reload = () => {
    startRefresh(() => {
      setRequest({ country, load: loadDecisions(), query });
    });
  };

  return (
    <Suspense fallback={<Loader className="flex-1" />}>
      <LoadedDecisions
        onCountry={onCountry}
        onReload={reload}
        refreshing={refreshing}
        request={request}
        serverUrl={serverUrl}
      />
    </Suspense>
  );
};

/** The first page a request returned, continued as the list scrolls. */
const LoadedDecisions = ({
  onCountry,
  onReload,
  refreshing,
  request,
  serverUrl,
}: {
  onCountry: (country: CaseLawCountry) => void;
  onReload: () => void;
  refreshing: boolean;
  request: DecisionsRequest;
  serverUrl: string;
}) => {
  const { loadedAt, result } = use(request.load);
  return (
    <DecisionTimeline
      country={request.country}
      failure={Result.isError(result) ? result.error : undefined}
      firstPage={Result.isOk(result) ? result.value : undefined}
      // A new request starts the list over from its first page.
      key={loadedAt}
      onCountry={onCountry}
      onReload={onReload}
      query={request.query}
      refreshing={refreshing}
      serverUrl={serverUrl}
    />
  );
};

/**
 * Where a search that stopped on its budget ends: in place of "no results"
 * when it found nothing, under the results when it found some, as on the web.
 */
const SearchStoppedNote = ({ label }: { label: string }) => (
  <Text className="p-4 text-center" variant="caption">
    {label}
  </Text>
);

/**
 * An empty list: only a finished search found nothing. One that stopped found
 * nothing yet, and an empty page with a next one says nothing while the end
 * reader loads on past it.
 */
const NoDecisions = ({ end }: { end: SearchPageEnd }) => {
  const t = useTranslations("law");
  switch (end) {
    case SEARCH_PAGE_END.STOPPED:
      return <SearchStoppedNote label={t("searchStopped")} />;
    case SEARCH_PAGE_END.MORE:
      return null;
    case SEARCH_PAGE_END.COMPLETE:
      return (
        <EmptyCard description={t("noResultsHint")} title={t("noResults")} />
      );
    default:
      end satisfies never;
      return panic("Unhandled search page end");
  }
};

const DecisionTimeline = ({
  country,
  failure,
  firstPage,
  onCountry,
  onReload,
  query,
  refreshing,
  serverUrl,
}: {
  country: CaseLawCountry;
  failure: ApiError | undefined;
  firstPage: DecisionsPage | undefined;
  onCountry: (country: CaseLawCountry) => void;
  onReload: () => void;
  query: string;
  refreshing: boolean;
  serverUrl: string;
}) => {
  const t = useTranslations("law");
  const colors = useAppColors();
  const [decisions, setDecisions] = useState(firstPage?.decisions ?? []);
  const [cursor, setCursor] = useState(firstPage?.nextCursor ?? null);
  const [end, setEnd] = useState(firstPage?.end ?? SEARCH_PAGE_END.COMPLETE);
  const [more, setMore] = useState<PagingState>("idle");

  const loadMore = async () => {
    if (cursor === null || more === "loading") {
      return;
    }
    setMore("loading");
    const next = await readNextDecisions(
      cursor,
      async (at) =>
        await listDecisions({ country, cursor: at, fetch, query, serverUrl }),
    );
    if (Result.isOk(next)) {
      setDecisions((loaded) =>
        appendDecisionsPage(loaded, next.value.decisions),
      );
      setCursor(next.value.nextCursor);
      setEnd(next.value.end);
      setMore("idle");
      return;
    }
    setMore("failed");
  };

  return (
    <FlatList
      contentContainerStyle={listContentStyle(decisions.length === 0)}
      // The header is the platform's translucent bar; the list scrolls under it.
      contentInsetAdjustmentBehavior="automatic"
      data={decisions}
      keyExtractor={(decision) => decision.id}
      keyboardDismissMode="on-drag"
      ListEmptyComponent={
        failure === undefined ? (
          <NoDecisions end={end} />
        ) : (
          <LoadFailedCard
            error={failure}
            onRetry={onReload}
            retryLabel={t("retry")}
            title={t("loadFailed")}
          />
        )
      }
      ListFooterComponent={
        <>
          <PagingFooter
            label={t("retry")}
            onRetry={() => {
              void loadMore();
            }}
            state={more}
          />
          {end === SEARCH_PAGE_END.STOPPED && decisions.length > 0 && (
            <SearchStoppedNote label={t("searchStopped")} />
          )}
        </>
      }
      ListHeaderComponent={
        <View className="gap-2 pb-1">
          <ScrollView
            alwaysBounceVertical={false}
            accessibilityRole="tablist"
            contentContainerStyle={{ gap: 6 }}
            horizontal
            showsHorizontalScrollIndicator={false}
          >
            {CASE_LAW_COUNTRIES.map((option) => (
              <Button
                accessibilityState={{ selected: option === country }}
                key={option}
                onPress={() => {
                  if (option !== country) {
                    onCountry(option);
                  }
                }}
                size="sm"
                variant={option === country ? "secondary" : "ghost"}
              >
                {countryLabel(option)}
              </Button>
            ))}
          </ScrollView>
          {query === "" ? <Text variant="section">{t("newest")}</Text> : null}
        </View>
      }
      onEndReached={() => {
        void loadMore();
      }}
      onEndReachedThreshold={0.5}
      refreshControl={
        <RefreshControl
          onRefresh={onReload}
          refreshing={refreshing}
          tintColor={colors.muted}
        />
      }
      renderItem={({ item }) => <DecisionRow decision={item} />}
    />
  );
};
