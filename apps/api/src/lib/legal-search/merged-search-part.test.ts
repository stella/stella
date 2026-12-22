import { panic } from "better-result";
import { expect, test } from "bun:test";

import {
  CASE_LAW_SEARCH_PAGINATION_OUTCOMES,
  caseLawPageOutcome,
  isRepeatableSearchOutcome,
  SEARCH_PAGE_END,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  searchPageEnd,
  searchPageOutcome,
} from "@stll/api-contract/search";

import { relaxedPhaseOutcome } from "@/api/handlers/case-law/decisions/search-relaxed";

import { answeredPageOutcome, answeredSearchPart } from "./merged-search-part";

const PAGES = CASE_LAW_SEARCH_PAGINATION_OUTCOMES.flatMap((scan) =>
  Object.values(SEARCH_PAGE_REACH).flatMap((pageReach) =>
    [null, "next"].map((nextCursor) => ({ nextCursor, scan, pageReach })),
  ),
);

test.each(PAGES)(
  "a page ending $scan.type ($scan.reason) at reach $pageReach with cursor $nextCursor never reads complete when it stopped",
  ({ scan, nextCursor, pageReach }) => {
    // A strict hit can leave room for an empty partial scan. Only the
    // partial scan has a cursor, and the next request cannot use it.
    const internalCursor =
      scan === SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE && nextCursor === null;
    const paginationOutcome = internalCursor
      ? searchPageOutcome({
          hitCount: 1,
          nextCursor,
          outcome: caseLawPageOutcome({
            scan: SEARCH_PAGINATION_COMPLETE,
            partialMatches: relaxedPhaseOutcome(
              {
                provider: "index",
                candidates: 0,
                shown: 0,
                nextCursor: {
                  score: 0,
                  id: "boundary",
                  sort: "relevance",
                  windowStart: 100,
                },
              },
              scan,
            ),
          }),
        })
      : scan;
    const page = { nextCursor, paginationOutcome, pageReach };
    const { outcome, next } = answeredSearchPart(page);
    if (internalCursor) {
      expect(next).toEqual({ type: "first" });
      expect(isRepeatableSearchOutcome(outcome)).toBe(false);
    }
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

// A cursor still reaches the rest of a page that stopped short of its slots:
// the next page states its own stop, so this one stays complete and reads as
// more, never as the end.
test("a page that stopped short of its slots with a cursor stays complete and reads as more", () => {
  const page = {
    nextCursor: "next",
    paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
  };
  expect(answeredPageOutcome(page)).toEqual(SEARCH_PAGINATION_COMPLETE);
  expect(
    searchPageEnd({
      nextCursor: page.nextCursor,
      paginationOutcome: answeredPageOutcome(page),
      reach: page.pageReach,
    }),
  ).toBe(SEARCH_PAGE_END.MORE);
  expect(answeredPageOutcome({ ...page, nextCursor: null })).toEqual(
    SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  );
});
