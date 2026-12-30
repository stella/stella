import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { useRouter } from "expo-router";
import {
  Platform,
  RefreshControl,
  ScrollView,
  SectionList,
  StyleSheet,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useKeyedState } from "@stll/ui/effects";
import { ListGroupHeader, listPlace } from "@stll/ui/list";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { useChangeListener } from "@/components/changes";
import { EmptyCard } from "@/components/empty-state-screen";
import { EntityRow } from "@/components/entity-row";
import { FileActionSheet } from "@/components/file-action-sheet";
import type { FileAction } from "@/components/file-action-sheet";
import { LoadFailedCard } from "@/components/load-failure";
import { useCan } from "@/components/role";
import { listContentStyle } from "@/components/screen-content";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { readFileProperty } from "@/state/document-upload";
import {
  applyEntityPage,
  EMPTY_ENTITIES_LOAD,
  entitySections,
  listMatterEntities,
  MATTER_FILTERS,
} from "@/state/matter-entities";
import type { EntitiesLoad, MatterFilter } from "@/state/matter-entities";
import { useAppColors } from "@/theme";

/**
 * All of a matter's documents and tasks: the first page on open and on every pull
 * to refresh, the next page on "load more".
 */
export const MatterEntities = ({
  opensWith,
  source,
  workspaceId,
}: {
  /** What the list shows at first: what the person asked to see all of. */
  opensWith: MatterFilter;
  source: AccessTokenSource;
  workspaceId: string;
}) => {
  const { end } = useSession();
  const [filter, setFilter] = useState(opensWith);
  // The documents column, looked up once: its files name each document's
  // format. Without it the rows still list, only without formats.
  const [fileField] = useState(async () => {
    const found = await readFileProperty({
      fetch,
      matterId: workspaceId,
      source,
    });
    return Result.isOk(found) ? found.value : null;
  });
  // A session the server ended sends the person back to sign in, from the
  // load itself rather than from a render.
  const loadPage = async (previous: EntitiesLoad): Promise<EntitiesLoad> => {
    const result = await listMatterEntities({
      fetch,
      source,
      workspaceId,
      cursor: previous.nextCursor,
      filter,
      fileFieldId:
        filter === "all" || filter === "documents" ? await fileField : null,
    });
    if (Result.isError(result) && result.error._tag === "SignedOutError") {
      end(source);
    }
    return applyEntityPage(previous, result, epochMilliseconds());
  };
  // A cursor belongs to one query. Reset the load, but keep expanded folders.
  const [load, setLoad] = useKeyedState(
    filter,
    async () => await loadPage(EMPTY_ENTITIES_LOAD),
  );
  useChangeListener(["documents", "tasks"], () => {
    setLoad(loadPage(EMPTY_ENTITIES_LOAD));
  });
  const [refreshing, startRefresh] = useTransition();
  const [loadingMore, startLoadMore] = useTransition();
  const reload = () => {
    startRefresh(() => {
      setLoad(loadPage(EMPTY_ENTITIES_LOAD));
    });
  };
  const loadMore = (current: EntitiesLoad) => {
    startLoadMore(() => {
      setLoad(loadPage(current));
    });
  };

  return (
    <Suspense fallback={<Loader style={styles.loading} />}>
      <LoadedEntities
        filter={filter}
        onFilter={setFilter}
        load={load}
        loadingMore={loadingMore}
        onLoadMore={loadMore}
        onReload={reload}
        refreshing={refreshing}
        source={source}
        workspaceId={workspaceId}
      />
    </Suspense>
  );
};

const LoadedEntities = ({
  filter,
  onFilter,
  load,
  loadingMore,
  onLoadMore,
  onReload,
  refreshing,
  source,
  workspaceId,
}: {
  filter: MatterFilter;
  onFilter: (filter: MatterFilter) => void;
  load: Promise<EntitiesLoad>;
  loadingMore: boolean;
  onLoadMore: (current: EntitiesLoad) => void;
  onReload: () => void;
  refreshing: boolean;
  source: AccessTokenSource;
  workspaceId: string;
}) => {
  const t = useTranslations("matter");
  const types = useTranslations("search.type");
  const { bottom } = useSafeAreaInsets();
  const colors = useAppColors();
  const router = useRouter();
  const current = use(load);
  const canEdit = useCan({ entity: ["update"] });
  const [action, setAction] = useState<FileAction | null>(null);
  const [openFolders, setOpenFolders] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleFolder = (folderId: string) => {
    setOpenFolders((open) => {
      const next = new Set(open);
      if (!next.delete(folderId)) {
        next.add(folderId);
      }
      return next;
    });
  };

  // The session provider is already returning to sign-in.
  if (current.error?._tag === "SignedOutError") {
    return null;
  }

  const retryButton = (onPress: () => void) => (
    <Button
      className="self-start"
      onPress={onPress}
      size="sm"
      variant="outline"
    >
      {t("retry")}
    </Button>
  );

  const filterLabels = {
    all: t("filters.all"),
    documents: t("documents"),
    folders: types("folder"),
    tasks: t("tasks"),
  } satisfies Record<MatterFilter, string>;
  const sections = entitySections(current.entities, openFolders);
  const empty = sections.length === 0 && current.nextCursor === null;
  const emptyState = (() => {
    if (!empty) {
      return undefined;
    }
    if (current.error !== null) {
      return (
        <LoadFailedCard
          error={current.error}
          onRetry={onReload}
          retryLabel={t("retry")}
          title={t("loadFailed")}
        />
      );
    }
    if (filter !== "all") {
      return (
        <View className="items-center gap-3 py-8">
          <Text variant="headline">{t("filters.empty")}</Text>
          <Button
            size="touch"
            variant="outline"
            onPress={() => onFilter("all")}
          >
            {t("filters.reset")}
          </Button>
        </View>
      );
    }
    return (
      <EmptyCard description={t("emptyDescription")} title={t("emptyTitle")} />
    );
  })();
  const footer = (() => {
    if (empty) {
      return null;
    }
    if (loadingMore) {
      return <Loader style={styles.footer} />;
    }
    if (current.error !== null) {
      return (
        <View style={styles.footer}>
          <Text style={[styles.footerText, { color: colors.muted }]}>
            {t("loadMoreFailed")}
          </Text>
          {retryButton(() => {
            onLoadMore(current);
          })}
        </View>
      );
    }
    if (current.nextCursor === null) {
      return null;
    }
    return (
      <View style={styles.footer}>
        <Button
          className="self-start"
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

  return (
    <>
      <SectionList
        alwaysBounceVertical={!empty}
        contentContainerStyle={listContentStyle(
          empty,
          Platform.OS === "android" ? bottom : 0,
        )}
        contentInsetAdjustmentBehavior="automatic"
        keyExtractor={(tree) => tree.entity.entityId}
        ListHeaderComponent={
          <ScrollView
            accessibilityRole="tablist"
            alwaysBounceVertical={false}
            contentContainerStyle={{ gap: 4, paddingBottom: 8 }}
            horizontal
            showsHorizontalScrollIndicator={false}
          >
            {MATTER_FILTERS.map((option) => (
              <Button
                key={option}
                testID={`matter-filter-${option}`}
                className="rounded-full px-2"
                accessibilityRole="tab"
                accessibilityState={{ selected: option === filter }}
                onPress={() => onFilter(option)}
                size="touch"
                variant={option === filter ? "secondary" : "ghost"}
              >
                {filterLabels[option]}
              </Button>
            ))}
          </ScrollView>
        }
        ListEmptyComponent={emptyState}
        ListFooterComponent={footer ?? undefined}
        refreshControl={
          <RefreshControl
            onRefresh={onReload}
            refreshing={refreshing}
            tintColor={colors.muted}
          />
        }
        renderItem={({ index, item: tree, section }) => (
          <EntityRow
            place={listPlace(index, section.data.length)}
            fileActions={
              canEdit &&
              tree.entity.kind === "document" &&
              tree.entity.readOnly === false
                ? { workspaceId, show: setAction }
                : undefined
            }
            depth={tree.depth}
            entity={tree.entity}
            folder={tree.type === "folder" ? { open: tree.open } : null}
            onPress={() => {
              const item = tree.entity;
              // A folder opens and closes in place, as on the web; a document
              // opens to its pages; a task to its details.
              if (tree.type === "folder") {
                toggleFolder(item.entityId);
                return;
              }
              if (item.kind === "document") {
                router.push({
                  pathname: "/document/[workspaceId]/[entityId]",
                  params: {
                    workspaceId,
                    entityId: item.entityId,
                    ...(item.name === null ? {} : { name: item.name }),
                  },
                });
                return;
              }
              router.push({
                pathname: "/matter/[workspaceId]/[entityId]",
                params: { workspaceId, entityId: item.entityId },
              });
            }}
          />
        )}
        // The documents need no heading: they are what the screen opens with.
        renderSectionHeader={({ section }) =>
          filter !== "all" || section.first ? null : (
            <ListGroupHeader>{t(section.key)}</ListGroupHeader>
          )
        }
        sections={sections.map((section, index) => ({
          ...section,
          first: index === 0,
        }))}
        stickySectionHeadersEnabled={false}
      />
      {action && (
        <FileActionSheet
          action={action}
          source={source}
          workspaceId={workspaceId}
          onClose={() => setAction(null)}
        />
      )}
    </>
  );
};

const styles = StyleSheet.create({
  footer: {
    alignItems: "center",
    gap: 8,
    paddingVertical: 16,
  },
  footerText: {
    fontSize: 14,
  },
  loading: {
    flex: 1,
  },
});
