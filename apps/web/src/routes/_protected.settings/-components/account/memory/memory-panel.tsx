import { useState } from "react";

import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { MEMORY_SEARCH_MAX_CHARS } from "@stll/api-contract/memory-search";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import { useDebouncedValue } from "@stll/ui/effects";
import { Field, FieldLabel } from "@stll/ui/field";
import { ChevronRightIcon } from "@stll/ui/icons";
import { MatterOptionLabel } from "@stll/ui/matter-option-label";
import { ItemRow, RowsEmpty, RowsPanel, RowsSection } from "@stll/ui/rows";
import { SearchField } from "@stll/ui/search-field";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@stll/ui/tabs";
import { cn } from "@stll/ui/utils";

import { usePermissions } from "@/hooks/use-permissions";
import { reportActionFailure } from "@/lib/analytics/action-failure";
import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  describeUserError,
  notifyUserError,
  notifyUserProblem,
} from "@/lib/errors/user-toast";
import { bulkMutateMemories } from "@/lib/memory-api";
import type { BulkMemoryAction } from "@/lib/memory-api";
import { resourceMutation } from "@/lib/workspace-realtime";
import { MemoryCreateForm } from "@/routes/_protected.settings/-components/account/memory/memory-create-form";
import {
  MemoryDrafts,
  useMemoryDraftKeys,
} from "@/routes/_protected.settings/-components/account/memory/memory-drafts";
import { canManageMatterMemory } from "@/routes/_protected.settings/-components/account/memory/memory-panel.logic";
import {
  MEMORY_TAB_CONTENT_CLASS,
  MemoryRowsPending,
} from "@/routes/_protected.settings/-components/account/memory/memory-panel.pending";
import { MemoryRow } from "@/routes/_protected.settings/-components/account/memory/memory-row";
import { MEMORY_TABS } from "@/routes/_protected.settings/-components/account/memory/memory-tabs.logic";
import {
  SuggestionsQueue,
  useMemorySuggestions,
} from "@/routes/_protected.settings/-components/account/memory/suggestions-queue";
import {
  INITIAL_MEMORY_STATUSES,
  invalidateMemories,
  keepListWhileSearching,
  memoriesOptions,
} from "@/routes/_protected.settings/-queries/memories";
import type {
  MemoryListItem,
  MemoryScope,
} from "@/routes/_protected.settings/-queries/memories";
import { memoryMattersOptions } from "@/routes/_protected.settings/-queries/memory-matters";

type MemoryTab = (typeof MEMORY_TABS)[number]["key"];
type MemoryView = "active" | "archived";

/** How long typing rests before the search asks the server. */
const MEMORY_SEARCH_DEBOUNCE_MS = 250;
/** Matches the server per-request bulk limit so large selections split cleanly. */
const BULK_MEMORY_BATCH_SIZE = 100;

const TAB_TO_SCOPE = {
  mine: "user",
  firm: "organization",
  matter: "workspace",
} as const satisfies Record<MemoryTab, MemoryScope>;

export const MemoryPanel = () => {
  const { id } = useAuthenticatedUser();
  const organizationId = useActiveOrganizationId();
  return (
    <MemoryDrafts key={`${organizationId}:${id}`}>
      <MemoryTabs />
    </MemoryDrafts>
  );
};

const MemoryTabs = () => {
  const t = useTranslations();
  const [tab, setTab] = useState<MemoryTab>(MEMORY_TABS[0].key);
  const [visited, setVisited] = useState<readonly MemoryTab[]>([tab]);
  const canCreateFirmMemory = usePermissions({ firmMemory: ["create"] });
  const canUpdateFirmMemory = usePermissions({ firmMemory: ["update"] });
  const canManageWorkspaceMemory = usePermissions({ workspace: ["update"] });

  return (
    <Tabs
      onValueChange={(next: MemoryTab) => {
        setTab(next);
        if (!visited.includes(next)) {
          setVisited([...visited, next]);
        }
      }}
      value={tab}
    >
      <TabsList>
        {MEMORY_TABS.map((entry) => (
          <TabsTab key={entry.key} value={entry.key}>
            {t(entry.labelKey)}
          </TabsTab>
        ))}
      </TabsList>

      <TabsPanel keepMounted={visited.includes("mine")} value="mine">
        <MineMemories />
      </TabsPanel>
      <TabsPanel keepMounted={visited.includes("firm")} value="firm">
        <FirmMemories
          canCreate={canCreateFirmMemory}
          canManage={canUpdateFirmMemory}
        />
      </TabsPanel>
      <TabsPanel keepMounted={visited.includes("matter")} value="matter">
        <MatterMemories canManage={canManageWorkspaceMemory} />
      </TabsPanel>
    </Tabs>
  );
};

const useActiveOrganizationId = () =>
  useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });

const MineMemories = () => {
  const activeOrganizationId = useActiveOrganizationId();

  return (
    <div className={MEMORY_TAB_CONTENT_CLASS}>
      <MemoryList
        key={activeOrganizationId}
        scope={TAB_TO_SCOPE.mine}
        canCreate={true}
        activeOrganizationId={activeOrganizationId}
        canManage={true}
      />
    </div>
  );
};

type FirmMemoriesProps = {
  canCreate: boolean;
  canManage: boolean;
};

const FirmMemories = ({ canCreate, canManage }: FirmMemoriesProps) => {
  const activeOrganizationId = useActiveOrganizationId();

  return (
    <div className={MEMORY_TAB_CONTENT_CLASS}>
      <MemoryList
        key={activeOrganizationId}
        scope={TAB_TO_SCOPE.firm}
        canCreate={canCreate}
        activeOrganizationId={activeOrganizationId}
        canManage={canManage}
      />
    </div>
  );
};

type MatterMemoriesProps = {
  canManage: boolean;
};

const MatterMemories = ({ canManage }: MatterMemoriesProps) => {
  const { id: userId } = useAuthenticatedUser();
  const t = useTranslations("memory");
  const commonT = useTranslations("common");
  const activeOrganizationId = useActiveOrganizationId();
  const {
    data,
    fetchNextPage: fetchNextMatterPage,
    hasNextPage: hasNextMatterPage,
    isError,
    isFetchNextPageError: isNextMatterPageError,
    isFetchingNextPage: isFetchingNextMatterPage,
    refetch,
  } = useInfiniteQuery(
    memoryMattersOptions({ organizationId: activeOrganizationId, userId }),
  );
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);

  // A read again that fails leaves the matters, and the open form, in place.
  const isUnread = isError && data === undefined;
  const workspaces = data ? data.pages.flatMap((page) => page.items) : [];
  const selectedWorkspace = workspaces.find(
    (workspace) => workspace.id === workspaceId,
  );
  const canManageSelectedMatter = canManageMatterMemory({
    canManage,
    status: selectedWorkspace?.status,
  });

  if (isUnread) {
    return (
      <RowsSection>
        <ItemRow
          title={commonT("matter")}
          state={{
            type: "error",
            message: commonT("somethingWentWrong"),
            recovery: {
              label: commonT("retry"),
              onRecover: () => detached(refetch(), "memory-panel.refetch"),
            },
          }}
        />
      </RowsSection>
    );
  }

  return (
    <div className={MEMORY_TAB_CONTENT_CLASS}>
      <RowsSection>
        <RowsPanel>
          <Field>
            <FieldLabel htmlFor="memory-matter-picker">
              {commonT("matter")}
            </FieldLabel>
            <Select
              onValueChange={(value) => setWorkspaceId(value || null)}
              value={workspaceId ?? ""}
            >
              <SelectTrigger className="w-full" id="memory-matter-picker">
                <SelectValue placeholder={commonT("selectAMatter")} />
              </SelectTrigger>
              <SelectPopup>
                {workspaces.map((workspace) => (
                  <SelectItem key={workspace.id} value={workspace.id}>
                    <span className="min-w-0 flex-1">
                      <MatterOptionLabel matter={workspace} />
                    </span>
                    {workspace.status === WORKSPACE_STATUS.archived ? (
                      <span className="text-muted-foreground">
                        {t("views.archived")}
                      </span>
                    ) : null}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {hasNextMatterPage ? (
              <Button
                disabled={isFetchingNextMatterPage}
                disabledReason={commonT("loading")}
                onClick={() => {
                  detached(
                    fetchNextMatterPage(),
                    "memory-panel.fetch-next-matter-page",
                  );
                }}
                size="sm"
                variant="ghost"
              >
                {isFetchingNextMatterPage
                  ? commonT("loading")
                  : commonT("loadMore")}
              </Button>
            ) : null}
          </Field>
        </RowsPanel>
        {isNextMatterPageError ? (
          <ItemRow
            title={commonT("matter")}
            state={{
              type: "error",
              message: commonT("somethingWentWrong"),
              recovery: {
                label: commonT("retry"),
                onRecover: () =>
                  detached(
                    fetchNextMatterPage(),
                    "memory-panel.fetch-next-matter-page",
                  ),
              },
            }}
          />
        ) : null}
        {workspaceId ? null : <RowsEmpty message={t("matterPicker.empty")} />}
      </RowsSection>
      {workspaceId ? (
        <MemoryList
          key={`${activeOrganizationId}:${workspaceId}`}
          scope={TAB_TO_SCOPE.matter}
          canCreate={canManageSelectedMatter}
          workspaceId={workspaceId}
          activeOrganizationId={activeOrganizationId}
          canManage={canManageSelectedMatter}
        />
      ) : null}
    </div>
  );
};

type MemoryListProps = {
  canCreate: boolean;
  activeOrganizationId: string;
  canManage: boolean;
  scope: MemoryScope;
  workspaceId?: string | undefined;
};

const MemoryList = ({
  canCreate,
  activeOrganizationId,
  canManage,
  scope,
  workspaceId,
}: MemoryListProps) => {
  const t = useTranslations("memory");
  const commonT = useTranslations("common");
  const view = INITIAL_MEMORY_STATUSES.list;
  const [searchText, setSearchText] = useState("");
  const debouncedSearchText = useDebouncedValue(
    searchText.trim(),
    MEMORY_SEARCH_DEBOUNCE_MS,
  );
  const { id: userId } = useAuthenticatedUser();
  const listOptions = memoriesOptions({
    activeOrganizationId,
    scope,
    status: view,
    userId,
    ...(debouncedSearchText !== "" && { query: debouncedSearchText }),
    ...(workspaceId !== undefined && { workspaceId }),
  });
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isPending,
    isPlaceholderData,
    isError,
    isFetchNextPageError,
  } = useInfiniteQuery({
    ...listOptions,
    placeholderData: (previousData, previousQuery) =>
      keepListWhileSearching(previousData, previousQuery, listOptions.queryKey),
  });

  const items = data ? data.pages.flatMap((page) => page.items) : [];

  const archiveState = useMemoryArchive({
    activeOrganizationId,
    scope,
    userId,
    workspaceId,
  });
  const searching = searchText !== "" || debouncedSearchText !== "";
  const long = items.length >= 10;
  const { writable, offerSuggestions } = memoryActions({
    scope,
    workspaceId,
    canCreate,
    canManage,
  });
  const suggestions = useMemorySuggestions(
    scope,
    workspaceId,
    offerSuggestions,
  );
  const examples = showStarters(
    scope,
    data !== undefined && items.length === 0,
    archiveState,
    suggestions.data?.pages[0]?.items.length,
  );
  const form =
    scope === "workspace" ? (
      workspaceId && (
        <MemoryCreateForm scope="workspace" workspaceId={workspaceId} />
      )
    ) : (
      <MemoryCreateForm scope={scope} examples={examples} />
    );
  return (
    <>
      {!canManage && !canCreate && (
        <p className="text-muted-foreground text-sm">{t("readOnly")}</p>
      )}
      {(long || searching) && (
        <SearchField
          aria-label={t("searchPlaceholder")}
          clearLabel={commonT("clearSearch")}
          maxLength={MEMORY_SEARCH_MAX_CHARS}
          onValueChange={setSearchText}
          placeholder={t("searchPlaceholder")}
          value={searchText}
        />
      )}
      <div className="group/memories flex flex-col gap-4">
        {!searching && offerSuggestions && (
          <SuggestionsQueue query={suggestions} />
        )}
        {writable && (
          <div
            key="create"
            hidden={searching}
            className={cn(
              "group-has-[[data-memory-edit]]/memories:hidden",
              !long && !searching && "order-last",
            )}
          >
            {form}
          </div>
        )}
        {(items.length > 0 ||
          !writable ||
          searching ||
          isPending ||
          isError) && (
          <MemoryListBody
            activeOrganizationId={activeOrganizationId}
            canManage={canManage}
            isError={isError && data === undefined}
            isPending={isPending}
            isPlaceholderData={isPlaceholderData}
            items={items}
            searchText={debouncedSearchText}
            view={view}
          />
        )}
        {isFetchNextPageError && (
          <p role="alert">{commonT("somethingWentWrong")}</p>
        )}
        {hasNextPage && items.length > 0 && (
          <Button
            className="self-center"
            loading={isFetchingNextPage}
            onClick={() =>
              detached(fetchNextPage(), "memory-panel.fetch-next-page")
            }
            size="sm"
            variant="ghost"
          >
            {commonT("loadMore")}
          </Button>
        )}
      </div>
      {!searching && (
        <MemoryArchive
          activeOrganizationId={activeOrganizationId}
          canManage={canManage}
          state={archiveState}
        />
      )}
    </>
  );
};

type MemoryListBodyProps = {
  activeOrganizationId: string;
  canManage: boolean;
  isError: boolean;
  isPending: boolean;
  /** The previous search's list, shown while this one loads. */
  isPlaceholderData: boolean;
  items: MemoryListItem[];
  /** The search the list answers; empty when it lists everything. */
  searchText: string;
  view: MemoryView;
};

const MemoryListBody = ({
  activeOrganizationId,
  canManage,
  isError,
  isPending,
  isPlaceholderData,
  items,
  searchText,
  view,
}: MemoryListBodyProps) => {
  const t = useTranslations("memory");
  const commonT = useTranslations("common");
  const tErrors = useTranslations("errors");
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const [selectedIds, setSelectedIds] = useState<
    readonly MemoryListItem["id"][]
  >([]);
  const [deleteIds, setDeleteIds] = useState<readonly MemoryListItem["id"][]>(
    [],
  );
  const drafts = useMemoryDraftKeys();

  const visibleIds = items
    .filter((item) => view === "archived" || !drafts.has(item.id))
    .map((item) => item.id);
  const visibleIdSet = new Set(visibleIds);
  const activeSelectedIds = selectedIds.filter((id) => visibleIdSet.has(id));
  const activeSelectedSet = new Set(activeSelectedIds);
  const allVisibleSelected =
    visibleIds.length > 0 && activeSelectedIds.length === visibleIds.length;
  const someVisibleSelected =
    activeSelectedIds.length > 0 && !allVisibleSelected;

  const runBulkMutation = resourceMutation({
    mutation: "bulkMutateMemories",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      action,
      ids,
    }: {
      action: BulkMemoryAction;
      ids: readonly MemoryListItem["id"][];
    }) => {
      const failedIds: MemoryListItem["id"][] = [];
      for (
        let offset = 0;
        offset < ids.length;
        offset += BULK_MEMORY_BATCH_SIZE
      ) {
        const batch = ids.slice(offset, offset + BULK_MEMORY_BATCH_SIZE);
        const { results } = await bulkMutateMemories({ action, ids: batch });
        for (const entry of results) {
          if (entry.outcome !== "updated" && entry.outcome !== "deleted") {
            failedIds.push(entry.id);
          }
        }
      }
      return failedIds;
    },
  });

  const bulkMutation = useMutation({
    mutationFn: runBulkMutation,
    onSuccess: (failedIds, { action, ids }) => {
      setSelectedIds(failedIds);
      if (action === "delete" && failedIds.length > 0) {
        // A late result must not reopen or replace another confirmation.
        setDeleteIds((current) => (current === ids ? failedIds : current));
      }
      if (failedIds.length > 0 && action !== "delete") {
        notifyUserProblem("memory", tErrors("actionFailed"));
      }
    },
    onError: (error, { action }) => {
      analytics.captureError(error, {
        fingerprintKey: "MemoryListBody:bulk",
        scope: { type: "handler", handlerId: "MemoryListBody:bulk" },
      });
      if (action !== "delete") {
        notifyUserError(error, tErrors("actionFailed"));
      }
    },
    onSettled: async () => {
      await invalidateMemories(queryClient, activeOrganizationId);
    },
  });

  const toggleItemSelection = (id: MemoryListItem["id"], checked: boolean) => {
    setSelectedIds((prev) => {
      const next = prev.filter((existing) => existing !== id);
      return checked ? [...next, id] : next;
    });
  };

  const toggleSelectAll = (checked: boolean) => {
    setSelectedIds(checked ? visibleIds : []);
  };

  const emptyMessage = () => {
    if (searchText !== "") {
      return t("searchEmpty", { query: searchText });
    }
    return view === "archived" ? t("archivedEmpty") : t("empty");
  };

  // An empty previous answer is not this search's answer: load until it is.
  if (isPending || (isPlaceholderData && items.length === 0)) {
    return <MemoryRowsPending />;
  }
  if (isError) {
    return (
      <ItemRow
        title={t("pageTitle")}
        state={{ type: "error", message: commonT("somethingWentWrong") }}
      />
    );
  }
  if (items.length === 0) {
    return <RowsEmpty message={emptyMessage()} />;
  }

  return (
    <>
      {canManage && activeSelectedIds.length > 0 ? (
        <div className="py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Checkbox
                aria-label={commonT("selectAll")}
                checked={allVisibleSelected}
                indeterminate={someVisibleSelected}
                onCheckedChange={(checked) => toggleSelectAll(checked)}
              />
              <span className="text-muted-foreground text-xs">
                {activeSelectedIds.length > 0
                  ? commonT("selectedCount", {
                      count: activeSelectedIds.length,
                    })
                  : commonT("selectAll")}
              </span>
            </div>
            {activeSelectedIds.length > 0 ? (
              <div className="flex items-center gap-2">
                {view !== "archived" ? (
                  <Button
                    disabled={bulkMutation.isPending}
                    disabledReason={commonT("loading")}
                    onClick={() =>
                      bulkMutation.mutate({
                        action: "archive",
                        ids: activeSelectedIds,
                      })
                    }
                    size="sm"
                    variant="outline"
                  >
                    {commonT("archive")}
                  </Button>
                ) : null}
                <Button
                  disabled={bulkMutation.isPending}
                  disabledReason={commonT("loading")}
                  onClick={() => setDeleteIds(activeSelectedIds)}
                  size="sm"
                  variant="destructive-outline"
                >
                  {commonT("delete")}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <ul className="divide-y">
        {items.map((memory) => (
          <MemoryRow
            key={memory.id}
            activeOrganizationId={activeOrganizationId}
            canManage={canManage}
            memory={memory}
            onSelectedChange={
              canManage
                ? (checked) => toggleItemSelection(memory.id, checked)
                : undefined
            }
            selecting={activeSelectedIds.length > 0}
            selected={activeSelectedSet.has(memory.id)}
          />
        ))}
      </ul>
      <DestructiveConfirmDialog
        cancelLabel={commonT("cancel")}
        confirmLabel={commonT("delete")}
        confirmation={commonT("delete")}
        description={t("deleteDescription")}
        describeFailure={(error) =>
          describeUserError(error, tErrors("actionFailed"))
        }
        inputLabel={t("deleteConfirmation", {
          confirmation: commonT("delete"),
        })}
        loading={bulkMutation.isPending}
        onConfirm={async () => {
          const failedIds = await bulkMutation.mutateAsync({
            action: "delete",
            ids: deleteIds,
          });
          if (failedIds.length === 0) {
            return "done";
          }
          reportActionFailure("memory");
          return { type: "failed", message: tErrors("actionFailed") };
        }}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteIds([]);
          }
        }}
        open={canManage && deleteIds.length > 0}
        phrase="in-label"
        title={t("deleteTitle")}
      />
    </>
  );
};

function useMemoryArchive({
  activeOrganizationId,
  scope,
  userId,
  workspaceId,
}: Pick<MemoryListProps, "scope" | "workspaceId" | "activeOrganizationId"> & {
  userId: string;
}) {
  const [archiveText, setArchiveText] = useState("");
  const archiveQuery = useDebouncedValue(
    archiveText.trim(),
    MEMORY_SEARCH_DEBOUNCE_MS,
  );
  const archive = useInfiniteQuery(
    memoriesOptions({
      activeOrganizationId,
      scope,
      status: "archived",
      query: archiveQuery || undefined,
      userId,
      workspaceId,
    }),
  );
  const archived = archive.data
    ? archive.data.pages.flatMap((page) => page.items)
    : [];

  return { archive, archived, archiveText, setArchiveText, archiveQuery };
}

type ArchiveState = ReturnType<typeof useMemoryArchive>;

function showStarters(
  scope: MemoryScope,
  empty: boolean,
  state: ArchiveState,
  suggestions: number | undefined,
) {
  return (
    scope === "user" &&
    empty &&
    state.archive.data !== undefined &&
    !state.archiveText &&
    !state.archiveQuery &&
    state.archived.length === 0 &&
    suggestions === 0
  );
}

function MemoryArchive({
  activeOrganizationId,
  canManage,
  state,
}: Pick<MemoryListProps, "activeOrganizationId" | "canManage"> & {
  state: ArchiveState;
}) {
  const { archive, archived, archiveText, setArchiveText, archiveQuery } =
    state;
  const commonT = useTranslations("common");
  const t = useTranslations("memory");
  if (
    archived.length === 0 &&
    archiveText === "" &&
    archiveQuery === "" &&
    !archive.isError
  ) {
    return null;
  }
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={<Button variant="ghost" size="sm" className="group/archive" />}
      >
        <ChevronRightIcon className="group-data-panel-open/archive:rotate-90 rtl:rotate-180" />
        {t("views.archived")}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {(archiveText !== "" ||
          archiveQuery !== "" ||
          archived.length >= 10) && (
          <SearchField
            aria-label={t("searchPlaceholder")}
            clearLabel={commonT("clearSearch")}
            maxLength={MEMORY_SEARCH_MAX_CHARS}
            onValueChange={setArchiveText}
            placeholder={t("searchPlaceholder")}
            value={archiveText}
          />
        )}
        {archive.isError && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              detached(archive.refetch(), "memory-panel.refetch-archive")
            }
          >
            {commonT("retry")}
          </Button>
        )}
        <MemoryListBody
          activeOrganizationId={activeOrganizationId}
          canManage={canManage}
          isError={archive.isError && !archive.data}
          isPending={archive.isPending}
          isPlaceholderData={false}
          items={archived}
          searchText={archiveQuery}
          view="archived"
        />
        {archive.hasNextPage && (
          <Button
            loading={archive.isFetchingNextPage}
            size="sm"
            variant="ghost"
            onClick={() =>
              detached(archive.fetchNextPage(), "memory-panel.fetch-archive")
            }
          >
            {commonT("loadMore")}
          </Button>
        )}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function memoryActions({
  scope,
  workspaceId,
  canCreate,
  canManage,
}: Omit<MemoryListProps, "activeOrganizationId">) {
  const writable =
    canCreate && (scope !== "workspace" || workspaceId !== undefined);
  const offerSuggestions =
    scope === "user" ||
    (scope === "workspace" && workspaceId !== undefined && canManage);

  return { writable, offerSuggestions };
}
