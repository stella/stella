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

/** A cursor continues the search unless the scan read an empty page. */
export const pageEndOf = (
  payload: unknown,
  nextCursor: string | null,
): SearchPageEnd => {
  const read = v.safeParse(pageEndFieldsSchema, payload);
  if (!read.success) {
    return SEARCH_PAGE_END.STOPPED;
  }
  const { paginationOutcome, pageReach } = read.output;
  if (
    paginationOutcome?.reason === SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE.reason
  ) {
    return SEARCH_PAGE_END.STOPPED;
  }
  if (nextCursor !== null) {
    return SEARCH_PAGE_END.MORE;
  }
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
const mergeEndFields = (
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

const phrasings = v.array(v.looseObject({ query: v.string() }));
const mergedSearch = v.object({ searches: phrasings });

/** The merged cursor can continue a different phrasing from the one that stopped. */
export const shouldReportStop = (
  payload: unknown,
  end: SearchPageEnd,
): boolean =>
  end === SEARCH_PAGE_END.STOPPED ||
  (v.is(mergedSearch, payload) &&
    payload.searches.some(
      (search) => pageEndOf(search, null) === SEARCH_PAGE_END.STOPPED,
    ));

const retryWarning = v.object({
  code: v.picklist(["phrasing_timed_out", "partial_matches_unread"]),
});
const warnings = v.array(v.unknown());

export const withLastPageEnd = (
  first: Record<string, unknown>,
  last: Record<string, unknown>,
): Record<string, unknown> => {
  const page = mergeEndFields(first, last);
  const initial = first["searches"];
  const final = last["searches"];
  if (!v.is(phrasings, initial) || !v.is(phrasings, final)) {
    return page;
  }
  // Settled phrasings stay in input order. A retry may supply its first
  // counts and durable notes on any page, before later pages omit them.
  return {
    ...page,
    searches: final.map((search, index) => {
      const prior = initial.at(index);
      if (prior?.query !== search.query) {
        return search;
      }
      const merged = mergeEndFields({ ...search, ...prior }, search);
      const earlier = prior["warnings"];
      const latest = search["warnings"];
      if (!v.is(warnings, earlier) || !v.is(warnings, latest)) {
        return merged;
      }
      // Only the last page knows which retries are still outstanding.
      const durable = earlier.filter((note) => !v.is(retryWarning, note));
      const seen = new Set(durable.map((note) => JSON.stringify(note)));
      return {
        ...merged,
        warnings: [
          ...durable,
          ...latest.filter((note) => !seen.has(JSON.stringify(note))),
        ],
      };
    }),
  };
};

/** The stderr line for a page that stopped with results possibly unread. */
export const STOPPED_NOTICE: string = `stopped: ${SEARCH_STOPPED_HINT}\n`;
