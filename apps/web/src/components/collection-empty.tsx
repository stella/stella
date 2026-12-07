import type { ReactElement, ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ListEmpty } from "@stll/ui/list";

import { collectionEmptyReason } from "@/components/collection-empty.logic";
import type {
  CollectionFiltersState,
  CollectionSearchState,
} from "@/components/collection-empty.logic";

/** The collection's search box: its text as typed, and how to empty it. */
export type CollectionSearch = CollectionSearchState & {
  readonly onClear: () => void;
};

/** Filters beyond the search (a type, a status), and how to drop them all. */
export type CollectionFilters = CollectionFiltersState & {
  readonly onClear: () => void;
};

type CollectionEmptyNarrowing = {
  /** The search over the collection; null only when it has none. */
  search: CollectionSearch | null;
  /** The collection's other filters; null only when it has none. */
  filters: CollectionFilters | null;
};

export type CollectionEmptyProps = CollectionEmptyNarrowing &
  (
    | {
        /** Fills the page body in place of the collection. */
        layout: "page";
        /** The empty collection: its first-use screen, or one line. */
        noRecords: ReactElement | string;
      }
    | {
        /** The empty row inside a `List`. */
        layout: "list";
        noRecords: string;
      }
  );

/**
 * What a collection shows when it shows nothing. The one owner of the
 * difference between "nothing matches" and "nothing here yet": a page states
 * its search and filters, and its first-use copy (`noRecords`) appears only
 * while neither narrows the list. A miss names the query and offers the way
 * back. `collection-empty-owner` keeps first-use screens and the empty rows of
 * searchable lists inside this component.
 */
export const CollectionEmpty = ({
  layout,
  search,
  filters,
  noRecords,
}: CollectionEmptyProps): ReactNode => {
  const t = useTranslations();
  const reason = collectionEmptyReason(search, filters);

  let miss: { line: string; clear: { label: string; onClear: () => void } };
  switch (reason.kind) {
    case "no-records":
      if (layout === "list") {
        return <ListEmpty>{noRecords}</ListEmpty>;
      }
      return typeof noRecords === "string" ? (
        <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-center text-sm">
          {noRecords}
        </div>
      ) : (
        noRecords
      );
    case "no-matches":
      miss = {
        line: t("search.noResults", { query: reason.query }),
        clear: {
          label: t("common.clearSearch"),
          onClear: reason.search.onClear,
        },
      };
      break;
    case "filtered":
      miss = {
        line: t("workspaces.views.noFilterResults"),
        clear: {
          label: t("common.clearFilters"),
          onClear: reason.filters.onClear,
        },
      };
      break;
    default:
      reason satisfies never;
      return panic("Unhandled collection empty reason");
  }

  if (layout === "list") {
    return (
      <ListEmpty data-collection-empty={reason.kind}>
        <span className="min-w-0 flex-1" role="status">
          {miss.line}
        </span>
        <Button onClick={miss.clear.onClear} size="xs" variant="muted">
          {miss.clear.label}
        </Button>
      </ListEmpty>
    );
  }

  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
      data-collection-empty={reason.kind}
    >
      <p className="text-muted-foreground text-sm" role="status">
        {miss.line}
      </p>
      <Button onClick={miss.clear.onClear} size="sm" variant="secondary">
        {miss.clear.label}
      </Button>
    </div>
  );
};
