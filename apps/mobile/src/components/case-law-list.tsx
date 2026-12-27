import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { FlatList, RefreshControl } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";
import { SEARCH_PAGE_END } from "@stll/api-contract/search";
import { ListGroupHeader, listPlace } from "@stll/ui/list";
import { Loader } from "@stll/ui/loader";

import { ChoiceMenu } from "@/components/choice-menu";
import { DecisionRow } from "@/components/decision-row";
import { useHeaderSearch } from "@/components/header-search";
import { LoadFailedCard } from "@/components/load-failure";
import { NoDecisions, SearchStoppedNote } from "@/components/no-decisions";
import { PagingFooter } from "@/components/retry-button";
import type { PagingState } from "@/components/retry-button";
import { listContentStyle } from "@/components/screen-content";
import { epochMilliseconds } from "@/connection/clock";
import type { ApiError, Load } from "@/state/api-request";
import {
  appendDecisionsPage,
  CASE_LAW_COUNTRIES,
  caseLawRegion,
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
 * web's legal database lists them. The jurisdiction is chosen beside the
 * list's heading.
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
          <NoDecisions end={end} query={query} />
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
        <ListGroupHeader
          action={
            <ChoiceMenu
              onChange={onCountry}
              options={CASE_LAW_COUNTRIES.map((option) => ({
                label: t(`country.${caseLawRegion(option)}`),
                value: option,
              }))}
              title={t("countryTitle")}
              value={country}
            />
          }
          first
        >
          {query === "" ? t("newest") : undefined}
        </ListGroupHeader>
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
      renderItem={({ index, item }) => (
        <DecisionRow
          decision={item}
          place={listPlace(index, decisions.length)}
        />
      )}
    />
  );
};
