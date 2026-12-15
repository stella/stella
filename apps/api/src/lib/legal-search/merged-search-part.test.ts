import { panic } from "better-result";
import { expect, test } from "bun:test";

import {
  type CaseLawSearchPaginationOutcome,
  SEARCH_PAGE_END,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  searchPageEnd,
} from "@stll/api-contract/search";

import { answeredSearchPart } from "./merged-search-part";

const OUTCOMES: readonly CaseLawSearchPaginationOutcome[] = [
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
];

const PAGES = OUTCOMES.flatMap((paginationOutcome) =>
  Object.values(SEARCH_PAGE_REACH).flatMap((pageReach) =>
    [null, "next"].map((nextCursor) => ({
      nextCursor,
      paginationOutcome,
      pageReach,
    })),
  ),
);

test.each(PAGES)(
  "a page ending $paginationOutcome.type ($paginationOutcome.reason) at reach $pageReach with cursor $nextCursor never reads complete when it stopped",
  (page) => {
    const { outcome, next } = answeredSearchPart(page);
    const end = searchPageEnd({
      nextCursor: page.nextCursor,
      paginationOutcome: page.paginationOutcome,
      reach: page.pageReach,
    });
    // The page itself states every stop its end shows.
    if (end === SEARCH_PAGE_END.STOPPED) {
      expect(outcome.type).toBe("truncated");
    }
    // Reading the derived outcome back gives the same end: nothing is lost.
    expect(
      searchPageEnd({
        nextCursor: page.nextCursor,
        paginationOutcome: outcome,
        reach: page.pageReach,
      }),
    ).toBe(end);
    // A stated stop is kept as stated.
    if (page.paginationOutcome.type === "truncated") {
      expect(outcome).toEqual(page.paginationOutcome);
    }
    // The next page carries what this one said.
    switch (next.type) {
      case "first":
        expect(outcome).toEqual(
          SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
        );
        break;
      case "continues":
        expect(next.cursor).toBe(page.nextCursor ?? panic("No cursor"));
        break;
      case "ended":
        expect(end).toBe(SEARCH_PAGE_END.COMPLETE);
        break;
      case "stopped":
        expect(end).toBe(SEARCH_PAGE_END.STOPPED);
        expect(outcome).toEqual(next.outcome);
        break;
      default:
        next satisfies never;
        panic("Unhandled merged search part");
    }
  },
);
