import { useReducer, useRef, useState } from "react";

import { Result } from "better-result";
import { useRouter } from "expo-router";
import { FlatList, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import {
  ListGroupAction,
  ListGroupHeader,
  ListItem,
  ListItemContent,
  ListItemMedia,
  listPlace,
  ListSurface,
} from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { DecisionRow } from "@/components/decision-row";
import { EmptyCard, screenStyles } from "@/components/empty-state-screen";
import { EntityRow } from "@/components/entity-row";
import { LoadFailedCard } from "@/components/load-failure";
import { MatterTile } from "@/components/matter-tile";
import { useRecentSearches } from "@/components/use-recent-searches";
import type { RecentSearchesAccount } from "@/components/use-recent-searches";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { HistoryIcon, XIcon } from "@/icons.gen";
import {
  IDLE_SEARCH,
  NO_QUALIFIERS,
  qualifierChips,
  SEARCH_DEBOUNCE_MS,
  searchResultRoute,
  searchStella,
  searchText,
  searchViewReducer,
  shownPage,
  toggleQualifier,
} from "@/state/search";
import type {
  QualifierChip,
  SearchQualifiers,
  SearchResult,
  SearchResultType,
  SearchView,
} from "@/state/search";
import { useAppColors, useUiColors } from "@/theme";

/** The catalogue key naming each result type on its chip. */
const TYPE_LABELS = {
  document: "document",
  matter: "matter",
  task: "task",
  "case-law": "caseLaw",
  chat: "chat",
  folder: "folder",
  message: "message",
  link: "link",
} as const satisfies Record<SearchResultType, string>;

/**
 * Search across stella, as GitHub's app searches GitHub: a field with a
 * clear button, the recent searches under it while it is empty, and once
 * something is typed, chips that narrow the search by result type and
 * matter, and the results, each opening the screen its kind already has.
 */
const SearchScreen = () => {
  const { state } = useSession();
  if (state.status !== "signed-in") {
    return null;
  }
  const session = state.source.session();
  if (session === undefined) {
    return null;
  }
  const account = { serverUrl: session.serverUrl, userId: session.userId };
  // One screen per account, so nothing typed or picked carries over to another.
  return (
    <SearchStella
      key={`${account.serverUrl} ${account.userId}`}
      account={account}
      source={state.source}
    />
  );
};

export default SearchScreen;

const SearchStella = ({
  account,
  source,
}: {
  account: RecentSearchesAccount;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("search");
  const router = useRouter();
  const colors = useAppColors();
  const ui = useUiColors();
  const { end } = useSession();
  const recents = useRecentSearches(source, account);
  const [query, setQuery] = useState("");
  const [qualifiers, setQualifiers] = useState(NO_QUALIFIERS);
  const [matterNames, setMatterNames] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [view, dispatch] = useReducer(searchViewReducer, IDLE_SEARCH);
  const tickets = useRef(0);
  const pause = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useMountEffect(() => () => {
    clearTimeout(pause.current);
  });

  // Every search takes the next ticket; only the latest one's answer shows.
  const run = (text: string, narrowed: SearchQualifiers) => {
    clearTimeout(pause.current);
    tickets.current += 1;
    const ticket = tickets.current;
    if (searchText(text) === "") {
      dispatch({ type: "reset", ticket });
      return;
    }
    dispatch({ type: "start", ticket });
    void (async () => {
      const result = await searchStella({
        fetch,
        qualifiers: narrowed,
        query: text,
        source,
      });
      if (Result.isError(result) && result.error._tag === "SignedOutError") {
        end(source);
      }
      dispatch({ type: "answer", result, ticket });
    })();
  };

  const edit = (text: string) => {
    setQuery(text);
    clearTimeout(pause.current);
    if (searchText(text) === "") {
      run(text, qualifiers);
      return;
    }
    pause.current = setTimeout(() => {
      run(text, qualifiers);
    }, SEARCH_DEBOUNCE_MS);
  };

  const clear = () => {
    setQuery("");
    setQualifiers(NO_QUALIFIERS);
    run("", NO_QUALIFIERS);
  };

  const pick = (chip: QualifierChip) => {
    const next = toggleQualifier(qualifiers, chip);
    if (chip.kind === "matter") {
      setMatterNames((names) => new Map(names).set(chip.value, chip.label));
    }
    setQualifiers(next);
    run(query, next);
  };

  const open = (result: SearchResult) => {
    recents.remember(query);
    router.push(searchResultRoute(result));
  };

  const searching = searchText(query) !== "";
  const page = shownPage(view);
  const chips = searching ? qualifierChips(page, qualifiers, matterNames) : [];

  return (
    <SafeAreaView
      edges={["top", "left", "right"]}
      style={[screenStyles.screen, { backgroundColor: colors.background }]}
    >
      <View
        className="flex-row items-center gap-3 px-4 pt-2 pb-3"
        style={screenStyles.readable}
      >
        <View className="flex-1 justify-center">
          <Input
            accessibilityLabel={t("placeholder")}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            className="pe-10"
            onChangeText={edit}
            onSubmitEditing={() => {
              recents.remember(query);
              run(query, qualifiers);
            }}
            placeholder={t("placeholder")}
            returnKeyType="search"
            type="search"
            value={query}
          />
          {query === "" ? null : (
            <Button
              accessibilityLabel={t("clear")}
              className="absolute end-1"
              onPress={clear}
              size="icon-sm"
              variant="ghost"
            >
              <XIcon color={ui.mutedForeground} size={16} />
            </Button>
          )}
        </View>
        <Button
          hitSlop={8}
          onPress={() => {
            router.back();
          }}
          size="inline"
          variant="link"
        >
          <Text variant="label">{t("cancel")}</Text>
        </Button>
      </View>
      {chips.length === 0 ? null : (
        <QualifierChips chips={chips} onPick={pick} />
      )}
      {searching ? (
        <SearchResults
          onOpen={open}
          onRetry={() => {
            run(query, qualifiers);
          }}
          query={searchText(query)}
          view={view}
        />
      ) : (
        <RecentSearches
          onClear={recents.clear}
          onRun={(recent) => {
            setQuery(recent);
            recents.remember(recent);
            run(recent, qualifiers);
          }}
          searches={recents.searches}
        />
      )}
    </SafeAreaView>
  );
};

/** The chips that narrow the search, in one row that scrolls sideways. */
const QualifierChips = ({
  chips,
  onPick,
}: {
  chips: readonly QualifierChip[];
  onPick: (chip: QualifierChip) => void;
}) => {
  const t = useTranslations("search");

  return (
    <View accessibilityLabel={t("filters")} className="pb-3">
      <ScrollView
        contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}
        horizontal
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
      >
        {chips.map((chip) => (
          <Button
            accessibilityRole="checkbox"
            accessibilityState={{ checked: chip.picked }}
            key={`${chip.kind}:${chip.value}`}
            onPress={() => {
              onPick(chip);
            }}
            size="chip"
            variant={chip.picked ? "default" : "outline"}
          >
            {chip.kind === "type"
              ? t(`type.${TYPE_LABELS[chip.value]}`)
              : chip.label}
          </Button>
        ))}
      </ScrollView>
    </View>
  );
};

/** The recent searches, newest first, each searched again on a tap. */
const RecentSearches = ({
  onClear,
  onRun,
  searches,
}: {
  onClear: () => void;
  onRun: (query: string) => void;
  searches: readonly string[];
}) => {
  const t = useTranslations("search");
  const ui = useUiColors();

  if (searches.length === 0) {
    return (
      <View className="px-4 pt-4" style={screenStyles.readable}>
        <Text variant="caption">{t("hint")}</Text>
      </View>
    );
  }
  return (
    <FlatList
      contentContainerStyle={[screenStyles.readable, { paddingHorizontal: 16 }]}
      data={searches}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      keyExtractor={(search) => search}
      ListHeaderComponent={
        <ListGroupHeader
          action={
            <ListGroupAction onPress={onClear}>
              {t("clearRecent")}
            </ListGroupAction>
          }
          first
        >
          {t("recent")}
        </ListGroupHeader>
      }
      renderItem={({ index, item: search }) => (
        <ListSurface place={listPlace(index, searches.length)}>
          <ListItem
            media={
              <ListItemMedia>
                <HistoryIcon color={ui.mutedForeground} size={16} />
              </ListItemMedia>
            }
            onPress={() => {
              onRun(search);
            }}
          >
            <ListItemContent title={search} />
          </ListItem>
        </ListSurface>
      )}
    />
  );
};

/** The results of the latest search, or why there are none. */
const SearchResults = ({
  onOpen,
  onRetry,
  query,
  view,
}: {
  onOpen: (result: SearchResult) => void;
  onRetry: () => void;
  query: string;
  view: SearchView;
}) => {
  const t = useTranslations("search");
  const page = shownPage(view);

  if (view.status === "failed") {
    return (
      <View className="px-4" style={screenStyles.readable}>
        <LoadFailedCard
          error={view.error}
          onRetry={onRetry}
          retryLabel={t("retry")}
          title={t("loadFailed")}
        />
      </View>
    );
  }
  if (page === null) {
    return <Loader className="flex-1" />;
  }
  if (page.results.length === 0 && view.status === "loaded") {
    return (
      <View className="px-4" style={screenStyles.readable}>
        <EmptyCard
          description={t("noResults", { query })}
          title={t("noResultsTitle")}
        />
      </View>
    );
  }
  return (
    <FlatList
      contentContainerStyle={[screenStyles.readable, { paddingHorizontal: 16 }]}
      data={page.results}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      keyExtractor={(result) => result.key}
      ListHeaderComponent={
        view.status === "loading" ? <Loader className="py-2" /> : undefined
      }
      renderItem={({ index, item: result }) => (
        <SearchResultRow
          place={listPlace(index, page.results.length)}
          onPress={() => {
            onOpen(result);
          }}
          result={result}
        />
      )}
    />
  );
};

/**
 * One result in the row its kind has elsewhere: a decision as the legal
 * database lists it, anything else as a matter lists its items, with the
 * matter it sits in under its name.
 */
const SearchResultRow = ({
  onPress,
  place,
  result,
}: {
  onPress: () => void;
  place: ListPlace;
  result: SearchResult;
}) => {
  if (result.kind === "case-law") {
    return (
      <DecisionRow
        decision={{
          caseNumber: result.caseNumber,
          court: result.court,
          decisionDate: result.decisionDate,
          decisionType: null,
          id: result.decisionId,
          preview: result.preview,
        }}
        onPress={onPress}
        place={place}
      />
    );
  }
  const kind = result.kind === "entity" ? result.entityKind : result.kind;
  return (
    <EntityRow
      depth={0}
      description={result.kind === "matter" ? undefined : result.matterName}
      place={place}
      entity={{
        createdAt: result.updatedAt,
        createdBy: null,
        entityId: idOf(result),
        format: result.kind === "entity" ? result.format : undefined,
        kind,
        name: result.title,
        parentId: null,
        status: null,
        updatedAt: result.updatedAt,
      }}
      folder={null}
      leadingIcon={
        result.kind === "matter" ? (
          <MatterTile
            matter={{
              id: result.workspaceId,
              color: result.color,
              name: result.title,
            }}
          />
        ) : undefined
      }
      onPress={onPress}
    />
  );
};

/** The id of what a result stands for: the item, the matter or the thread. */
const idOf = (result: Exclude<SearchResult, { kind: "case-law" }>): string => {
  if (result.kind === "entity") {
    return result.entityId;
  }
  return result.kind === "matter" ? result.workspaceId : result.threadId;
};
