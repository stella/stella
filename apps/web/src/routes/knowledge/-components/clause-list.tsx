import { useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  ChevronDownIcon,
  EllipsisIcon,
  ListFilterIcon,
  PlusIcon,
  UploadIcon,
} from "@stll/ui/icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@stll/ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";

import { CollectionEmpty } from "@/components/collection-empty";
import { collectionEmptyReason } from "@/components/collection-empty.logic";
import type { SearchQuery } from "@/components/collection-empty.logic";
import {
  COLLECTION_SEARCH_FIELD_CLASS,
  CollectionCreateContent,
} from "@/components/collection-toolbar.pending";
import { EmptyScreen } from "@/components/empty-screen";
import { ClausesPreview } from "@/components/empty-screen-scenes";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import {
  invokeAppOnlyWrite,
  invokeCapability,
} from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { deletedOrGone, toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { exportBlob } from "@/lib/files/export-blob";
import { downloadFile } from "@/lib/utils";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  CategorySidebar,
  useCategoryOps,
} from "@/routes/knowledge/-components/category-sidebar";
import type {
  CategoryLabels,
  CategoryOps,
} from "@/routes/knowledge/-components/category-sidebar";
import { ClauseImportDialog } from "@/routes/knowledge/-components/clause-import-dialog";
import {
  ClauseListShell,
  ClauseRowBody,
} from "@/routes/knowledge/-components/clause-list.pending";

// ── Types ────────────────────────────────────────────

type CategoryItem = {
  id: string;
  name: string;
  parentId: string | null;
  description: string | null;
};

type ClauseItem = {
  id: string;
  title: string;
  categoryId: string | null;
  currentVersion: number;
  preview: string;
  createdAt: string;
};

type ClauseListProps = {
  categories: CategoryItem[];
  clauses: ClauseItem[];
  /** Whether a further page of the list can be read. */
  hasMore: boolean;
  selectedCategoryId: string | null;
  onCategorySelect: (categoryId: string | null) => void;
  onClauseSelect: (clause: ClauseItem) => void;
  onNewClause: () => void;
  onLoadMore: () => void;
  search: ClauseSearch;
  /** A further page is being read. */
  loading: boolean;
  /** The rows are the previous search's or category's while the new one is
   *  read, so the page keeps its place and the field its text. */
  refreshing: boolean;
};

type ClauseSearch = {
  /** The field's text as typed. */
  typed: string;
  /** The query the rows answer, a moment behind the typing. */
  query: SearchQuery;
  onType: (typed: string) => void;
  onClear: () => void;
};

// ── Main Component ───────────────────────────────────

export const ClauseList = ({
  categories,
  clauses,
  hasMore,
  selectedCategoryId,
  onCategorySelect,
  onClauseSelect,
  onNewClause,
  onLoadMore,
  search,
  loading,
  refreshing,
}: ClauseListProps) => {
  const t = useTranslations();
  const phone = useIsMobile();
  const canCreateClause = usePermissions({ clause: ["create"] });
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const categoryLabels = useClauseCategoryLabels();
  const categoryOps = useClauseCategoryOps();

  const filterLabel =
    selectedCategoryId === "uncategorized"
      ? t("common.uncategorized")
      : (categories.find((category) => category.id === selectedCategoryId)
          ?.name ?? categoryLabels.all);
  const noClausesYet =
    clauses.length === 0 &&
    !refreshing &&
    collectionEmptyReason(
      { query: search.query },
      { active: selectedCategoryId !== null },
    ).kind === "no-records";

  const handleExport = async (format: "json" | "csv") =>
    await invokeAppOnlyWrite("clauses.export.read", async () => {
      const response = await api.clauses.export.post({ format });

      if (response.error) {
        notifyUserError(toAPIError(response.error), t("clauses.exportFailed"), {
          description: userErrorMessage(
            response.error,
            t("common.unexpectedError"),
          ),
        });
        return;
      }

      downloadFile(
        exportBlob(format, response.data, 2),
        `clauses-export.${format}`,
        "non-word",
      );
    });

  return (
    <ClauseListShell
      actions={
        <DropdownMenu>
          <DropdownMenuTrigger
            tooltip={t("common.actions")}
            render={
              <Button
                aria-label={t("common.actions")}
                size="xs"
                variant="ghost"
              >
                <EllipsisIcon />
              </Button>
            }
          />
          <DropdownMenuContent>
            {canCreateClause && (
              <DropdownMenuItem onClick={() => setImportOpen(true)}>
                <UploadIcon />
                {t("common.import")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onClick={() => {
                detached(handleExport("json"), "clause-list.export");
              }}
            >
              {t("clauses.exportAsJson")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                detached(handleExport("csv"), "clause-list.export");
              }}
            >
              {t("clauses.exportAsCsv")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      }
      create={
        canCreateClause && (
          <Button
            aria-label={t("clauses.createClause")}
            onClick={onNewClause}
            size="xs"
            title={t("clauses.createClause")}
          >
            <CollectionCreateContent label={t("clauses.createClause")} />
          </Button>
        )
      }
      filters={
        <Popover open={filterOpen} onOpenChange={setFilterOpen}>
          <PopoverTrigger
            render={
              <Button
                size="xs"
                variant="ghost"
                title={filterLabel}
                aria-label={filterLabel}
              >
                <ListFilterIcon />
                <TruncatedText className="hidden max-w-36 @xl/collection-toolbar:inline-block">
                  {filterLabel}
                </TruncatedText>
                <ChevronDownIcon />
              </Button>
            }
          />
          <PopoverContent className="w-auto" padding="none">
            <ScrollArea axis="vertical" className="max-h-[60dvh]">
              <ClauseCategorySidebar
                categories={categories}
                labels={categoryLabels}
                onSelect={(id) => {
                  onCategorySelect(id);
                  setFilterOpen(false);
                }}
                ops={categoryOps}
                selectedId={selectedCategoryId}
              />
            </ScrollArea>
          </PopoverContent>
        </Popover>
      }
      search={
        noClausesYet ? null : (
          <SearchField
            aria-label={t("clauses.searchPlaceholder")}
            clearLabel={t("common.clearSearch")}
            groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
            onValueChange={search.onType}
            placeholder={
              phone ? t("navigation.search") : t("clauses.searchPlaceholder")
            }
            ref={searchFieldRef}
            size="sm"
            value={search.typed}
          />
        )
      }
    >
      <ClauseImportDialog onOpenChange={setImportOpen} open={importOpen} />

      <div
        aria-busy={refreshing || undefined}
        className="flex-1 overflow-y-auto"
        data-slot="clause-list-body"
      >
        {clauses.length === 0 && !refreshing && (
          <CollectionEmpty
            elsewhere={null}
            filters={{
              active: selectedCategoryId !== null,
              onClear: () => onCategorySelect(null),
              resultsAfterClear: "unknown",
            }}
            layout="page"
            noRecords={
              canCreateClause ? (
                <EmptyScreen
                  description={t("clauses.emptyDescription")}
                  icon={PlusIcon}
                  label={t("clauses.createClause")}
                  onClick={onNewClause}
                  preview={<ClausesPreview />}
                  secondaryAction={
                    <Button onClick={() => setImportOpen(true)} variant="ghost">
                      <UploadIcon />
                      {t("common.import")}
                    </Button>
                  }
                />
              ) : (
                t("clauses.noResults")
              )
            }
            search={{
              field: searchFieldRef,
              onClear: search.onClear,
              query: search.query,
            }}
          />
        )}

        <ul className="mx-auto max-w-4xl divide-y">
          {clauses.map((clause) => (
            <ClauseRow
              categories={categories}
              clause={clause}
              key={clause.id}
              onSelect={() => onClauseSelect(clause)}
            />
          ))}
        </ul>

        {hasMore && (
          <div className="flex justify-center border-t p-3">
            <Button
              disabled={loading}
              disabledReason={t("common.loading")}
              onClick={onLoadMore}
              size="sm"
              variant="ghost"
            >
              {t("common.loadMore")}
            </Button>
          </div>
        )}
      </div>
    </ClauseListShell>
  );
};

// ── Clause Row ───────────────────────────────────────

const ClauseRow = ({
  clause,
  categories,
  onSelect,
}: {
  clause: ClauseItem;
  categories: CategoryItem[];
  onSelect: () => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  const categoryName = clause.categoryId
    ? categories.find((c) => c.id === clause.categoryId)?.name
    : null;

  return (
    <li>
      <Button className="w-full" onClick={onSelect} variant="plain">
        <ClauseRowBody
          className="hover:bg-muted-subtle"
          meta={
            <>
              {categoryName ?? t("common.uncategorized")}
              {" \u00b7 "}
              {format.dateTime(new Date(clause.createdAt), {
                dateStyle: "medium",
              })}
            </>
          }
          title={
            <TruncatedText
              className="text-base font-medium"
              dir="auto"
              render={<span />}
            >
              {clause.title}
            </TruncatedText>
          }
          preview={
            clause.preview ? (
              <TruncatedText lines={2} dir="auto">
                {clause.preview}
              </TruncatedText>
            ) : null
          }
        />
      </Button>
    </li>
  );
};

// ── Category sidebar (clause-flavoured) ──────────────

type ClauseCategorySidebarProps = {
  categories: CategoryItem[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  labels: CategoryLabels;
  ops: CategoryOps;
};

/** Thin wrapper over the shared `CategorySidebar`: resolves clause
 *  permissions, wires the clause-categories api ops, and supplies the
 *  clause-scoped labels. No drag-and-drop (clauses are not draggable). */
const ClauseCategorySidebar = ({
  categories,
  selectedId,
  onSelect,
  labels,
  ops,
}: ClauseCategorySidebarProps) => {
  const canCreate = usePermissions({ clause: ["create"] });
  const canUpdate = usePermissions({ clause: ["update"] });
  const canDelete = usePermissions({ clause: ["delete"] });

  return (
    <CategorySidebar
      categories={categories}
      labels={labels}
      onSelect={onSelect}
      ops={ops}
      permissions={{ canCreate, canUpdate, canDelete }}
      selectedId={selectedId}
    />
  );
};

const clauseCategories = api["clause-categories"];

/** Clause-categories CRUD wired to the API client. Each op surfaces its own
 *  error toast and resolves to the shared `CategoryOps` contract. */
const useClauseCategoryOps = (): CategoryOps => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const renameCategory = resourceMutation({
    mutation: "renameClauseCategory",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ id, name }: { id: string; name: string }) =>
      unwrapApiResponse(
        await invokeCapability("clauses.categories.update", async (request) =>
          clauseCategories({ categoryId: id }).post({ name }, request),
        ),
      ),
  });
  const deleteCategory = resourceMutation({
    mutation: "deleteClauseCategory",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (id: string) =>
      await deletedOrGone("category_not_found", async () =>
        unwrapApiResponse(
          await invokeCapability("clauses.categories.delete", async (request) =>
            clauseCategories({ categoryId: id }).delete(undefined, request),
          ),
        ),
      ),
  });

  return useCategoryOps({
    create: async (name, replay) =>
      await resourceMutation({
        mutation: "createClauseCategory",
        queryClient,
        scope: { type: "organization" },
        mutationFn: async (body: { name: string }) =>
          unwrapApiResponse(
            await invokeCapability(
              "clauses.categories.create",
              async (request) =>
                clauseCategories.put(body, {
                  ...request,
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                    ...request.headers,
                  },
                }),
            ),
          ),
      })({ name }),
    rename: renameCategory,
    remove: deleteCategory,
    saveFailedTitle: t("clauses.saveFailed"),
    deleteFailedTitle: t("clauses.deleteFailed"),
  });
};

const useClauseCategoryLabels = (): CategoryLabels => {
  const t = useTranslations();
  return {
    all: t("clauses.allCategories"),
    createCategory: t("common.createCategory"),
    editCategory: t("common.editCategory"),
    deleteCategory: t("common.deleteCategory"),
    deleteConfirm: t("clauses.categoryDeleteConfirm"),
    nameLabel: t("common.categoryName"),
    namePlaceholder: t("clauses.categoryNamePlaceholder"),
  };
};
