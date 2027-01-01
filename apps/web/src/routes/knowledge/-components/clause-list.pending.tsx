import type { ReactElement, ReactNode } from "react";

import {
  ButtonFace,
  FaceLabelPending,
  SearchFieldFace,
} from "@stll/ui/control-face";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  ListFilterIcon,
} from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import {
  CollectionCreateContent,
  CollectionToolbarShell,
} from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";
import {
  KnowledgeRowsPending,
  RowTitlePending,
} from "@/features/knowledge/views/knowledge-list.pending";

export const ClauseListShell = ({
  actions,
  create,
  children,
  filters,
  search,
}: {
  actions: ReactNode;
  create: ReactNode;
  children: ReactNode;
  filters: ReactNode;
  search: ReactNode;
}) => (
  <div className="flex min-h-0 flex-1 flex-col">
    {search !== null && (
      <CollectionToolbarShell
        actions={actions}
        create={create}
        search={search}
        view={<div data-slot="clause-list-filter">{filters}</div>}
        slot="clause-list-toolbar"
      />
    )}
    {children}
  </div>
);

export const ClauseRowBody = ({
  className,
  meta,
  title,
  preview,
}: {
  className?: string | undefined;
  meta: ReactNode;
  title: ReactNode;
  preview: ReactElement | null;
}) => (
  <span
    className={cn(
      "flex w-full items-center gap-4 px-5 py-4 text-start whitespace-normal",
      className,
    )}
  >
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      {title}
      {preview !== null && (
        <span className="text-sm wrap-anywhere" dir="auto">
          {preview}
        </span>
      )}
      <span className="text-muted-foreground text-xs">{meta}</span>
    </span>
    <ChevronRightIcon className="text-muted-foreground size-4 shrink-0 rtl:rotate-180" />
  </span>
);

export const ClauseListPending = ({ canCreate }: { canCreate: boolean }) => (
  <ClauseListShell
    actions={
      <ButtonFace size="xs" variant="ghost">
        <EllipsisIcon />
      </ButtonFace>
    }
    create={
      canCreate && (
        <ButtonFace size="xs" variant="default">
          <CollectionCreateContent
            label={
              <PendingText barClassName="w-20" id="clauses.createClause" />
            }
          />
        </ButtonFace>
      )
    }
    filters={
      <ButtonFace size="xs" variant="ghost">
        <ListFilterIcon />
        <span className="hidden @xl/collection-toolbar:inline">
          <PendingText barClassName="w-16" id="clauses.allCategories" />
        </span>
        <ChevronDownIcon />
      </ButtonFace>
    }
    search={
      <SearchFieldFace
        // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
        className="min-w-0 flex-1 @2xl/collection-toolbar:w-64 @2xl/collection-toolbar:flex-none"
        size="sm"
      >
        <span className="sm:hidden">
          <PendingText barClassName="w-12" id="navigation.search" />
        </span>
        <span className="hidden sm:inline">
          <PendingText barClassName="w-32" id="clauses.searchPlaceholder" />
        </span>
      </SearchFieldFace>
    }
  >
    <div className="flex-1 overflow-hidden" data-slot="clause-list-body">
      <div className="mx-auto max-w-4xl">
        <KnowledgeRowsPending
          count={8}
          row={(index) => (
            <li key={index}>
              <ClauseRowBody
                meta={<FaceLabelPending className="w-32" />}
                title={<RowTitlePending index={index} />}
                preview={<FaceLabelPending className="w-3/4" />}
              />
            </li>
          )}
        />
      </div>
    </div>
  </ClauseListShell>
);
