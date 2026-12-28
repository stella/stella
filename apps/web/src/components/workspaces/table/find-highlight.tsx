import { createContext, use } from "react";
import type { ReactNode } from "react";

import { SEARCH_HIT_MARK, TextMark } from "@stll/ui/text-mark";

import { splitByMatch } from "@/components/workspaces/table/find-highlight.logic";

/**
 * What a cell, a name and a header mark up.
 *
 * `term` is the find bar's submitted term, never what it currently holds
 * typed: these marks explain the rows already on screen, and a term the server
 * has not answered for yet would mark runs in rows fetched for a different one.
 *
 * `matchesName` follows the scope: once the reader narrows to columns, the
 * search is about those cells, so the row's name and the column headers stop
 * highlighting along with the name half of the query.
 */
export type TableFindHighlight = {
  columnIds: ReadonlySet<string>;
  matchesName: boolean;
  term: string;
};

const FindHighlightContext = createContext<TableFindHighlight | null>(null);

export const useTableFindHighlight = () => use(FindHighlightContext);

/**
 * Mark the runs of `text` the find term produced.
 *
 * With a `columnId` the text is a cell, marked only when that column is one
 * the find actually reached; without one it is the row's name or a column
 * header, marked only while the scope is unrestricted. A row can be on screen
 * because a different column matched, so marking every occurrence would claim
 * a match that never happened.
 */
export const HighlightedText = ({
  columnId,
  text,
}: {
  columnId?: string | undefined;
  text: string;
}): ReactNode => {
  const highlight = use(FindHighlightContext);
  if (!highlight || !isSearched(highlight, columnId)) {
    return text;
  }

  return splitByMatch(text, highlight.term).map((segment) =>
    segment.matched ? (
      <TextMark {...SEARCH_HIT_MARK} key={segment.start}>
        {segment.text}
      </TextMark>
    ) : (
      segment.text
    ),
  );
};

/**
 * Mark a badge or an icon whole when the find reached the `text` it stands
 * for, so a row kept for that text shows why.
 */
export const HighlightedStandIn = ({
  children,
  columnId,
  text,
}: {
  children: ReactNode;
  columnId: string;
  text: string;
}): ReactNode => {
  const highlight = use(FindHighlightContext);
  const isMatched =
    highlight !== null &&
    isSearched(highlight, columnId) &&
    splitByMatch(text, highlight.term).some(({ matched }) => matched);
  return isMatched ? (
    <TextMark {...SEARCH_HIT_MARK}>{children}</TextMark>
  ) : (
    children
  );
};

/**
 * Publish a find to the rows under it. Always rendered, with `null` when no
 * find is running: mounting the provider only while a term is live would
 * remount the table underneath it.
 */
export const FindHighlightScope = ({
  children,
  highlight,
}: {
  children: ReactNode;
  highlight: TableFindHighlight | null;
}) => <FindHighlightContext value={highlight}>{children}</FindHighlightContext>;

const isSearched = (
  highlight: TableFindHighlight,
  columnId: string | undefined,
): boolean =>
  columnId === undefined
    ? highlight.matchesName
    : highlight.columnIds.has(columnId);
