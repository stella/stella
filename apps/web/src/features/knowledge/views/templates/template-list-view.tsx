import type { DragEvent, ReactElement, ReactNode } from "react";
import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { compareByLocale } from "@stll/collation";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { XIcon } from "@stll/ui/icons";
import { SearchField } from "@stll/ui/search-field";
import { SegmentedIconToggle } from "@stll/ui/segmented-icon-toggle";
import { TruncatedText } from "@stll/ui/truncated-text";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import {
  COLLECTION_SEARCH_FIELD_CLASS,
  CollectionToolbarShell,
} from "@/components/collection-toolbar.pending";
import type {
  KnowledgeActions,
  KnowledgeSource,
} from "@/features/knowledge/views/knowledge-seam";
import { KnowledgeStatusMessage } from "@/features/knowledge/views/knowledge-status-message";
import {
  TEMPLATE_DENSITY_OPTIONS,
  TEMPLATE_LIST_LAYOUT,
  TEMPLATE_TOOLBAR_SLOT,
  TemplateListHeading,
  TemplateListPending,
  TemplateRowsPending,
} from "@/features/knowledge/views/templates/template-list-shape";
import type { TemplateListLayout } from "@/features/knowledge/views/templates/template-list-shape";
import type {
  KnowledgeTemplate,
  TemplateDensity,
  TemplateTagFilter,
} from "@/features/knowledge/views/templates/templates-seam";
import { selectLang, useI18nStore } from "@/i18n/i18n-store";
import { usePresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import { optionalArray } from "@/lib/arrays";

/** The per-row context a route needs to render one row of the list. */
type TemplateRowContext = {
  allTags: string[];
  density: TemplateDensity;
};

type TemplateListViewProps = {
  source: KnowledgeSource<"templates">;
  actions: KnowledgeActions<"templates">;
  /** Renders one row, normally a `TemplateRowView` with the route's actions. */
  renderRow: (
    template: KnowledgeTemplate,
    row: TemplateRowContext,
  ) => ReactElement | null;
  /** Shown instead of the list when there is nothing to list and no filter. */
  emptyState?: ReactElement | undefined;
  /** Desktop navigation beside the list. */
  sidebar?: ((filter: TemplateTagFilter) => ReactNode) | undefined;
  /** Filters above the list on narrow screens. */
  mobileFilters?: ((filter: TemplateTagFilter) => ReactNode) | undefined;
  /** Controls at the end of the list header. */
  toolbar?: ReactNode;
  /** A way to another catalogue, before the toolbar's actions. */
  catalogueTab?: ReactNode;
  /** A note above the rows. */
  teaser?: ReactNode;
  /** Dialogs the route owns, rendered inside the list. */
  children?: ReactNode;
};

// Only the file-drop affordance — NOT the internal template-row drag (which
// carries its own MIME type, not files) — should light up the list.
const isFileDrag = (e: DragEvent) => e.dataTransfer.types.includes("Files");

const TemplateListView = ({
  source,
  actions,
  renderRow,
  emptyState,
  sidebar,
  mobileFilters,
  toolbar,
  catalogueTab,
  teaser,
  children,
}: TemplateListViewProps) => {
  const t = useTranslations();
  const lang = useI18nStore(selectLang);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [query, setQuery] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const {
    prefs: { templateDensity: density },
    setPrefs,
  } = usePresentationPrefs();
  const {
    status,
    templates,
    selectedCategoryId,
    hasNextPage,
    isFetchingNextPage,
    hasFailedRead,
  } = source;
  const { clearCategory, dropFile, loadMore, retry } = actions;
  const searchQuery = toSearchQuery(query);
  const narrowed = searchQuery !== "" || tagFilter !== null;

  // The search and the tags are matched here, so a narrowed list needs every
  // template: only then is "nothing matches" true.
  useExternalSyncEffect(() => {
    // A page that failed waits for the reader to ask for it again.
    if (narrowed && hasNextPage && !isFetchingNextPage && !hasFailedRead) {
      loadMore();
    }
  }, [narrowed, hasNextPage, isFetchingNextPage, hasFailedRead, loadMore]);

  const changeDensity = (next: TemplateDensity) => {
    setPrefs(() => ({ templateDensity: next }));
  };

  const handleDragOver = (e: DragEvent) => {
    if (!dropFile || !isFileDrag(e)) {
      return;
    }
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e: DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  const handleDrop = (e: DragEvent) => {
    if (!isFileDrag(e)) {
      return;
    }
    e.preventDefault();
    setIsDragOver(false);
    if (!dropFile) {
      return;
    }
    const file = e.dataTransfer.files.item(0);
    if (!file) {
      return;
    }
    dropFile(file);
  };

  if (status === "ready" && templates.length === 0 && !selectedCategoryId) {
    return emptyState ?? null;
  }

  // The chosen tag stays among the tags while its templates are away.
  const allTags = [
    ...new Set([
      ...(tagFilter === null ? [] : [tagFilter]),
      ...templates.flatMap((template) => optionalArray(template.tags)),
    ]),
  ].toSorted(compareByLocale(lang));

  const visibleTemplates = filterBySearchQuery({
    items: tagFilter
      ? templates.filter((template) => template.tags?.includes(tagFilter))
      : templates,
    query,
    fields: ({ name, whenToUse, tags }) => [
      name,
      whenToUse ?? "",
      ...optionalArray(tags),
    ],
  });

  const filter: TemplateTagFilter = {
    tags: allTags,
    selectedTag: tagFilter,
    selectTag: setTagFilter,
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col md:flex-row"
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="border-foreground/30 bg-background/80 pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-xl border-2 border-dashed opacity-100 transition-opacity">
          <p className="text-foreground text-sm font-medium">
            {t("templates.dropToCreate")}
          </p>
        </div>
      )}

      {sidebar && <div className="hidden md:contents">{sidebar(filter)}</div>}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col md:border-s">
        <TemplateListHeading />
        <CollectionToolbarShell
          create={
            <>
              {catalogueTab}
              {toolbar}
            </>
          }
          search={
            <SearchField
              ref={searchFieldRef}
              aria-label={t("templates.searchTemplates")}
              clearLabel={t("common.clearSearch")}
              groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
              onValueChange={setQuery}
              placeholder={t("templates.searchTemplates")}
              size="sm"
              value={query}
            />
          }
          slot={TEMPLATE_TOOLBAR_SLOT}
          view={
            <>
              <DensityToggle density={density} onChange={changeDensity} />
              {tagFilter && (
                <Button
                  aria-label={`${t("common.remove")}: ${tagFilter}`}
                  className="min-w-0 shrink max-md:hidden"
                  onClick={() => setTagFilter(null)}
                  size="xs"
                  tooltip={<bdi>{tagFilter}</bdi>}
                  variant="muted"
                >
                  <TruncatedText className="max-w-40" dir="auto" hint={false}>
                    {tagFilter}
                  </TruncatedText>
                  <XIcon />
                </Button>
              )}
            </>
          }
        />

        {mobileFilters?.(filter)}

        <div
          aria-busy={status === "loading"}
          className="flex-1 overflow-y-auto"
        >
          {teaser}
          {status === "loading" && (
            <TemplateRowsPending density={density} hasCategory />
          )}
          {status === "ready" &&
            visibleTemplates.length === 0 &&
            !hasNextPage && (
              <CollectionEmpty
                elsewhere={null}
                filters={{
                  active: tagFilter !== null || selectedCategoryId !== null,
                  onClear: () => {
                    setTagFilter(null);
                    clearCategory?.();
                  },
                }}
                layout="page"
                noRecords={t("templates.noTemplates")}
                search={{
                  field: searchFieldRef,
                  onClear: () => setQuery(""),
                  query: searchQuery,
                }}
              />
            )}

          <ul className="divide-y">
            {visibleTemplates.map((template) =>
              renderRow(template, { allTags, density }),
            )}
          </ul>

          {(status === "error" || hasFailedRead) && (
            <div className="flex flex-wrap items-center gap-2 border-t px-2 py-3 md:px-4">
              <p className="text-muted-foreground text-sm" role="status">
                {t("templates.loadFailed")}
              </p>
              {retry && (
                <Button
                  loading={isFetchingNextPage}
                  onClick={retry}
                  size="sm"
                  variant="outline"
                >
                  {t("common.retry")}
                </Button>
              )}
            </div>
          )}
          {hasNextPage && !hasFailedRead && (
            <div className="border-t p-1">
              <Button
                className="w-full"
                disabled={isFetchingNextPage}
                disabledReason={t("common.loading")}
                onClick={loadMore}
                size="sm"
                variant="muted"
              >
                {t("common.loadMore")}
              </Button>
            </div>
          )}
        </div>
      </div>

      {children}
    </div>
  );
};

const DENSITY_LABEL_KEYS = {
  compact: "common.compact",
  comfortable: "common.comfortable",
} as const satisfies Record<TemplateDensity, string>;

type DensityToggleProps = {
  density: TemplateDensity;
  onChange: (density: TemplateDensity) => void;
};

const DensityToggle = ({ density, onChange }: DensityToggleProps) => {
  const t = useTranslations();

  return (
    <SegmentedIconToggle
      onChange={onChange}
      options={TEMPLATE_DENSITY_OPTIONS.map((option) => ({
        ...option,
        label: t(DENSITY_LABEL_KEYS[option.value]),
      }))}
      value={density}
    />
  );
};

// The list's pending phase at the reader's density: the presentation cookie
// gives it, so the server and the hydrating browser agree.
const TemplateListSkeleton = ({
  canCreate,
  layout,
}: {
  canCreate: boolean;
  layout: TemplateListLayout;
}) => {
  const {
    prefs: { templateDensity: density },
  } = usePresentationPrefs();
  return (
    <TemplateListPending
      canCreate={canCreate}
      density={density}
      layout={layout}
    />
  );
};

/**
 * The template library as one view: a skeleton while the source loads, a
 * message when it fails, then the list. Once the list has shown it stays, its
 * search, tag and category with it, and only its rows load or fail.
 */
export const TemplateLibraryView = (props: TemplateListViewProps) => {
  const t = useTranslations();
  const { status } = props.source;
  const [hadShown, setHadShown] = useState(false);
  const hasShown = hadShown || status === "ready";
  if (hadShown !== hasShown) {
    setHadShown(hasShown);
  }

  if (status === "loading" && !hasShown) {
    return (
      <TemplateListSkeleton
        // The library's toolbar is its create action, there when the member
        // may create.
        canCreate={Boolean(props.toolbar)}
        layout={
          props.sidebar === undefined
            ? TEMPLATE_LIST_LAYOUT.catalogue
            : TEMPLATE_LIST_LAYOUT.library
        }
      />
    );
  }
  if (status === "error" && !hasShown) {
    return (
      <KnowledgeStatusMessage>
        {t("templates.loadFailed")}
      </KnowledgeStatusMessage>
    );
  }
  return <TemplateListView {...props} />;
};
