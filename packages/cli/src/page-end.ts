import * as v from "valibot";

import {
  SEARCH_PAGE_END,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_STOPPED_HINT,
  type SearchPageEnd,
} from "./generated/mcp-contract.js";

const pageEndFieldsSchema = v.object({
  paginationOutcome: v.optional(
    v.object({ type: v.string(), reason: v.optional(v.string()) }),
  ),
  pageReach: v.optional(v.picklist(Object.values(SEARCH_PAGE_REACH))),
});

/**
 * What follows a page the server answered, as the API's `searchPageEnd`
 * reads it. A tool states a page's reach in its outcome and answers no
 * reach; an HTTP page answers both; a plain list answers neither and ends
 * at its last cursor. A page whose outcome or reach cannot be read never
 * reads as the end of the results, and an empty page with a cursor is a
 * search that has not found anything yet.
 */
export const pageEndOf = (
  payload: unknown,
  nextCursor: string | null,
): SearchPageEnd => {
  const read = v.safeParse(pageEndFieldsSchema, payload);
  if (
    read.success &&
    read.output.paginationOutcome?.reason ===
      SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.reason
  ) {
    return SEARCH_PAGE_END.STOPPED;
  }
  if (nextCursor !== null) {
    return SEARCH_PAGE_END.MORE;
  }
  if (!read.success) {
    return SEARCH_PAGE_END.STOPPED;
  }
  const { paginationOutcome, pageReach } = read.output;
  const outcomeComplete =
    paginationOutcome === undefined ||
    paginationOutcome.type === SEARCH_PAGINATION_COMPLETE.type;
  const reached =
    pageReach === undefined || pageReach === SEARCH_PAGE_REACH.REACHED;
  return outcomeComplete && reached
    ? SEARCH_PAGE_END.COMPLETE
    : SEARCH_PAGE_END.STOPPED;
};

const PAGE_END_KEYS = ["paginationOutcome", "pageReach"] as const;

/**
 * A merged page as its last page ends: the first page's other fields, the
 * last page's end fields exactly as answered, so the merged page reads the
 * same end the last page did.
 */
export const withLastPageEnd = (
  first: Record<string, unknown>,
  last: Record<string, unknown>,
): Record<string, unknown> => ({
  ...Object.fromEntries(
    Object.entries(first).filter(
      ([key]) => !PAGE_END_KEYS.some((endKey) => endKey === key),
    ),
  ),
  ...Object.fromEntries(
    PAGE_END_KEYS.flatMap((key) => (key in last ? [[key, last[key]]] : [])),
  ),
});

/** The stderr line for a page that stopped with results possibly unread. */
export const STOPPED_NOTICE: string = `stopped: ${SEARCH_STOPPED_HINT}\n`;
