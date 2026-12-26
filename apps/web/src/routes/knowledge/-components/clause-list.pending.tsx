import type { ReactNode } from "react";

import { FaceLabelPending, SearchFieldFace } from "@stll/ui/control-face";
import {
  DownloadIcon,
  PlusIcon,
  TextQuoteIcon,
  UploadIcon,
} from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { CollectionToolbarShell } from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";
import {
  CategoryMobileFilterBarPending,
  CategorySidebarPending,
} from "@/features/knowledge/views/category-sidebar.pending";
import {
  ActionFace,
  KnowledgeRowBody,
  KnowledgeRowsPending,
  RowTitlePending,
} from "@/features/knowledge/views/knowledge-list.pending";

/*
 * The clause library's shape (./clause-list.tsx): the category sidebar, the
 * search and actions bar, the mobile filters and the rows, with no
 * behaviour, so its loading view draws the page it stands in for before any
 * provider mounts.
 */

type ClauseListShellProps = {
  /** The category sidebar, shown from `md` up. */
  sidebar: ReactNode;
  /** The search field, which takes the bar's free width; null leaves the
   *  whole bar out, before there is a clause to find or export. */
  search: ReactNode;
  /** The import, export and create actions at the bar's end. */
  actions: ReactNode;
  /** The category filters below `md`. */
  filters: ReactNode;
  /** The list, and what opens over it. */
  children: ReactNode;
};

/** The clause library's layout, drawn by both phases. */
export const ClauseListShell = ({
  actions,
  children,
  filters,
  search,
  sidebar,
}: ClauseListShellProps) => (
  <div className="flex min-h-0 flex-1 flex-col md:flex-row">
    <div className="hidden md:contents">{sidebar}</div>
    <div className="flex min-h-0 flex-1 flex-col md:border-s">
      {search !== null && (
        <CollectionToolbarShell
          create={actions}
          search={search}
          slot="clause-list-toolbar"
        />
      )}
      {filters}
      {children}
    </div>
  </div>
);

/** A clause row: its tile, title, the category and date line, and the
 *  version at its end. */
export const ClauseRowBody = ({
  className,
  meta,
  title,
  trailing,
}: {
  className?: string | undefined;
  meta: ReactNode;
  title: ReactNode;
  trailing: ReactNode;
}) => (
  <KnowledgeRowBody
    className={cn("w-full px-2 py-3 text-start md:px-4", className)}
    icon={TextQuoteIcon}
    meta={meta}
    title={title}
    trailing={
      <span className="text-muted-foreground shrink-0 text-xs">{trailing}</span>
    }
  />
);

/** The clause library while it loads: the bar's search field and the
 *  actions the member's role gets, and placeholder rows. */
export const ClauseListPending = ({ canCreate }: { canCreate: boolean }) => {
  const allLabel = <PendingText barClassName="w-16" id="clauses.allClauses" />;
  return (
    <ClauseListShell
      actions={
        <>
          {canCreate && (
            <ActionFace
              icon={<UploadIcon />}
              label="common.import"
              labelFromSm
              size="xs"
              variant="outline"
              width="w-12"
            />
          )}
          <ActionFace
            icon={<DownloadIcon />}
            label="clauses.export"
            labelFromSm
            size="xs"
            variant="outline"
            width="w-12"
          />
          {canCreate && (
            <ActionFace
              icon={<PlusIcon />}
              label="clauses.createClause"
              labelFromSm
              size="xs"
              variant="default"
              width="w-20"
            />
          )}
        </>
      }
      filters={
        <CategoryMobileFilterBarPending
          allLabel={allLabel}
          canCreate={canCreate}
          selection="all"
        />
      }
      search={
        <SearchFieldFace
          // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
          className="min-w-0 flex-1 sm:w-64 sm:max-w-[40%] sm:flex-none"
          size="sm"
        >
          <PendingText barClassName="w-32" id="clauses.searchPlaceholder" />
        </SearchFieldFace>
      }
      sidebar={
        <CategorySidebarPending
          allLabel={allLabel}
          canCreate={canCreate}
          selection="all"
        />
      }
    >
      <div className="flex-1 overflow-hidden" data-slot="clause-list-body">
        <KnowledgeRowsPending
          count={8}
          row={(index) => (
            <li key={index}>
              <ClauseRowBody
                meta={<FaceLabelPending className="w-32" />}
                title={<RowTitlePending index={index} />}
                trailing={<FaceLabelPending className="w-8" />}
              />
            </li>
          )}
        />
      </div>
    </ClauseListShell>
  );
};
