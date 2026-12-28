import { useState } from "react";

import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { useDebouncedCallback } from "@stll/ui/effects";

import { toSearchQuery } from "@/components/collection-empty.logic";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import type { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  clauseCategoriesOptions,
  clauseListOptions,
} from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { ClauseDetailView } from "@/routes/knowledge/-components/clause-detail";
import { ClauseFormDialog } from "@/routes/knowledge/-components/clause-form-dialog";
import { ClauseList } from "@/routes/knowledge/-components/clause-list";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import { ClausesPending } from "@/routes/knowledge/-member/clauses.pending";

// ── Type extraction ──────────────────────────────────

type CatListResponse = Awaited<
  ReturnType<(typeof api)["clause-categories"]["get"]>
>;

type CatListData = Exclude<
  NonNullable<Extract<CatListResponse, { data: unknown }>["data"]>,
  Response
>;

type CategoryItem = CatListData["categories"][number];

// ── View discriminated union ─────────────────────────

type View = { kind: "list" } | { kind: "detail"; clauseId: string };

const clausesRouteApi = getRouteApi("/knowledge/clauses");

const SEARCH_DEBOUNCE_MS = 300;

function RouteComponent() {
  const t = useTranslations();
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  // A link may name the clause to open, or ask for a new one.
  const linkedClause = clausesRouteApi.useSearch({ select: (s) => s.clause });
  const navigate = clausesRouteApi.useNavigate();
  // The open clause and the create dialog are the address's: opening,
  // closing and following a link on this page all change it, and the view
  // follows.
  const view: View =
    linkedClause === undefined || linkedClause === "new"
      ? { kind: "list" }
      : { kind: "detail", clauseId: linkedClause };
  const createOpen = linkedClause === "new";
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [typedSearch, setTypedSearch] = useState("");
  const [searchQuery, setSearchQuery] = useState(() => toSearchQuery(""));
  const applySearch = useDebouncedCallback(
    (typed: string) => setSearchQuery(toSearchQuery(typed)),
    SEARCH_DEBOUNCE_MS,
  );

  const categoriesDataQuery = useQuery(
    clauseCategoriesOptions(activeOrganizationId),
  );
  const categoriesDataView = queryView(categoriesDataQuery);
  useQueryViewError(categoriesDataView, "RouteComponent:query");
  const categoriesData =
    categoriesDataView.type === "items" ? categoriesDataView.items : undefined;
  // Every page read so far, under one query: a refresh after any clause
  // write reads them again in order, and a new filter is a new list. An open
  // clause hides the list, which then only goes stale: the clause saves while
  // the person types, and those saves read no list.
  const clausesQuery = useInfiniteQuery({
    ...clauseListOptions(activeOrganizationId, {
      categoryId: selectedCategory,
      search: searchQuery,
    }),
    enabled: view.kind === "list",
    // A new search or category answers under the page it was asked from.
    placeholderData: keepPreviousData,
  });
  const clausesView = queryView(clausesQuery);

  const categories: CategoryItem[] =
    categoriesData && "categories" in categoriesData
      ? categoriesData.categories
      : [];

  const clauses =
    clausesView.type === "items"
      ? clausesView.items.pages.flatMap((page) => page.items)
      : [];

  // ── Back to list ───────────────────────────────────

  const handleBackToList = () => {
    detached(
      navigate({ replace: true, search: {} }),
      "knowledge-clauses.clear-link",
    );
  };

  // ── Render ─────────────────────────────────────────

  if (view.kind === "detail") {
    return (
      <ClauseDetailView
        // Another clause is another detail view, never this one's state.
        key={view.clauseId}
        categories={categories}
        clauseId={view.clauseId}
        organizationId={activeOrganizationId}
        onBack={handleBackToList}
        onDeleted={handleBackToList}
      />
    );
  }

  if (clausesView.type === "pending") {
    return <ClausesPending />;
  }

  if (clausesView.type === "error") {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <QueryViewFeedback
          message={t("clauses.loadFailed")}
          view={clausesView}
        />
      </div>
    );
  }

  return (
    <>
      <SettledQueryViewFeedback view={categoriesDataView} />
      {/* A refresh or a next page that failed: the pages already read stay,
          and the retry repeats the step that failed. */}
      <SettledQueryViewFeedback
        message={t("clauses.loadFailed")}
        onRetry={
          clausesQuery.isFetchNextPageError
            ? clausesQuery.fetchNextPage
            : undefined
        }
        view={clausesView}
      />
      <ClauseList
        categories={categories}
        clauses={clauses}
        hasMore={clausesQuery.hasNextPage}
        loading={clausesQuery.isFetchingNextPage}
        onCategorySelect={setSelectedCategory}
        onClauseSelect={(clause) => {
          detached(
            navigate({ search: { clause: clause.id } }),
            "knowledge-clauses.open-clause",
          );
        }}
        onLoadMore={() => {
          detached(clausesQuery.fetchNextPage(), "knowledge-clauses.load-more");
        }}
        onNewClause={() => {
          detached(
            navigate({ search: { clause: "new" } }),
            "knowledge-clauses.new-clause",
          );
        }}
        refreshing={clausesQuery.isPlaceholderData}
        search={{
          typed: typedSearch,
          query: searchQuery,
          onType: (typed) => {
            setTypedSearch(typed);
            applySearch(typed);
          },
          onClear: () => {
            applySearch.cancel();
            setTypedSearch("");
            setSearchQuery(toSearchQuery(""));
          },
        }}
        selectedCategoryId={selectedCategory}
      />

      <ClauseFormDialog
        categories={categories}
        onOpenChange={(open) => {
          if (!open && linkedClause === "new") {
            detached(
              navigate({ replace: true, search: {} }),
              "knowledge-clauses.clear-new",
            );
          }
        }}
        open={createOpen}
      />
    </>
  );
}

/** The organization's clause library, or one clause open. */
export function ClausesPage() {
  return (
    <KnowledgeMemberOnly pending={<ClausesPending />}>
      {(organizationId) => <RouteComponent key={organizationId} />}
    </KnowledgeMemberOnly>
  );
}
