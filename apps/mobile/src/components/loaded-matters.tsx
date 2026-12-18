import { use } from "react";

import { Result } from "better-result";
import {
  FlatList,
  Platform,
  RefreshControl,
  SectionList,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { EmptyCard } from "@/components/empty-state-screen";
import { useHeaderSearch } from "@/components/header-search";
import { LoadFailedCard } from "@/components/load-failure";
import { MatterRow } from "@/components/matter-row";
import { useMattersView } from "@/components/matters-view";
import { listContentStyle } from "@/components/screen-content";
import type { AccessTokenSource } from "@/connection/session";
import { ChevronDownIcon, ChevronRightIcon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import type { MattersLoad, MatterSummary } from "@/state/matters";
import { groupByClient } from "@/state/matters-groups";
import type { Timer } from "@/state/timers";
import { useAppColors } from "@/theme";

/**
 * The matters a load returned, or why it could not, with pull-to-refresh
 * either way; under their clients unless the header's menu says otherwise.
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
  const { collapsed, groupBy, toggleGroup } = useMattersView();
  const locale = useLocale();
  const colors = useAppColors();
  const { result } = use(load);
  const loadedTimers = use(timers);

  // The session provider is already returning to sign-in.
  if (Result.isError(result) && result.error._tag === "SignedOutError") {
    return null;
  }

  const matters = Result.isOk(result) ? matching(result.value, query) : [];
  const searching = query.trim() !== "";
  const empty = Result.isOk(result) ? (
    <EmptyCard description={t("emptyDescription")} title={t("emptyTitle")} />
  ) : (
    <LoadFailedCard
      error={result.error}
      onRetry={onReload}
      retryLabel={t("retry")}
      title={t("loadFailed")}
    />
  );
  const row = (matter: MatterSummary, underClient: boolean, last: boolean) => (
    <MatterRow
      last={last}
      matter={matter}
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

  const bottomInset = Platform.OS === "android" ? bottom : 0;

  if (groupBy === "client") {
    return (
      <SectionList
        contentContainerStyle={listContentStyle(
          matters.length === 0,
          bottomInset,
        )}
        // The header is the platform's translucent bar; the list scrolls under it.
        contentInsetAdjustmentBehavior="automatic"
        keyExtractor={(matter) => matter.id}
        ListEmptyComponent={empty}
        refreshControl={refreshControl}
        renderItem={({ index, item, section }) =>
          row(item, section.client !== null, index === section.data.length - 1)
        }
        renderSectionHeader={({ section }) => {
          const open = searching || !collapsed.has(section.key);
          const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
          return (
            <Button
              accessibilityState={{ expanded: open }}
              className={`w-full ${section.first ? "pt-1" : "pt-6"} pb-1.5`}
              disabled={searching}
              onPress={() => {
                toggleGroup(section.key);
              }}
              size="inline"
              variant="ghost"
            >
              <View className="flex-1 flex-row items-center gap-2">
                <Text
                  accessibilityRole="header"
                  className="flex-1"
                  numberOfLines={1}
                  variant="section"
                >
                  {section.client ?? t("personal")}
                </Text>
                <Text variant="meta">{section.count}</Text>
                <Chevron color={colors.muted} size={14} />
              </View>
            </Button>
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
      contentContainerStyle={listContentStyle(
        matters.length === 0,
        bottomInset,
      )}
      contentInsetAdjustmentBehavior="automatic"
      data={matters}
      keyExtractor={(matter) => matter.id}
      ListEmptyComponent={empty}
      refreshControl={refreshControl}
      renderItem={({ index, item }) =>
        row(item, false, index === matters.length - 1)
      }
    />
  );
};

/** The matters whose name, reference or client contains what was searched for. */
function matching(
  matters: readonly MatterSummary[],
  query: string,
): readonly MatterSummary[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === "") {
    return matters;
  }
  return matters.filter((matter) =>
    [matter.name, matter.reference, matter.client?.displayName].some(
      (field) => field?.toLocaleLowerCase().includes(needle) === true,
    ),
  );
}
