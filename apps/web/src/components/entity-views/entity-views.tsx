import { useRef, useState } from "react";

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { TASK_STATUS, VIEW_SORTS_MAX } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { PencilIcon, PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { Select, SelectItem, SelectPopup, SelectValue } from "@stll/ui/select";
import { useIsMobile } from "@stll/ui/use-mobile";
import { ViewChromeBar, ViewToolbarSelectTrigger } from "@stll/ui/view-toolbar";
import { SortChips } from "@stll/workspace-ui/sorts";
import { WorkspaceViewSwitcher } from "@stll/workspace-ui/view-switcher";

import { CollectionEmpty } from "@/components/collection-empty";
import { EmptyScreenShell } from "@/components/empty-screen";
import { AgendaPreview } from "@/components/empty-screen-scenes";
import { InlineEdit } from "@/components/inline-edit";
import { sortDirectionLabels } from "@/components/workspaces/properties/sort-property.logic";
import {
  GroupByControl,
  KanbanGroupingSettings,
  KanbanGroupingSettingsFields,
} from "@/components/workspaces/view-grouping-controls";
import type { KanbanGroupingChange } from "@/components/workspaces/view-grouping-controls";
import { FilterChips } from "@/components/workspaces/view-toolbar-filters";
import { usePermissions } from "@/hooks/use-permissions";
import { getLangDir, selectLang, useI18nStore } from "@/i18n/i18n-store";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { INBOX_VIEWS, inboxKeys } from "@/lib/inbox/queries";
import type { InboxView } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";
import type { ViewLayout, WorkspaceView } from "@/lib/types";
import { createUuid } from "@/lib/uuid";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import {
  entityViewKeys,
  entityViewRowsOptions,
  entityViewsOptions,
} from "@/lib/workspaces/queries/entity-views";
import { useViewNamePlaceholder } from "@/lib/workspaces/view-display-name";
import {
  isTableView,
  mergeLayout,
  previewViewLayoutPatch,
} from "@/lib/workspaces/view-layout";
import { useConfigStore } from "@/stores/config-store";
import type { InboxLastView } from "@/stores/config-store";

import {
  DEFAULT_ENTITY_VIEW_ID,
  defaultEntityViews,
  ENTITY_VIEW_EXTRA_GROUPS,
  entityViewLastLayout,
  entityViewsWithDefaults,
  isDefaultEntityViewFilter,
  isUnsavedViewId,
  selectEntityView,
} from "./defaults.logic";
import { EntityViewBodyPending } from "./entity-view-body.pending";
import { EntityViewToolbarOverflow } from "./entity-view-toolbar-overflow";
import {
  ENTITY_VIEW_INLINE_CONTROLS_CLASS,
  EntityViewsChromeFieldset,
  EntityViewsFrame,
  EntityViewsPending,
  EntityViewTabIcon,
  EntityViewToolbarChrome,
} from "./entity-views.pending";
import { EntityViewKanban } from "./kanban";
import { toEntityViewRow } from "./model";
import { NewEntityViewTask } from "./new-task";
import {
  EntityViewColumnToggle,
  EntityViewTable,
  useEntityViewSortProperties,
} from "./table";
import type { EntityViewScope } from "./types";

type EntityViewsProps = { organizationId: string; scope: EntityViewScope };

export const EntityViews = ({ organizationId, scope }: EntityViewsProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const compact = useIsMobile();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const direction = useI18nStore((state) => getLangDir(selectLang(state)));
  const userId = useAuthenticatedUser().id;
  const saved = useQuery(entityViewsOptions(organizationId, userId));
  const sortProperties = useEntityViewSortProperties();
  const canCreateView = usePermissions({ view: ["create"] });
  const canUpdateView = usePermissions({ view: ["update"] });
  const canDeleteView = usePermissions({ view: ["delete"] });
  const savedIds = useRef(new Map<string, string>());
  const latestSave = useRef(0);
  useExternalSyncEffect(() => {
    if (saved.error) {
      analytics.captureError(saved.error, {
        fingerprintKey: "EntityViews:failure",
        scope: { type: "handler", handlerId: "EntityViews:failure" },
      });
    }
  }, [analytics, saved.error]);
  const defaults = defaultEntityViews();
  const savedViews = (() => {
    if (!saved.data) {
      return [];
    }
    return saved.data.items;
  })();
  const views = entityViewsWithDefaults(savedViews, defaults);
  const getNamePlaceholder = useViewNamePlaceholder();
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_ENTITY_VIEW_ID);
  const [proposalView, setProposalView] = useState<InboxView>("open");
  const [draft, setDraft] = useState<WorkspaceView | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(
    null,
  );
  const beginRename = (viewId: string) => {
    const view = views.find(({ id }) => id === viewId);
    if (view !== undefined) {
      setEditing({ id: view.id, name: view.name });
    }
  };
  const activeView =
    draft?.id === selectedId ? draft : selectEntityView(views, selectedId);
  // The body a cold load draws next time is the one drawn now: keep the
  // active view's layout in this browser once the saved views are read.
  const rememberInboxView = useConfigStore((state) => state.rememberInboxView);
  const lastLayout =
    saved.isPending || activeView === undefined
      ? null
      : entityViewLastLayout(activeView.layout);
  const lastView: InboxLastView | null =
    lastLayout === null || activeView === undefined
      ? null
      : { organizationId, viewId: activeView.id, layout: lastLayout };
  const rememberLastView = useLatestCallback(() => {
    if (lastView !== null) {
      rememberInboxView(lastView);
    }
  });
  // Written when what it holds changes, not on every render.
  const lastViewKey = lastView === null ? null : JSON.stringify(lastView);
  useExternalSyncEffect(() => {
    if (lastViewKey !== null) {
      rememberLastView();
    }
  }, [lastViewKey, rememberLastView]);
  const captureError = (error: unknown) => {
    analytics.captureError(error, {
      fingerprintKey: "EntityViews.reportError:failure",
      scope: { type: "handler", handlerId: "EntityViews.reportError:failure" },
    });
  };
  const reportError = (error: unknown) => {
    captureError(error);
    notifyUserError(error, t("common.unexpectedError"));
  };
  const save = useMutation({
    scope: { id: `entity-views:${organizationId}` },
    mutationFn: async (view: WorkspaceView) => {
      const id = savedIds.current.get(view.id) ?? view.id;
      const result = isUnsavedViewId(id)
        ? unwrapApiResponse(
            await idempotentSubmit.run({
              operation: JSON.stringify(['api["entity-views"]']),
              body: {
                name: view.name,
                layout: view.layout,
              },
              send: api["entity-views"].put,
            }),
          )
        : unwrapApiResponse(
            await api["entity-views"]({
              viewId: toSafeId<"workspaceView">(id),
            }).patch({ name: view.name, layout: view.layout }),
          );
      savedIds.current.set(view.id, result.id);
      return result;
    },
    onMutate: (view) => {
      const sequence = ++latestSave.current;
      setDraft(view);
      return { sequence };
    },
    onSuccess: async (view, submitted, context) => {
      await queryClient.invalidateQueries(
        entityViewsOptions(organizationId, userId),
      );
      if (context.sequence !== latestSave.current) {
        return;
      }
      setSelectedId((current) =>
        current === submitted.id ? view.id : current,
      );
      setDraft(null);
    },
    onError: (error, _view, context) => {
      if (context?.sequence === latestSave.current) {
        setDraft(null);
      }
      reportError(error);
    },
  });
  const remove = useMutation({
    scope: { id: `entity-views:${organizationId}` },
    mutationFn: async (viewId: string) =>
      unwrapApiResponse(
        await api["entity-views"]({
          viewId: toSafeId<"workspaceView">(viewId),
        }).delete(),
      ),
    onSuccess: async (_result, removedId) => {
      for (const [temporaryId, serverId] of savedIds.current) {
        if (serverId === removedId) {
          savedIds.current.delete(temporaryId);
        }
      }
      await queryClient.invalidateQueries(
        entityViewsOptions(organizationId, userId),
      );
      setSelectedId(DEFAULT_ENTITY_VIEW_ID);
    },
    onError: captureError,
  });
  const reorder = useMutation({
    mutationFn: async (viewIds: string[]) =>
      unwrapApiResponse(
        await api["entity-views"].reorder.post({
          viewIds: viewIds.map((id) => toSafeId<"workspaceView">(id)),
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries(
        entityViewsOptions(organizationId, userId),
      );
    },
    onError: reportError,
  });
  if (saved.isPending || !activeView) {
    return <EntityViewsPending />;
  }
  if (saved.error) {
    return (
      <div className="p-4 text-sm">
        <p>{userErrorFromThrown(saved.error, t("common.unexpectedError"))}</p>
        <Button onClick={() => detached(saved.refetch(), "entity-views.retry")}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  const canEditView = isUnsavedViewId(activeView.id)
    ? canCreateView
    : canUpdateView;
  const persist = (
    view: WorkspaceView,
    onSaved?: (view: WorkspaceView) => void,
  ) => {
    if (isUnsavedViewId(view.id) ? !canCreateView : !canUpdateView) {
      return;
    }
    setSelectedId(view.id);
    save.mutate(
      view,
      onSaved === undefined ? undefined : { onSuccess: onSaved },
    );
  };
  const onLayoutChange = (layout: ViewLayout) => {
    if (canEditView) {
      persist({ ...activeView, layout });
    }
  };
  const groups = ENTITY_VIEW_EXTRA_GROUPS.map(({ id, labelKey }) => ({
    id,
    label: t(labelKey),
  }));
  const layout = activeView.layout;
  const filterControls = (
    <FilterChips
      filters={layout.filters}
      isImplicitFilter={isDefaultEntityViewFilter}
      properties={[]}
      onUpdate={(filters) => onLayoutChange(mergeLayout(layout, { filters }))}
    />
  );
  const sortControls = (
    <SortChips
      sorts={layout.sorts}
      properties={sortProperties}
      maxSorts={VIEW_SORTS_MAX}
      labels={{
        addSort: t("common.sort"),
        remove: t("common.remove"),
        directions: sortDirectionLabels((key) => t(key)),
      }}
      onUpdate={(sorts) => onLayoutChange(mergeLayout(layout, { sorts }))}
    />
  );
  const boardSettings =
    layout.type === "kanban"
      ? {
          properties: [],
          allowAssigneeGrouping: true,
          additionalSubgroups: groups,
          groupByPropertyId: layout.groupByPropertyId,
          subgroupByPropertyId: layout.subgroupByPropertyId,
          onChange: (change: KanbanGroupingChange) =>
            onLayoutChange(
              previewViewLayoutPatch(layout, { type: "kanban", ...change }),
            ),
        }
      : null;
  const tableSettings =
    layout.type === "table" ? (
      <>
        {isTableView(activeView) && (
          <EntityViewColumnToggle
            view={activeView}
            onLayoutChange={onLayoutChange}
          />
        )}
        <GroupByControl
          properties={[]}
          additionalGroups={groups}
          allowNone
          allowAssigneeGrouping
          allowCreatedByGrouping
          groupByPropertyId={layout.groupByPropertyId}
          onChange={(groupByPropertyId) =>
            onLayoutChange(
              mergeLayout(layout, {
                groupByPropertyId: groupByPropertyId || undefined,
              }),
            )
          }
        />
      </>
    ) : null;

  return (
    <EntityViewsFrame
      chrome={
        <>
          <EntityViewsChromeFieldset disabled={remove.isPending}>
            <ViewChromeBar>
              <WorkspaceViewSwitcher
                activeViewId={activeView.id}
                ariaLabel={t("workspaces.views.viewSettings")}
                direction={direction}
                overflowLabel={t("common.showMore")}
                views={views.map((view) => ({
                  ...view,
                  namePlaceholder: getNamePlaceholder(view),
                }))}
                reorder={
                  canUpdateView &&
                  views.every((view) => !view.id.startsWith("default:"))
                    ? {
                        onReorder: (ids) => reorder.mutate(ids),
                        isBlocked: reorder.isPending,
                      }
                    : null
                }
                onViewChange={(id) => {
                  setSelectedId(id);
                  setDraft(null);
                }}
                onViewDoubleClick={(view) => {
                  if (
                    isUnsavedViewId(view.id) ? canCreateView : canUpdateView
                  ) {
                    beginRename(view.id);
                  }
                }}
                renderIcon={(view) => <EntityViewTabIcon view={view} />}
                editing={
                  editing
                    ? {
                        viewId: editing.id,
                        renderLabel: (view) => (
                          <InlineEdit
                            inputAriaLabel={t("common.name")}
                            placeholder={getNamePlaceholder({
                              name: "",
                              layout: view.layout,
                            })}
                            value={editing.name}
                            onChange={(name) =>
                              setEditing({ id: view.id, name })
                            }
                            onCancel={() => setEditing(null)}
                            onCommit={() => {
                              const name = editing.name.trim();
                              if (name !== view.name) {
                                persist({ ...view, name });
                              }
                              setEditing(null);
                            }}
                          />
                        ),
                      }
                    : null
                }
                actionMenu={{
                  label: t("common.actions"),
                  renderItems: (view) => (
                    <>
                      <MenuItem
                        disabled={
                          isUnsavedViewId(view.id)
                            ? !canCreateView
                            : !canUpdateView
                        }
                        onClick={() => beginRename(view.id)}
                      >
                        <PencilIcon className="size-3.5" />
                        {t("common.rename")}
                      </MenuItem>
                      {canDeleteView && !isUnsavedViewId(view.id) && (
                        <MenuItem
                          onClick={() =>
                            setDeleting({
                              id: view.id,
                              name: getNamePlaceholder(view) ?? view.name,
                            })
                          }
                        >
                          <Trash2Icon className="size-3.5" />
                          {t("workspaces.views.deleteView")}
                        </MenuItem>
                      )}
                    </>
                  ),
                }}
                addControl={
                  canCreateView ? (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={t("workspaces.views.addView")}
                          />
                        }
                      >
                        <PlusIcon className="size-3.5" />
                      </MenuTrigger>
                      <MenuPopup>
                        {defaults.map((view) => (
                          <MenuItem
                            key={view.id}
                            onClick={() =>
                              persist(
                                { ...view, id: `draft:${createUuid()}` },
                                (savedView) => {
                                  if (canUpdateView) {
                                    setEditing(
                                      (current) =>
                                        current ?? {
                                          id: savedView.id,
                                          name: savedView.name,
                                        },
                                    );
                                  }
                                },
                              )
                            }
                          >
                            {t("workspaces.views.newView", {
                              layoutType: view.layout.type,
                              layout: getNamePlaceholder(view) ?? view.name,
                            })}
                          </MenuItem>
                        ))}
                      </MenuPopup>
                    </Menu>
                  ) : null
                }
              />
              <EntityViewToolbarChrome>
                <Select
                  onValueChange={(view) => {
                    if (view) {
                      setProposalView(view);
                    }
                  }}
                  value={proposalView}
                >
                  <ViewToolbarSelectTrigger
                    aria-label={t("inbox.proposalView", {
                      view: t(
                        proposalView === "open"
                          ? "inbox.view.new"
                          : `inbox.view.${proposalView}`,
                      ),
                    })}
                  >
                    <SelectValue className="max-w-36 sm:max-w-none">
                      {t("inbox.proposalView", {
                        view: t(
                          proposalView === "open"
                            ? "inbox.view.new"
                            : `inbox.view.${proposalView}`,
                        ),
                      })}
                    </SelectValue>
                  </ViewToolbarSelectTrigger>
                  <SelectPopup>
                    {INBOX_VIEWS.map((view) => (
                      <SelectItem key={view} value={view}>
                        {t(
                          view === "open"
                            ? "inbox.view.new"
                            : `inbox.view.${view}`,
                        )}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {compact ? (
                  canEditView && (
                    <EntityViewToolbarOverflow
                      key={activeView.id}
                      layout={layout}
                      filters={filterControls}
                      sorts={sortControls}
                      settings={
                        boardSettings ? (
                          <KanbanGroupingSettingsFields {...boardSettings} />
                        ) : (
                          tableSettings
                        )
                      }
                    />
                  )
                ) : (
                  <fieldset
                    disabled={!canEditView}
                    className={ENTITY_VIEW_INLINE_CONTROLS_CLASS}
                  >
                    {filterControls}
                    {sortControls}
                    {boardSettings ? (
                      <KanbanGroupingSettings {...boardSettings} />
                    ) : (
                      tableSettings
                    )}
                  </fieldset>
                )}
              </EntityViewToolbarChrome>
            </ViewChromeBar>
          </EntityViewsChromeFieldset>
          {deleting && (
            <DestructiveConfirm
              cancelLabel={t("common.cancel")}
              confirmLabel={t("workspaces.views.deleteView")}
              description={t("common.cannotBeUndone")}
              describeFailure={(error) =>
                describeUserError(error, t("common.unexpectedError"))
              }
              onConfirm={async () => {
                await remove.mutateAsync(deleting.id);
                return "done";
              }}
              onOpenChange={(open) => {
                if (!open) {
                  setDeleting(null);
                }
              }}
              open
              title={t("common.deleteNamedTitle", { name: deleting.name })}
            />
          )}
        </>
      }
    >
      <EntityViewContent
        organizationId={organizationId}
        proposalView={proposalView}
        scope={scope}
        view={activeView}
        onLayoutChange={onLayoutChange}
      />
    </EntityViewsFrame>
  );
};

type EntityViewContentProps = EntityViewsProps & {
  proposalView: InboxView;
  view: WorkspaceView;
  onLayoutChange: (layout: ViewLayout) => void;
};
const EntityViewContent = ({
  organizationId,
  proposalView,
  scope,
  view,
  onLayoutChange,
}: EntityViewContentProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const userId = useAuthenticatedUser().id;
  const canCreate = usePermissions({ entity: ["create"] });
  const records = useInfiniteQuery(
    entityViewRowsOptions({
      organizationId,
      userId,
      scope,
      layout: view.layout,
      inboxView: proposalView,
    }),
  );
  // The server orders and pages tasks and signals as one window; rows render
  // in the order they arrive.
  const rows = records.data
    ? records.data.pages.flatMap((page) => page.items.map(toEntityViewRow))
    : [];
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: entityViewKeys.all(organizationId, userId),
      }),
      queryClient.invalidateQueries({
        queryKey: inboxKeys.all(organizationId, userId),
      }),
      ...[
        ...new Set(
          rows.flatMap(({ entry }) =>
            entry.type === "entity" ? [entry.workspaceId] : [],
          ),
        ),
      ].map(
        async (workspaceId) =>
          await invalidateChangedEntities({
            queryClient,
            workspaceId,
            entityIds: [],
          }),
      ),
    ]);
  };
  const hasNextPage = records.hasNextPage;
  const loadingMore = records.isFetchingNextPage;
  const onLoadMore = () => {
    if (records.hasNextPage && !records.isFetchingNextPage) {
      detached(records.fetchNextPage(), "entity-views.more-records");
    }
  };
  useExternalSyncEffect(() => {
    if (records.error) {
      analytics.captureError(records.error, {
        fingerprintKey: "EntityViewContent:failure",
        scope: { type: "handler", handlerId: "EntityViewContent:failure" },
      });
    }
  }, [analytics, records.error]);
  const loading = records.isPending;
  // A table draws its own loading rows; a board's columns stand in its body
  // while its first page loads, under the chrome that is already there.
  const pendingLayout = isTableView(view)
    ? null
    : entityViewLastLayout(view.layout);
  if (loading && pendingLayout !== null) {
    return (
      <EntityViewBodyPending
        lastView={{ organizationId, viewId: view.id, layout: pendingLayout }}
      />
    );
  }
  const error = records.error;
  const filtersActive = view.layout.filters.some(
    (filter) => !isDefaultEntityViewFilter(filter),
  );
  if (
    records.isSuccess &&
    rows.length === 0 &&
    !hasNextPage &&
    proposalView === "open" &&
    canCreate
  ) {
    return (
      <CollectionEmpty
        elsewhere={null}
        filters={{
          active: filtersActive,
          resultsAfterClear: "unknown",
          onClear: () =>
            onLayoutChange(
              mergeLayout(view.layout, {
                filters: view.layout.filters.filter(isDefaultEntityViewFilter),
              }),
            ),
        }}
        layout="page"
        noRecords={
          <EmptyScreenShell
            description={
              scope.type === "matter"
                ? t("workspaces.emptyAgenda.description")
                : t("workspaces.emptyAgenda.allMattersDescription")
            }
            preview={<AgendaPreview />}
          >
            <NewEntityViewTask
              onChanged={refresh}
              organizationId={organizationId}
              placement="page"
              status={TASK_STATUS.OPEN}
              workspaceId={scope.type === "matter" ? scope.matterId : null}
            />
          </EmptyScreenShell>
        }
        search={null}
      />
    );
  }
  let content = null;
  if (isTableView(view)) {
    content = (
      <EntityViewTable
        rows={rows}
        scope={scope}
        view={view}
        onLayoutChange={onLayoutChange}
        organizationId={organizationId}
        onChanged={refresh}
        loading={loading}
        hasNextPage={hasNextPage}
        loadingMore={loadingMore}
        onLoadMore={onLoadMore}
      />
    );
  } else if (view.layout.type === "kanban") {
    content = (
      <EntityViewKanban
        rows={rows}
        layout={view.layout}
        scope={scope}
        organizationId={organizationId}
        onChanged={refresh}
      />
    );
  }
  return (
    <>
      {error && (
        <div className="flex items-center gap-2 p-2 text-sm">
          <span>{userErrorFromThrown(error, t("common.unexpectedError"))}</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              detached(records.refetch(), "entity-views.retry-records");
            }}
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {content}
      {view.layout.type === "kanban" && hasNextPage && (
        <Button
          className="mx-auto my-2"
          size="sm"
          variant="ghost"
          disabled={loadingMore}
          disabledReason={t("caseLaw.loadingMore")}
          onClick={onLoadMore}
        >
          {t(loadingMore ? "common.loading" : "common.loadMore")}
        </Button>
      )}
    </>
  );
};
