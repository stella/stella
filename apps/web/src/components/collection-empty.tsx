import type { ReactElement, ReactNode, RefObject } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ListEmpty } from "@stll/ui/list";
import { MenuItem } from "@stll/ui/menu";

import { collectionEmptyReason } from "@/components/collection-empty.logic";
import type {
  CollectionFiltersState,
  CollectionSearchState,
  SearchQuery,
} from "@/components/collection-empty.logic";

/** The collection's search box: its text as typed, and how to empty it. */
export type CollectionSearch = CollectionSearchState & {
  readonly onClear: () => void;
  /**
   * The search field, which Clear search hands focus back to so the reader
   * can type the next query. Null only where clearing removes the field
   * itself (a find bar that closes with its search).
   */
  readonly field: RefObject<HTMLInputElement | null> | null;
  /** What else to try when the search misses, for a search with options. */
  readonly missHint?: string;
};

/** Filters beyond the search (a type, a status), and how to drop them all. */
export type CollectionFilters = CollectionFiltersState & {
  /** A direct link can open a filter before the unfiltered list is read. */
  readonly resultsAfterClear?: "unknown" | "available";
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
        /** `page` fills the page body in place of the collection. */
        layout: "page";
        /** The empty collection: its first-use screen, or one line. */
        noRecords: ReactElement | string;
        /**
         * What else the search finds outside this collection, shown under a
         * search miss; null where a miss has nowhere else to look.
         */
        elsewhere: ReactNode;
      }
    | {
        /** `inline` takes the collection's place in a panel or popover, start-aligned. */
        layout: "inline";
        noRecords: ReactElement | string;
        /** As on `page`: what else the search finds outside this collection. */
        elsewhere: ReactNode;
      }
    | {
        /** `list`: the empty row inside a `List`. */
        layout: "list";
        noRecords: ReactElement | string;
      }
    | {
        /** A search miss and its action side by side, wrapping on narrow screens. */
        layout: "row";
        /** The empty row's content: one line, or a line with its action. */
        noRecords: ReactElement | string;
      }
    | {
        /**
         * `menu`: the empty part of a menu, whose Clear search is a menu item
         * the arrow keys reach.
         */
        layout: "menu";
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
export const CollectionEmpty = (props: CollectionEmptyProps): ReactNode => {
  const { layout, search, filters, noRecords } = props;
  const t = useTranslations();
  const reason = collectionEmptyReason(search, filters);

  let miss: {
    line: string;
    hint: string | undefined;
    clear: { label: string; onClear: () => void };
  };
  switch (reason.kind) {
    case "no-records":
      if (layout === "list") {
        return <ListEmpty>{noRecords}</ListEmpty>;
      }
      if (layout === "menu") {
        return (
          <p className="text-muted-foreground px-2 py-1.5 text-sm">
            {noRecords}
          </p>
        );
      }
      if (typeof noRecords !== "string") {
        return noRecords;
      }
      return layout === "inline" || layout === "row" ? (
        <p className="text-muted-foreground text-sm">{noRecords}</p>
      ) : (
        <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-center text-sm">
          {noRecords}
        </div>
      );
    case "no-matches":
      miss = {
        line: t("search.noResults", { query: reason.query }),
        hint: reason.search.missHint,
        clear: {
          label: t("common.clearSearch"),
          onClear: () => {
            reason.search.onClear();
            const { field } = reason.search;
            field?.current?.focus();
          },
        },
      };
      break;
    case "filtered":
      miss = {
        line: t("workspaces.views.noFilterResults"),
        hint:
          reason.filters.resultsAfterClear === "unknown"
            ? undefined
            : t("workspaces.views.noFilterResultsHint"),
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

  if (layout === "row") {
    return (
      <div
        className="flex flex-wrap items-center gap-3 py-3"
        data-collection-empty={reason.kind}
      >
        <p
          className="text-muted-foreground text-sm wrap-anywhere"
          role="status"
        >
          {miss.line}
        </p>
        <Button onClick={miss.clear.onClear} size="sm" variant="outline">
          {miss.clear.label}
        </Button>
      </div>
    );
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

  if (layout === "menu") {
    return (
      <div data-collection-empty={reason.kind}>
        <p className="text-muted-foreground px-2 py-1.5 text-sm" role="status">
          {miss.line}
        </p>
        <MenuItem
          closeOnClick={false}
          onClick={(event) => {
            // The menu's own click handling focuses the activated item; the
            // clear hands focus to the search field instead, and the item it
            // would focus is about to unmount with the miss.
            event.preventBaseUIHandler();
            miss.clear.onClear();
          }}
        >
          {miss.clear.label}
        </MenuItem>
      </div>
    );
  }

  if (props.layout === "inline") {
    const elsewhere = reason.kind === "no-matches" ? props.elsewhere : null;
    return (
      <div
        className="flex flex-col items-start gap-1.5"
        data-collection-empty={reason.kind}
      >
        <div>
          <p className="text-muted-foreground text-sm" role="status">
            {miss.line}
          </p>
          {miss.hint && (
            <p className="text-foreground-strong-muted mt-0.5 text-xs">
              {miss.hint}
            </p>
          )}
        </div>
        <Button onClick={miss.clear.onClear} size="xs" variant="outline">
          {miss.clear.label}
        </Button>
        {elsewhere !== null && <div className="mt-4 w-full">{elsewhere}</div>}
      </div>
    );
  }

  if (
    props.layout === "page" &&
    reason.kind === "no-matches" &&
    props.elsewhere !== null
  ) {
    return (
      <div
        className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-4 py-8"
        data-collection-empty={reason.kind}
      >
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-foreground text-sm font-medium" role="status">
              {miss.line}
            </p>
            {miss.hint && (
              <p className="text-foreground-strong-muted mt-1 text-xs">
                {miss.hint}
              </p>
            )}
          </div>
          <Button onClick={miss.clear.onClear} size="sm" variant="secondary">
            {miss.clear.label}
          </Button>
        </div>
        {props.elsewhere}
      </div>
    );
  }

  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
      data-collection-empty={reason.kind}
    >
      <div>
        <p className="text-muted-foreground text-sm" role="status">
          {miss.line}
        </p>
        {miss.hint && (
          <p className="text-foreground-strong-muted mt-1 text-xs">
            {miss.hint}
          </p>
        )}
      </div>
      <Button onClick={miss.clear.onClear} size="sm" variant="secondary">
        {miss.clear.label}
      </Button>
    </div>
  );
};

/**
 * A search miss beside rows that stay: the search matched nothing, and the
 * collection still lists its fallback (every generic option), so it is not
 * empty and keeps no Clear search of its own. One line, worded by the caller
 * and handed the query to name; nothing while the search is empty.
 * `collection-empty-owner` accepts miss copy here and nowhere else beside a
 * search field.
 */
export const CollectionMissNote = ({
  query,
  line,
}: {
  query: SearchQuery;
  /** The miss, naming `query`. */
  line: (query: SearchQuery) => string;
}): ReactNode =>
  query === "" ? null : (
    <p
      className="text-muted-foreground text-sm"
      data-collection-empty="no-matches"
      role="status"
    >
      {line(query)}
    </p>
  );
