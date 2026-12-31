import { useRef, useState } from "react";
import type { ReactNode } from "react";

import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/shallow";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { EntityActions } from "@stll/ui/entity-actions";
import { FolderInputIcon, PlusIcon } from "@stll/ui/icons";

import { CollectionEmpty } from "@/components/collection-empty";
import {
  collectionEmptyReason,
  toSearchQuery,
} from "@/components/collection-empty.logic";
import { EmptyScreen, EmptyScreenShell } from "@/components/empty-screen";
import { MattersPreview } from "@/components/empty-screen-scenes";
import { isPageEscape } from "@/components/page-escape";
import {
  SEARCH_MISS_PER_GROUP,
  SearchMissElsewhere,
  type SearchMissLeadStatus,
} from "@/components/search-miss-elsewhere";
import { MatterImport } from "@/features/matter-import/matter-import";
import { matterImportCatalog } from "@/features/matter-import/matter-import-catalog";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { type QueryView, queryView } from "@/lib/query-view.logic";
import {
  isMatterInStatusView,
  matterCardDragMode,
} from "@/lib/workspaces/archived-matters.logic";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { captureDialogReturnFocus } from "@/lib/workspaces/dialog-return-focus";
import {
  workspacesKeys,
  workspacesRouteOptions,
} from "@/lib/workspaces/queries";
import type { Workspace, WorkspaceGroup } from "@/lib/workspaces/types";
import { AlphabetIndex } from "@/routes/_protected.workspaces/-components/alphabet-index";
import { ClientGroupSection } from "@/routes/_protected.workspaces/-components/client-group-section";
import { MatterCard } from "@/routes/_protected.workspaces/-components/matter-card";
import { MATTER_CARD_GRID_CLASS } from "@/routes/_protected.workspaces/-components/matter-card.pending";
import { MattersOtherStatusGroup } from "@/routes/_protected.workspaces/-components/matters-other-status-group";
import { MattersTable } from "@/routes/_protected.workspaces/-components/matters-table";
import { MattersToolbar } from "@/routes/_protected.workspaces/-components/matters-toolbar";
import { ActiveFilterChips } from "@/routes/_protected.workspaces/-filters/active-filter-chips";
import {
  applyMattersFilters,
  isMattersFiltersActive,
} from "@/routes/_protected.workspaces/-filters/filter-pipeline";
import { filterWorkspacesBySearch } from "@/routes/_protected.workspaces/-filters/matters-search.logic";
import { useMatterClientDrop } from "@/routes/_protected.workspaces/-hooks/use-matter-client-drop";
import {
  compareWorkspacesByKey,
  groupByClient,
} from "@/routes/_protected.workspaces/-utils";
import { useConfigStore } from "@/stores/config-store";

import { MATTERS_CONTENT_CLASS, MattersPageShell } from "./-matters.pending";

const routeApi = getRouteApi("/_protected/workspaces/");

const FOCUS_FLASH_MS = 1500;

/** The matters list: the toolbar over the organization's matters. */
export function MattersPage() {
  const activeOrganizationId = routeApi.useRouteContext({
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const [prevOrganizationId, setPrevOrganizationId] =
    useState(activeOrganizationId);
  const [resetExternalState, setResetExternalState] = useState(false);
  if (prevOrganizationId !== activeOrganizationId) {
    setPrevOrganizationId(activeOrganizationId);
    setResetExternalState(true);
  }

  return (
    <MattersContent
      activeOrganizationId={activeOrganizationId}
      key={activeOrganizationId}
      resetExternalState={resetExternalState}
    />
  );
}

const MattersContent = ({
  activeOrganizationId,
  resetExternalState,
}: {
  activeOrganizationId: string;
  resetExternalState: boolean;
}) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const queryClient = useQueryClient();
  const status = routeApi.useSearch({ select: (s) => s.status });
  const { data } = useSuspenseQuery(
    workspacesRouteOptions(activeOrganizationId, status),
  );
  const [importOpen, setImportOpen] = useState(false);
  const canCreateMatter = usePermissions({ workspace: ["create"] });
  const resetMatterVisibilityState = useConfigStore((s) => s.updateMatters);
  const toggleGroupCollapsed = useConfigStore((s) => s.toggleGroupCollapsed);
  const clearAllMattersFilters = useConfigStore(
    (s) => s.clearAllMattersFilters,
  );
  const navigate = useNavigate();
  const focusClient = routeApi.useSearch({ select: (s) => s.focusClient });

  const { sortKey, sortDesc, groupBy, collapsedGroups, filters } =
    useConfigStore(
      useShallow((s) => ({
        sortKey: s.matters.sortKey,
        sortDesc: s.matters.sortDesc,
        groupBy: s.matters.groupBy,
        collapsedGroups: s.matters.collapsedGroups,
        filters: s.matters.filters,
      })),
    );

  const [search, setSearch] = useState("");
  const [focusIndex, setFocusIndex] = useState(-1);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useMountEffect(() => {
    if (!resetExternalState) {
      return;
    }
    resetMatterVisibilityState({ collapsedGroups: [], filters: {} });
    detached(
      queryClient.invalidateQueries({
        queryKey: workspacesKeys.list(activeOrganizationId),
      }),
      "workspaces.invalidate",
    );
  });

  const workspaces = data.workspaces.filter((matter) =>
    isMatterInStatusView(matter.status, status),
  );
  const canOpenCreateMatter =
    canCreateMatter && data.creationCapacity.canCreate;

  const query = toSearchQuery(search);
  const searched = filterWorkspacesBySearch(workspaces, query);

  const filtered = applyMattersFilters(searched, filters);
  const otherStatus =
    status === WORKSPACE_STATUS.active
      ? WORKSPACE_STATUS.archived
      : WORKSPACE_STATUS.active;
  const searchMissed = query !== "" && searched.length === 0;
  const noActiveMatters =
    status === WORKSPACE_STATUS.active &&
    workspaces.length === 0 &&
    collectionEmptyReason(
      { query },
      { active: isMattersFiltersActive(filters) },
    ).kind === "no-records";
  const otherStatusView = queryView(
    useQuery({
      ...workspacesRouteOptions(activeOrganizationId, otherStatus),
      enabled: searchMissed || noActiveMatters,
    }),
  );
  // The status menu is the way to the archived matters, so the toolbar leaves
  // only once there are known to be none of those either.
  const noMattersYet =
    noActiveMatters &&
    otherStatusView.type === "items" &&
    !otherStatusView.items.workspaces.some((matter) =>
      isMatterInStatusView(matter.status, otherStatus),
    );
  const importAction = canCreateMatter ? (
    <matterImportCatalog.Provider fallback={null}>
      <ImportButton
        compact={!noMattersYet}
        onClick={() => setImportOpen(true)}
      />
    </matterImportCatalog.Provider>
  ) : null;
  const otherStatusMatters =
    otherStatusView.type === "items"
      ? filterWorkspacesBySearch(
          otherStatusView.items.workspaces.filter((matter) =>
            isMatterInStatusView(matter.status, otherStatus),
          ),
          query,
        )
      : [];
  const shownOtherStatus = otherStatusMatters.slice(0, SEARCH_MISS_PER_GROUP);

  const sorted = filtered.toSorted((a, b) => {
    const cmp = compareWorkspacesByKey(a, b, sortKey, locale);
    return sortDesc ? -cmp : cmp;
  });

  const groups = groupBy === "client" ? groupByClient(sorted, locale) : null;

  const collapsedSet = new Set(collapsedGroups);
  const displayed = groups
    ? groups.flatMap((g) => (collapsedSet.has(g.groupId) ? [] : g.workspaces))
    : sorted;

  useExternalSyncEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isPageEscape(e)) {
        setSearch("");
        setFocusIndex(-1);
        return;
      }

      if (
        displayed.length === 0 ||
        document.activeElement instanceof HTMLInputElement
      ) {
        return;
      }

      if (e.key === "ArrowDown" || e.key === "ArrowRight") {
        e.preventDefault();
        setFocusIndex((prev) => (prev < displayed.length - 1 ? prev + 1 : 0));
      }
      if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
        e.preventDefault();
        setFocusIndex((prev) => (prev > 0 ? prev - 1 : displayed.length - 1));
      }
    };

    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [displayed]);

  const focusOnClient = useLatestCallback((clientId: string) => {
    if (collapsedSet.has(clientId)) {
      toggleGroupCollapsed(clientId);
    }

    // Defer the DOM read to the next frame so an expanded group has been
    // committed before we scroll to and flash it.
    requestAnimationFrame(() => {
      const target = scrollRef.current?.querySelector<HTMLElement>(
        `[data-group-id="${CSS.escape(clientId)}"]`,
      );
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
        target.classList.add("ring-2", "ring-primary", "rounded-md");
        setTimeout(() => {
          target.classList.remove("ring-2", "ring-primary", "rounded-md");
        }, FOCUS_FLASH_MS);
      }
    });

    detached(
      navigate({ to: "/workspaces", search: {}, replace: true }),
      "workspaces.navigate",
    );
  });

  // Scroll the company group into view and flash it when arriving from the
  // matter breadcrumb's company link, then clear the one-shot search param so a
  // refresh or back-navigation does not re-trigger it. The flash is a
  // self-contained DOM tween (not React-owned) so clearing the param right away
  // cannot cut it short.
  useExternalSyncEffect(() => {
    if (focusClient) {
      focusOnClient(focusClient);
    }
  }, [focusClient, focusOnClient]);

  return (
    <>
      {importOpen && canCreateMatter && (
        <matterImportCatalog.Provider fallback={null}>
          <MatterImport open={importOpen} onOpenChange={setImportOpen} />
        </matterImportCatalog.Provider>
      )}
      <MattersPageContextMenu canCreateMatter={canOpenCreateMatter}>
        <MattersPageShell
          aside={
            groups && groups.length > 0 ? (
              <AlphabetIndex
                collapsedGroups={collapsedGroups}
                groups={groups}
                scrollContainerRef={scrollRef}
              />
            ) : null
          }
          notices={<ActiveFilterChips workspaces={workspaces} />}
          scrollRef={scrollRef}
          toolbar={
            noMattersYet ? null : (
              <MattersToolbar
                workspaces={workspaces}
                importAction={importAction}
                status={status}
                onStatusChange={(nextStatus) => {
                  setFocusIndex(-1);
                  detached(
                    navigate({
                      to: "/workspaces",
                      search: { status: nextStatus },
                    }),
                    "workspaces.status",
                  );
                }}
                onSearchChange={setSearch}
                search={search}
                searchRef={searchRef}
              />
            )
          }
        >
          {(() => {
            if (sorted.length > 0) {
              return (
                <MattersContentView
                  allWorkspaces={workspaces}
                  displayed={displayed}
                  focusIndex={focusIndex}
                  groups={groups}
                />
              );
            }
            return (
              <CollectionEmpty
                filters={{
                  active: isMattersFiltersActive(filters),
                  onClear: clearAllMattersFilters,
                }}
                elsewhere={
                  searchMissed ? (
                    <SearchMissElsewhere
                      field={searchRef}
                      lead={{
                        status: otherStatusLeadStatus(
                          otherStatusView,
                          shownOtherStatus.length,
                        ),
                        shownMatterIds: new Set(
                          shownOtherStatus.map((matter) => matter.id),
                        ),
                        groups: (
                          <MattersOtherStatusGroup
                            matters={shownOtherStatus}
                            title={
                              otherStatus === WORKSPACE_STATUS.archived
                                ? "workspaces.searchMiss.archivedMatters"
                                : "workspaces.searchMiss.activeMatters"
                            }
                            view={otherStatusView}
                          />
                        ),
                      }}
                      own={{
                        kind: "matter",
                        placement: "first",
                        title: "workspaces.searchMiss.mattersByContent",
                      }}
                      query={query}
                    />
                  ) : null
                }
                layout="page"
                noRecords={
                  status === WORKSPACE_STATUS.active ? (
                    <MattersFirstUseScreen
                      importAction={importAction}
                      canCreateMatter={canCreateMatter}
                      capacityLeft={data.creationCapacity.canCreate}
                    />
                  ) : (
                    t("workspaces.emptyArchivedMatters")
                  )
                }
                search={{
                  query,
                  onClear: () => setSearch(""),
                  field: searchRef,
                }}
              />
            );
          })()}
        </MattersPageShell>
      </MattersPageContextMenu>
    </>
  );
};

const ImportButton = ({
  compact,
  onClick,
}: {
  compact: boolean;
  onClick: () => void;
}) => {
  const t = matterImportCatalog.useTranslations();
  const label = t("matterImport.trigger");
  return (
    <Button
      aria-label={label}
      title={label}
      size={compact ? "xs" : "default"}
      variant="outline"
      onClick={onClick}
    >
      <FolderInputIcon />
      {compact ? (
        <span className="hidden @5xl/matters:inline">{label}</span>
      ) : (
        label
      )}
    </Button>
  );
};

const MattersFirstUseScreen = ({
  importAction,
  canCreateMatter,
  capacityLeft,
}: {
  canCreateMatter: boolean;
  capacityLeft: boolean;
  importAction: ReactNode;
}) => {
  const t = useTranslations();
  const openCreateMatter = useCreateMatterStore((s) => s.openDialog);
  if (!capacityLeft) {
    return (
      <EmptyScreenShell description={null} preview={<MattersPreview />}>
        {null}
      </EmptyScreenShell>
    );
  }
  return (
    <EmptyScreen
      description={null}
      secondaryAction={importAction}
      disabledReason={canCreateMatter ? undefined : t("errors.api.forbidden")}
      icon={PlusIcon}
      label={t("workspaces.emptyMatters.title")}
      onClick={(event) => openCreateMatter({ opener: event.currentTarget })}
      preview={<MattersPreview />}
    />
  );
};

type MattersPageContextMenuProps = {
  canCreateMatter: boolean;
  children: ReactNode;
};

const MattersPageContextMenu = ({
  canCreateMatter,
  children,
}: MattersPageContextMenuProps): ReactNode => {
  const t = useTranslations();
  const openCreateMatter = useCreateMatterStore((s) => s.openDialog);
  const openerRef = useRef<HTMLElement | null>(null);

  if (!canCreateMatter) {
    return children;
  }

  return (
    <EntityActions
      actions={[
        {
          label: t("workspaces.createNewWorkspace"),
          icon: <PlusIcon />,
          onClick: () => {
            const opener = openerRef.current;
            openCreateMatter(opener === null ? {} : { opener });
          },
        },
      ]}
      label={t("workspaces.createNewWorkspace")}
      render={
        <div
          className="contents"
          onPointerDownCapture={(event) => {
            if (event.button === 2 || (event.button === 0 && event.ctrlKey)) {
              openerRef.current = captureDialogReturnFocus().current;
            }
          }}
        />
      }
    >
      {children}
    </EntityActions>
  );
};

type MattersContentViewProps = {
  displayed: Workspace[];
  allWorkspaces: readonly Workspace[];
  groups: WorkspaceGroup[] | null;
  focusIndex: number;
};

const MattersContentView = ({
  displayed,
  allWorkspaces,
  groups,
  focusIndex,
}: MattersContentViewProps) => {
  const t = useTranslations();
  const gridRef = useRef<HTMLDivElement>(null);
  const viewMode = useConfigStore((s) => s.matters.viewMode);
  const collapsedGroups = useConfigStore(
    useShallow((s) => s.matters.collapsedGroups),
  );
  const toggleGroupCollapsed = useConfigStore((s) => s.toggleGroupCollapsed);
  const canReassignClient = usePermissions({ workspace: ["update"] });
  const matterClientDrop = useMatterClientDrop();
  return (
    <div className={MATTERS_CONTENT_CLASS}>
      {(() => {
        if (viewMode === "table") {
          return (
            <MattersTable
              allWorkspaces={allWorkspaces}
              collapsedGroups={collapsedGroups}
              focusIndex={focusIndex}
              groups={groups}
              onToggleGroup={toggleGroupCollapsed}
              workspaces={displayed}
            />
          );
        }
        if (groups && groups.length > 0) {
          const collapsedSet = new Set(collapsedGroups);
          const indexedGroups: {
            group: WorkspaceGroup;
            collapsed: boolean;
            baseIndex: number;
          }[] = [];
          let offset = 0;
          for (const group of groups) {
            const collapsed = collapsedSet.has(group.groupId);
            const baseIndex = collapsed ? -1 : offset;
            if (!collapsed) {
              offset += group.workspaces.length;
            }
            indexedGroups.push({ group, collapsed, baseIndex });
          }
          return (
            <div className={MATTER_CARD_GRID_CLASS} ref={gridRef}>
              {indexedGroups.map(({ group, collapsed, baseIndex }) => (
                <ClientGroupSection
                  collapsed={collapsed}
                  group={group}
                  key={group.groupId}
                  onMatterDrop={
                    canReassignClient ? matterClientDrop.onMatterDrop : null
                  }
                  onToggle={() => toggleGroupCollapsed(group.groupId)}
                  personalLabel={t("workspaces.parties.personalLabel")}
                >
                  {!collapsed &&
                    group.workspaces.map((workspace, i) => (
                      <MatterCard
                        drag={matterCardDragMode(
                          workspace.status,
                          canReassignClient,
                        )}
                        focused={focusIndex === baseIndex + i}
                        hideClientName
                        key={workspace.id}
                        workspace={workspace}
                      />
                    ))}
                </ClientGroupSection>
              ))}
            </div>
          );
        }
        return (
          <div className={MATTER_CARD_GRID_CLASS} ref={gridRef}>
            {displayed.map((workspace, i) => (
              <MatterCard
                drag="none"
                focused={focusIndex === i}
                key={workspace.id}
                workspace={workspace}
              />
            ))}
          </div>
        );
      })()}
    </div>
  );
};

/** Where the other status view's matching matters stand for a search miss. */
const otherStatusLeadStatus = (
  view: QueryView<unknown, unknown>,
  rows: number,
): SearchMissLeadStatus => {
  switch (view.type) {
    case "pending":
      return { type: "pending" };
    case "error":
      return { type: "failed" };
    case "items":
    case "empty":
      return { type: "ready", rows };
    default:
      view satisfies never;
      return panic("Unhandled query view");
  }
};
