import { use } from "react";

import { useRouter } from "expo-router";
import { Platform, RefreshControl, SectionList, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTimeZone, useTranslations } from "use-intl";

import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { ListGroupHeader, listPlace } from "@stll/ui/list";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { EmptyCard } from "@/components/empty-state-screen";
import { useHeaderSearch } from "@/components/header-search";
import { LoadFailedCard } from "@/components/load-failure";
import { RoleFailureNotice, useCan } from "@/components/role";
import { listContentStyle } from "@/components/screen-content";
import { TaskRow } from "@/components/task-row";
import { TasksFilter } from "@/components/tasks-view";
import type { TasksViewState } from "@/components/tasks-view";
import type { AccessTokenSource } from "@/connection/session";
import { dayAt, groupByDue } from "@/state/tasks";
import type { TasksLoad, TaskSummary } from "@/state/tasks";
import { useAppColors } from "@/theme";

/**
 * The tasks a load returned, or why they could not load: the most urgent one
 * opens the screen, the others stand under when they fall due, with pull-to-refresh either way and the next page at the end.
 * The header's search filters them by name or matter.
 */
export const LoadedTasks = ({
  load,
  loadingMore,
  onLoadMore,
  onReload,
  refreshing,
  showMatter,
  source,
  view,
}: {
  load: Promise<TasksLoad>;
  loadingMore: boolean;
  onLoadMore: (current: TasksLoad) => void;
  onReload: () => void;
  refreshing: boolean;
  showMatter: boolean;
  source: AccessTokenSource;
  view: TasksViewState & { readonly matterId?: string | undefined };
}) => {
  const t = useTranslations("tasks");
  const { bottom } = useSafeAreaInsets();
  // A matter's own list has no search field; the tab's stays with the tab.
  const { query: searched } = useHeaderSearch();
  const query = view.matterId === undefined ? searched : "";
  const colors = useAppColors();
  const timeZone = useTimeZone() ?? "UTC";
  const current = use(load);

  // The session provider is already returning to sign-in.
  if (current.error?._tag === "SignedOutError") {
    return null;
  }

  const tasks = matching(current.tasks, query);
  // The tab's first view keeps its own words; any other names what it shows.
  const mineOpen =
    view.whose === "mine" &&
    view.show === "open" &&
    view.matterId === undefined;
  const empty =
    current.tasks.length === 0 && current.error !== null ? (
      <LoadFailedCard
        error={current.error}
        onRetry={onReload}
        retryLabel={t("retry")}
        title={t("loadFailed")}
      />
    ) : (
      <NoTasks mineOpen={mineOpen} query={query.trim()} />
    );

  const footer = (() => {
    if (current.tasks.length === 0) {
      return null;
    }
    if (loadingMore) {
      return <Loader className="py-6" />;
    }
    if (current.error !== null) {
      return (
        <View className="items-center gap-2 py-6">
          <Text variant="caption">{t("loadMoreFailed")}</Text>
          <Button
            onPress={() => {
              onLoadMore(current);
            }}
            size="sm"
            variant="outline"
          >
            {t("retry")}
          </Button>
        </View>
      );
    }
    return current.nextCursor === null ? null : (
      <View className="items-center py-6">
        <Button
          onPress={() => {
            onLoadMore(current);
          }}
          size="sm"
          variant="outline"
        >
          {t("loadMore")}
        </Button>
      </View>
    );
  })();

  const [mostUrgent, ...groups] = groupByDue(
    tasks,
    dayAt(current.loadedAt, timeZone),
  );
  const [first, ...others] = mostUrgent?.data ?? [];
  // The most urgent task opens the screen, and is not listed again. A search
  // lists what it found, and a task without a date is not urgent.
  const lead =
    query.trim() !== "" ||
    first === undefined ||
    mostUrgent === undefined ||
    mostUrgent.due === "none" ||
    mostUrgent.due === "closed"
      ? undefined
      : { due: mostUrgent.due, task: first };
  const sections = (
    mostUrgent === undefined
      ? []
      : [
          {
            due: mostUrgent.due,
            data: lead === undefined ? mostUrgent.data : others,
          },
          ...groups,
        ]
  )
    .filter(({ data }) => data.length > 0)
    .map((section, index) => ({ ...section, first: index === 0 }));
  const filter = <TasksFilter view={view} />;

  return (
    <SectionList
      contentContainerStyle={listContentStyle(
        tasks.length === 0,
        Platform.OS === "android" ? bottom : 0,
      )}
      // The header is the platform's translucent bar; the list scrolls under it.
      contentInsetAdjustmentBehavior="automatic"
      keyExtractor={(task) => task.id}
      ListEmptyComponent={lead === undefined ? empty : undefined}
      ListHeaderComponent={
        <>
          {/* Why a role that could not be read offers no changes here. */}
          <RoleFailureNotice />
          {lead === undefined ? null : (
            <TaskRow
              due={lead.due}
              key={lead.task.id}
              place="lead"
              showMatter={showMatter}
              source={source}
              task={lead.task}
            />
          )}
          {/* Without a heading to stand beside, the filter has a line of its own. */}
          {sections.length > 0 ? null : (
            <ListGroupHeader action={filter} first={lead === undefined} />
          )}
        </>
      }
      ListFooterComponent={footer ?? undefined}
      refreshControl={
        <RefreshControl
          onRefresh={onReload}
          refreshing={refreshing}
          tintColor={colors.muted}
        />
      }
      renderItem={({ index, item, section }) => (
        <TaskRow
          due={section.due}
          place={listPlace(index, section.data.length)}
          showMatter={showMatter}
          source={source}
          task={item}
        />
      )}
      renderSectionHeader={({ section }) => (
        <ListGroupHeader
          action={section.first ? filter : undefined}
          first={section.first && lead === undefined}
        >
          {t(`due.${section.due}`)}
        </ListGroupHeader>
      )}
      sections={sections}
      stickySectionHeadersEnabled={false}
    />
  );
};

/** Nothing left to do, or nothing that matches the filter or the search. */
const NoTasks = ({ mineOpen, query }: { mineOpen: boolean; query: string }) => {
  const t = useTranslations("tasks");
  const search = useTranslations("search");
  const router = useRouter();
  const canAdd = useCan({ entity: ["create"] });
  if (query !== "") {
    return (
      <EmptyCard
        description={search("noResults", { query })}
        title={search("noResultsTitle")}
      />
    );
  }
  if (!mineOpen) {
    return (
      <EmptyCard
        description={t("emptyFilteredDescription")}
        title={t("emptyFilteredTitle")}
      />
    );
  }
  return (
    <EmptyCard title={t("emptyTitle")}>
      {canAdd ? (
        <Button
          onPress={() => {
            router.push("/task/new");
          }}
        >
          {t("newTask")}
        </Button>
      ) : null}
    </EmptyCard>
  );
};

/** The tasks whose name, matter or matter reference contains what was searched for. */
function matching(
  tasks: readonly TaskSummary[],
  query: string,
): readonly TaskSummary[] {
  return filterBySearchQuery({
    fields: (task) => [task.name, task.matterName, task.matterReference],
    items: tasks,
    query,
  });
}
