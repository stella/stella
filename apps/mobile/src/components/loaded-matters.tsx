import { use } from "react";

import { Result } from "better-result";
import { useRouter } from "expo-router";
import {
  FlatList,
  Platform,
  RefreshControl,
  SectionList,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocale, useTranslations } from "use-intl";

import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { ListGroupHeader, listPlace } from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";
import { Text } from "@stll/ui/text";

import { ChoiceMenu } from "@/components/choice-menu";
import { DisclosureIcon } from "@/components/direction-icons";
import { EmptyCard } from "@/components/empty-state-screen";
import { FirstUsePage, MattersPreview } from "@/components/first-use-page";
import { useHeaderSearch } from "@/components/header-search";
import { LoadFailedCard } from "@/components/load-failure";
import { MatterRow } from "@/components/matter-row";
import { useMattersView } from "@/components/matters-view";
import { useCan } from "@/components/role";
import { listContentStyle } from "@/components/screen-content";
import type { AccessTokenSource } from "@/connection/session";
import type { ApiError } from "@/state/api-request";
import type { MattersLoad, MatterSummary } from "@/state/matters";
import { groupByClient } from "@/state/matters-groups";
import type { Timer } from "@/state/timers";
import { useAppColors } from "@/theme";

/**
 * The matters a load returned, or why it could not, with pull-to-refresh
 * either way. The one worked on last opens the screen; the others stand under
 * their clients, unless the choice beside the first heading says otherwise.
 * A client's heading folds its matters away; a search shows every match,
 * folded or not. Each row's swipe works the matter's timer, once the
 * timers have loaded.
 */
export const LoadedMatters = ({
  load,
  onReload,
  refreshing,
  source,
  timers,
}: {
  load: Promise<MattersLoad>;
  onReload: () => void;
  refreshing: boolean;
  source: AccessTokenSource;
  timers: Promise<Result<Timer[], ApiError>>;
}) => {
  const t = useTranslations("matters");
  const { bottom } = useSafeAreaInsets();
  const { query } = useHeaderSearch();
  const { collapsed, groupBy, setGroupBy, toggleGroup } = useMattersView();
  const router = useRouter();
  const locale = useLocale();
  const colors = useAppColors();
  const { result } = use(load);
  const loadedTimers = use(timers);

  // The session provider is already returning to sign-in.
  if (Result.isError(result) && result.error._tag === "SignedOutError") {
    return null;
  }

  const found = Result.isOk(result) ? matching(result.value, query) : [];
  const searching = query.trim() !== "";
  // The matter worked on last opens the screen, and is not listed again.
  const [first, ...others] = found;
  const lead = searching || !hasActivity(first) ? undefined : first;
  const matters = lead === undefined ? found : others;
  const unused = Result.isOk(result) && result.value.length === 0 && !searching;
  const openArchived = () => {
    router.push("/archived-matters");
  };
  const empty = Result.isOk(result) ? (
    <NoMatters onOpenArchived={openArchived} query={query.trim()} />
  ) : (
    <LoadFailedCard
      error={result.error}
      onRetry={onReload}
      retryLabel={t("retry")}
      title={t("loadFailed")}
    />
  );
  const row = (
    matter: MatterSummary,
    underClient: boolean,
    place: ListPlace | "lead",
  ) => (
    <MatterRow
      // The lead is no list item: another matter there is another row.
      key={matter.id}
      matter={matter}
      place={place}
      source={source}
      timers={Result.isOk(loadedTimers) ? loadedTimers.value : null}
      underClient={underClient}
    />
  );
  const refreshControl = (
    <RefreshControl
      onRefresh={onReload}
      refreshing={refreshing}
      tintColor={colors.muted}
    />
  );

  const grouping = (
    <ChoiceMenu
      action={{
        label: t("archivedMatters"),
        onPress: openArchived,
      }}
      onChange={setGroupBy}
      options={[
        { label: t("byClient"), value: "client" },
        { label: t("noGrouping"), value: "none" },
      ]}
      title={t("groupBy")}
      value={groupBy}
    />
  );
  const header = (
    <>
      {lead === undefined ? null : row(lead, false, "lead")}
      {/* Without a client's heading to stand beside, the control has a line of its own. */}
      {unused || (groupBy === "client" && matters.length > 0) ? null : (
        <ListGroupHeader action={grouping} first={lead === undefined} />
      )}
    </>
  );

  const bottomInset = Platform.OS === "android" ? bottom : 0;

  if (groupBy === "client") {
    return (
      <SectionList
        contentContainerStyle={listContentStyle(
          found.length === 0,
          bottomInset,
        )}
        // The header is the platform's translucent bar; the list scrolls under it.
        contentInsetAdjustmentBehavior="automatic"
        keyExtractor={(matter) => matter.id}
        ListEmptyComponent={lead === undefined ? empty : undefined}
        ListHeaderComponent={header}
        refreshControl={refreshControl}
        renderItem={({ index, item, section }) =>
          row(
            item,
            section.client !== null,
            listPlace(index, section.data.length),
          )
        }
        renderSectionHeader={({ section }) => {
          const open = searching || !collapsed.has(section.key);
          return (
            <ListGroupHeader
              action={section.first ? grouping : undefined}
              first={section.first && lead === undefined}
            >
              <Button
                accessibilityState={{ expanded: open }}
                className="shrink"
                disabled={searching}
                hitSlop={8}
                onPress={() => {
                  toggleGroup(section.key);
                }}
                size="inline"
                variant="ghost"
              >
                <View className="shrink flex-row items-center gap-1.5">
                  <Text
                    accessibilityRole="header"
                    className="shrink"
                    numberOfLines={1}
                    variant="section"
                  >
                    {section.client ?? t("personal")}
                  </Text>
                  <Text variant="meta">{section.count}</Text>
                  <DisclosureIcon open={open} color={colors.muted} size={14} />
                </View>
              </Button>
            </ListGroupHeader>
          );
        }}
        sections={groupByClient(matters, locale).map(
          ({ client, data, key }, index) => ({
            client,
            count: data.length,
            data: searching || !collapsed.has(key) ? data : [],
            first: index === 0,
            key,
          }),
        )}
        stickySectionHeadersEnabled={false}
      />
    );
  }
  return (
    <FlatList
      contentContainerStyle={listContentStyle(found.length === 0, bottomInset)}
      contentInsetAdjustmentBehavior="automatic"
      data={matters}
      keyExtractor={(matter) => matter.id}
      ListEmptyComponent={lead === undefined ? empty : undefined}
      ListHeaderComponent={header}
      refreshControl={refreshControl}
      renderItem={({ index, item }) =>
        row(item, false, listPlace(index, matters.length))
      }
    />
  );
};

/** No matter yet, or none that matches what was searched for. */
const NoMatters = ({
  onOpenArchived,
  query,
}: {
  onOpenArchived: () => void;
  query: string;
}) => {
  const t = useTranslations("matters");
  const search = useTranslations("search");
  const router = useRouter();
  const canAdd = useCan({ workspace: ["create"] });
  if (query !== "") {
    return (
      <EmptyCard
        description={search("noResults", { query })}
        title={search("noResultsTitle")}
      />
    );
  }
  return (
    <FirstUsePage
      description={t("emptyDescription")}
      preview={<MattersPreview />}
    >
      {canAdd ? (
        <Button
          onPress={() => {
            router.push("/matter/new");
          }}
        >
          {t("newMatter")}
        </Button>
      ) : null}
      {/* The list's own menu is away, and every matter may be archived. */}
      <Button onPress={onOpenArchived} variant="ghost">
        {t("archivedMatters")}
      </Button>
    </FirstUsePage>
  );
};

const hasActivity = (matter: MatterSummary | undefined): boolean =>
  (matter?.lastActivityAt ?? null) !== null;

/** The matters whose name, reference or client contains what was searched for. */
function matching(
  matters: readonly MatterSummary[],
  query: string,
): readonly MatterSummary[] {
  return filterBySearchQuery({
    fields: (matter) => [
      matter.name,
      matter.reference,
      matter.client?.displayName,
    ],
    items: matters,
    query,
  });
}
