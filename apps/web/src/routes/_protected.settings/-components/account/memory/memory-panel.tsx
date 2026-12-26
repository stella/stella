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
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import { useDebouncedValue } from "@stll/ui/effects";
import { Field, FieldLabel } from "@stll/ui/field";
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
import { canManageMatterMemory } from "@/routes/_protected.settings/-components/account/memory/memory-panel.logic";
import {
  MEMORY_FILTERS_CLASS,
  MEMORY_SEARCH_GROUP_CLASS,
  MEMORY_TAB_CONTENT_CLASS,
  MemoryRowsPending,
} from "@/routes/_protected.settings/-components/account/memory/memory-panel.pending";
import { MemoryRow } from "@/routes/_protected.settings/-components/account/memory/memory-row";
import { MEMORY_TABS } from "@/routes/_protected.settings/-components/account/memory/memory-tabs.logic";
import { SuggestionsQueue } from "@/routes/_protected.settings/-components/account/memory/suggestions-queue";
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
  const t = useTranslations();
  const [tab, setTab] = useState<MemoryTab>(MEMORY_TABS[0].key);
  const canCreateFirmMemory = usePermissions({ firmMemory: ["create"] });
  const canUpdateFirmMemory = usePermissions({ firmMemory: ["update"] });
  const canManageWorkspaceMemory = usePermissions({ workspace: ["update"] });

  return (
    <Tabs onValueChange={setTab} value={tab}>
      <TabsList>
        {MEMORY_TABS.map((entry) => (
          <TabsTab key={entry.key} value={entry.key}>
            {t(entry.labelKey)}
          </TabsTab>
        ))}
      </TabsList>

      <TabsPanel value="mine">
        <MineMemories />
      </TabsPanel>
      <TabsPanel value="firm">
        <FirmMemories
          canCreate={canCreateFirmMemory}
          canManage={canUpdateFirmMemory}
        />
      </TabsPanel>
      <TabsPanel value="matter">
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
      <SuggestionsQueue scope="user" />
      <MemoryCreateForm scope="user" />
      <MemoryList
        scope={TAB_TO_SCOPE.mine}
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
      {canCreate ? <MemoryCreateForm scope="organization" /> : null}
      <MemoryList
        scope={TAB_TO_SCOPE.firm}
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
        <>
          {canManageSelectedMatter ? (
            <>
              <SuggestionsQueue scope="workspace" workspaceId={workspaceId} />
              <MemoryCreateForm scope="workspace" workspaceId={workspaceId} />
            </>
          ) : null}
          <MemoryList
            scope={TAB_TO_SCOPE.matter}
            workspaceId={workspaceId}
            activeOrganizationId={activeOrganizationId}
            canManage={canManageSelectedMatter}
          />
        </>
      ) : null}
    </div>
  );
};

type MemoryListProps = {
  activeOrganizationId: string;
  canManage: boolean;
  scope: MemoryScope;
  workspaceId?: string | undefined;
};

const MemoryList = ({
  activeOrganizationId,
  canManage,
  scope,
  workspaceId,
}: MemoryListProps) => {
  const t = useTranslations("memory");
  const commonT = useTranslations("common");
  const [view, setView] = useState<MemoryView>(INITIAL_MEMORY_STATUSES.list);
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

  return (
    <>
      <RowsSection>
        <RowsPanel>
          <div className={MEMORY_FILTERS_CLASS}>
            <SearchField
              aria-label={t("searchPlaceholder")}
              clearLabel={commonT("clearSearch")}
              groupClassName={MEMORY_SEARCH_GROUP_CLASS}
              maxLength={MEMORY_SEARCH_MAX_CHARS}
              onValueChange={setSearchText}
              placeholder={t("searchPlaceholder")}
              value={searchText}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                aria-pressed={view === "active"}
                onClick={() => setView("active")}
                size="sm"
                variant={view === "active" ? "secondary" : "ghost"}
              >
                {commonT("active")}
              </Button>
              <Button
                aria-pressed={view === "archived"}
                onClick={() => setView("archived")}
                size="sm"
                variant={view === "archived" ? "secondary" : "ghost"}
              >
                {t("views.archived")}
              </Button>
            </div>
          </div>
        </RowsPanel>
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
        {isFetchNextPageError ? (
          <ItemRow
            title={t("pageTitle")}
            state={{ type: "error", message: commonT("somethingWentWrong") }}
          />
        ) : null}
      </RowsSection>
      {hasNextPage && items.length > 0 ? (
        <Button
          className="self-center"
          disabled={isFetchingNextPage}
          disabledReason={commonT("loading")}
          onClick={() => {
            detached(fetchNextPage(), "memory-panel.fetch-next-page");
          }}
          size="sm"
          variant="ghost"
        >
          {isFetchingNextPage ? commonT("loading") : commonT("loadMore")}
        </Button>
      ) : null}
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
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const visibleIds = items.map((item) => item.id);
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
    mutationFn: async (action: BulkMemoryAction) => {
      const failedIds: MemoryListItem["id"][] = [];
      for (
        let offset = 0;
        offset < activeSelectedIds.length;
        offset += BULK_MEMORY_BATCH_SIZE
      ) {
        const batch = activeSelectedIds.slice(
          offset,
          offset + BULK_MEMORY_BATCH_SIZE,
        );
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
    onSuccess: (failedIds, action) => {
      setSelectedIds(failedIds);
      if (failedIds.length > 0 && action !== "delete") {
        notifyUserProblem("memory", tErrors("actionFailed"));
      }
    },
    onError: (error, action) => {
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
      {canManage ? (
        <RowsPanel>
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
                    onClick={() => bulkMutation.mutate("archive")}
                    size="sm"
                    variant="outline"
                  >
                    {commonT("archive")}
                  </Button>
                ) : null}
                <Button
                  disabled={bulkMutation.isPending}
                  disabledReason={commonT("loading")}
                  onClick={() => setConfirmDeleteOpen(true)}
                  size="sm"
                  variant="destructive-outline"
                >
                  {commonT("delete")}
                </Button>
              </div>
            ) : null}
          </div>
        </RowsPanel>
      ) : null}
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
          selected={activeSelectedSet.has(memory.id)}
        />
      ))}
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
          const failedIds = await bulkMutation.mutateAsync("delete");
          if (failedIds.length === 0) {
            return "done";
          }
          reportActionFailure("memory");
          return { type: "failed", message: tErrors("actionFailed") };
        }}
        onOpenChange={setConfirmDeleteOpen}
        open={confirmDeleteOpen}
        title={t("deleteTitle")}
      />
    </>
  );
};
