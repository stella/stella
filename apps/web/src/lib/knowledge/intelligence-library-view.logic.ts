import { panic } from "better-result";

import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";

import {
  ALL_TAB_GROUP_PREVIEW,
  LIBRARY_SORT_DEFAULT_DESC,
  librarySortForKind,
} from "@/lib/knowledge/intelligence-library.logic";
import type {
  LibraryEntry,
  LibraryGroup,
  LibraryKind,
  LibraryKindRead,
  LibrarySort,
  LibrarySortKey,
  LibraryTab,
  LibraryView,
} from "@/lib/knowledge/intelligence-library.logic";

/*
 * What the loaded Intelligence library runs over the model in
 * ./intelligence-library.logic.ts: ordering, filtering and the sort menu.
 * Only the page imports it, so it loads with the page, not with the startup
 * graph its pending view is part of.
 */

/** The sort a menu choice leads to: the open order again flips its
 *  direction; another order starts in its natural direction. */
const nextLibrarySort = (
  current: LibrarySort,
  key: LibrarySortKey,
): LibrarySort =>
  current.key === key
    ? { key, desc: !current.desc }
    : { key, desc: LIBRARY_SORT_DEFAULT_DESC[key] };

/**
 * The order the address keeps after a menu choice on `tab`. The address keeps
 * one order for every tab; a tab that shows another order in its place (the
 * clauses tab shows last change for most used) keeps that order when the
 * choice is the one it already shows, so the choice changes only the
 * direction rather than replacing the order other tabs show.
 */
export const nextLibrarySortOnTab = (
  kept: LibrarySort,
  key: LibrarySortKey,
  tab: LibraryTab,
): LibrarySort => {
  const shown = tab === "all" ? kept : librarySortForKind(kept, tab);
  const next = nextLibrarySort(shown, key);
  return shown.key !== kept.key && next.key === shown.key
    ? { key: kept.key, desc: next.desc }
    : next;
};

type CompareText = (left: string, right: string) => number;

/** Two items by their last change in `direction` (-1 newest first), then
 *  by title. */
const compareUpdated = (
  left: LibraryEntry,
  right: LibraryEntry,
  direction: number,
  compareText: CompareText,
): number => {
  // The API writes every timestamp as UTC ISO text, which orders as
  // written; an item with none (built-in) comes last.
  const leftAt = left.updatedAt ?? "";
  const rightAt = right.updatedAt ?? "";
  if (leftAt !== rightAt) {
    return (leftAt < rightAt ? -1 : 1) * direction;
  }
  return compareText(left.title, right.title);
};

/** The comparator factor of a direction: descending reverses. */
const sortDirection = (desc: boolean): number => (desc ? -1 : 1);

/** A group's order: built-in items first, then by the sort; items used
 *  equally often follow the newest change first, then the name. */
const compareEntries =
  (sort: LibrarySort, compareText: CompareText) =>
  (left: LibraryEntry, right: LibraryEntry): number => {
    const leftBuiltIn = left.builtIn === true;
    if (leftBuiltIn !== (right.builtIn === true)) {
      return leftBuiltIn ? -1 : 1;
    }
    const direction = sortDirection(sort.desc);
    switch (sort.key) {
      case "used": {
        const leftUses = left.usage?.uses ?? 0;
        const rightUses = right.usage?.uses ?? 0;
        if (leftUses !== rightUses) {
          return (leftUses - rightUses) * direction;
        }
        return compareUpdated(
          left,
          right,
          sortDirection(LIBRARY_SORT_DEFAULT_DESC.updated),
          compareText,
        );
      }
      case "updated": {
        return compareUpdated(left, right, direction, compareText);
      }
      case "name": {
        return compareText(left.title, right.title) * direction;
      }
      default: {
        sort.key satisfies never;
        return panic(`Unhandled library sort: ${String(sort.key)}`);
      }
    }
  };

/**
 * What the library draws for a tab, a query and a sort: on All, each kind's
 * first few; on a kind's tab, all of that kind. A query filters on title and
 * description (case- and accent-insensitive), shows every match, and drops
 * the complete groups with none. A kind whose read failed keeps its group,
 * which says so; one whose read stopped short claims no count.
 */
export const buildLibraryView = ({
  compareText,
  kinds,
  query,
  reads,
  sort,
  tab,
}: {
  /** Orders two titles in the reader's language. */
  compareText: CompareText;
  reads: Readonly<Record<LibraryKind, LibraryKindRead>>;
  /** The kinds this member's library shows, in order. */
  kinds: readonly LibraryKind[];
  query: string;
  sort: LibrarySort;
  tab: LibraryTab;
}): LibraryView => {
  const searching = query.trim().length > 0;
  const matches = createSearchQueryMatcher(query);
  const matchCounts = new Map<LibraryKind, number | null>();
  const groups: LibraryGroup[] = [];
  for (const kind of kinds) {
    const read = reads[kind];
    // A kind whose uses are not counted orders by last change instead.
    const order = compareEntries(librarySortForKind(sort, kind), compareText);
    const shownOnTab = tab === "all" || tab === kind;
    // A failed read claims no count: what it holds may be out of date.
    const known = read.complete && !read.failed;
    const all = read.entries.toSorted(order);
    const matching = searching
      ? all.filter(
          (entry) => matches(entry.title) || matches(entry.description),
        )
      : all;
    const matchCount = known ? matching.length : null;
    matchCounts.set(kind, matchCount);
    if (!shownOnTab) {
      continue;
    }
    // A known kind with no match leaves the search; one read only in part
    // may hold a match further on, and a failed one says so, so they stay.
    if (searching && matching.length === 0 && known) {
      continue;
    }
    groups.push({
      kind,
      failed: read.failed,
      complete: known,
      total: known ? all.length : null,
      matches: matchCount,
      shown:
        tab === "all" && !searching
          ? matching.slice(0, ALL_TAB_GROUP_PREVIEW)
          : matching,
    });
  }
  const countOf = (kind: LibraryKind) => matchCounts.get(kind) ?? null;
  const knownCounts = kinds
    .map(countOf)
    .filter((count): count is number => count !== null);
  const tabCounts: Record<LibraryTab, number | null> = {
    // All claims a count only when every kind's is known.
    all:
      knownCounts.length === kinds.length
        ? knownCounts.reduce((sum, count) => sum + count, 0)
        : null,
    skills: countOf("skills"),
    templates: countOf("templates"),
    styles: countOf("styles"),
    clauses: countOf("clauses"),
    playbooks: countOf("playbooks"),
  };
  return {
    groups,
    tabCounts,
    searching,
    nothingMatches: searching && groups.length === 0,
  };
};
