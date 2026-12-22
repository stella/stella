import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  caseLawPageOutcome,
  type CaseLawSearchPaginationOutcome,
  countedSearchTotal,
  isMomentarySearchStop,
  isRepeatableSearchOutcome,
  mergedScanOutcome,
  SEARCH_PAGE_END,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
  SEARCH_PHASE_NOT_DUE,
  SEARCH_TOTAL_NOT_COUNTED,
  SEARCH_TOTAL_TYPE,
  searchPageEnd,
  searchPageOutcome,
  type SearchPaginationOutcome,
  type SearchPhaseCompletion,
  toolPageEnd,
} from "./search";

describe("search total", () => {
  test("represents counted and uncounted results without null", () => {
    expect(countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 3)).toEqual({
      type: "exact",
      count: 3,
    });
    expect(countedSearchTotal(SEARCH_TOTAL_TYPE.ESTIMATE, 4)).toEqual({
      type: "estimate",
      count: 4,
    });
    expect(SEARCH_TOTAL_NOT_COUNTED).toEqual({ type: "not_counted" });
  });

  test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY])(
    "rejects invalid counts: %s",
    (count) => {
      expect(() => countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, count)).toThrow(
        "non-negative safe integer",
      );
    },
  );
});

/** Every way a scan can stop. */
const SCAN_STOPS = [
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
] as const;
// Every member of the union is listed: a stop added to the type and not
// here fails to compile rather than going untested.
true satisfies SearchPaginationOutcome extends (typeof SCAN_STOPS)[number]
  ? true
  : never;

/** Every way the partial-match phase can end, its own stops included. */
const PHASE_ENDS: readonly SearchPhaseCompletion[] = [
  SEARCH_PHASE_NOT_DUE,
  ...SCAN_STOPS.map((outcome) => ({ state: "finished" as const, outcome })),
  { state: "skipped" },
];

const isComplete = (outcome: { type: string }) =>
  outcome.type === SEARCH_PAGINATION_COMPLETE.type;

describe("a case-law page's outcome, over every phase's stop", () => {
  const cases = SCAN_STOPS.flatMap((scan) =>
    PHASE_ENDS.map((partialMatches) => ({ scan, partialMatches })),
  );

  test.each(cases)(
    "scan $scan.type / partial matches $partialMatches.state",
    ({ scan, partialMatches }) => {
      const outcome = caseLawPageOutcome({ scan, partialMatches });
      const partialComplete =
        partialMatches.state === "not_due" ||
        (partialMatches.state === "finished" &&
          isComplete(partialMatches.outcome));
      // Complete exactly when every phase let it be.
      expect(isComplete(outcome)).toBe(isComplete(scan) && partialComplete);
      if (partialMatches.state === "skipped") {
        expect(outcome).toEqual(
          SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
        );
      }
      // Kept for the next caller only when every phase's stop may be.
      if (partialMatches.state === "finished") {
        expect(isRepeatableSearchOutcome(outcome)).toBe(
          isRepeatableSearchOutcome(scan) &&
            isRepeatableSearchOutcome(partialMatches.outcome),
        );
      }
    },
  );

  test("a partial pass that finished at its own budget stops the page", () => {
    expect(
      caseLawPageOutcome({
        scan: SEARCH_PAGINATION_COMPLETE,
        partialMatches: {
          state: "finished",
          outcome: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
        },
      }),
    ).toEqual(SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET);
  });

  test("every page outcome is one some combination of stops reaches", () => {
    const reached = new Set(
      cases.map((phases) => JSON.stringify(caseLawPageOutcome(phases))),
    );
    const all: readonly CaseLawSearchPaginationOutcome[] = [
      ...SCAN_STOPS,
      SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
    ];
    expect(reached).toEqual(
      new Set(all.map((outcome) => JSON.stringify(outcome))),
    );
  });
});

const PAGE_STOPS = [
  ...SCAN_STOPS,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
] as const;
true satisfies CaseLawSearchPaginationOutcome extends (typeof PAGE_STOPS)[number]
  ? true
  : never;

test("a merged answer keeps one of its own stops, repeatable only when every part is", () => {
  assertProperty(
    "a merged answer keeps one of its own stops, repeatable only when every part is",
    fc.property(
      fc.array(fc.constantFrom(...PAGE_STOPS), { maxLength: 6 }),
      (parts) => {
        const merged = mergedScanOutcome(parts);
        expect(isComplete(merged)).toBe(parts.every(isComplete));
        // Never a reason no part reported.
        if (!isComplete(merged)) {
          expect(parts).toContainEqual(merged);
        }
        expect(isRepeatableSearchOutcome(merged)).toBe(
          parts.every(isRepeatableSearchOutcome),
        );
        // The same answer whatever order the parts came in, and merged again
        // with any of its parts.
        expect(mergedScanOutcome(parts.toReversed())).toEqual(merged);
        for (const part of parts) {
          expect(mergedScanOutcome([merged, part])).toEqual(merged);
        }
      },
    ),
  );
});

test.each([
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
])("a part's $reason is not lost beside another part's scan budget", (stop) => {
  for (const parts of [
    [SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET, stop],
    [stop, SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET],
  ]) {
    expect(mergedScanOutcome(parts)).toEqual(stop);
  }
});

describe("a page's own outcome, over every stop, hit count and cursor", () => {
  const pages = PAGE_STOPS.flatMap((outcome) =>
    [0, 1, 25].flatMap((hitCount) =>
      [null, "cursor"].map((nextCursor) => ({ hitCount, nextCursor, outcome })),
    ),
  );

  test.each(pages)(
    "$outcome with $hitCount hits and cursor $nextCursor",
    (page) => {
      const outcome = searchPageOutcome(page);
      const endless = page.hitCount === 0 && page.nextCursor !== null;
      // An empty page with a cursor is never complete. A page is called
      // empty only when it is one, or when a part of it read empty.
      if (endless) {
        expect(isComplete(outcome)).toBe(false);
      } else if (page.outcome !== SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE) {
        expect(outcome).not.toEqual(SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE);
      }
      // The weakest stop is kept: hits another part found never turn a stop
      // of the moment into an answer the next caller may be served.
      if (!isRepeatableSearchOutcome(page.outcome)) {
        expect(isRepeatableSearchOutcome(outcome)).toBe(false);
      }
      // A page whose reads left something behind that no cursor reaches is
      // not complete either.
      if (page.nextCursor === null && !isComplete(page.outcome)) {
        expect(isComplete(outcome)).toBe(false);
      }
      // Settled once: deriving it again from the same page changes nothing.
      expect(searchPageOutcome({ ...page, outcome })).toEqual(outcome);
      // No client reads it as the end of the results, nor as a page with hits.
      const end = searchPageEnd({
        nextCursor: page.nextCursor,
        paginationOutcome: outcome,
        reach: SEARCH_PAGE_REACH.REACHED,
      });
      expect(end === SEARCH_PAGE_END.COMPLETE).toBe(
        page.nextCursor === null && isComplete(outcome),
      );
      if (endless && isComplete(page.outcome)) {
        expect(end).toBe(SEARCH_PAGE_END.STOPPED);
      }
    },
  );
});

test("only a stop of the moment is kept from the next caller", () => {
  expect(isRepeatableSearchOutcome(SEARCH_PAGINATION_COMPLETE)).toBe(true);
  expect(
    isRepeatableSearchOutcome(SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET),
  ).toBe(true);
  for (const outcome of [
    SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
    SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
    SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  ]) {
    expect(isRepeatableSearchOutcome(outcome)).toBe(false);
    expect(isMomentarySearchStop(outcome.reason)).toBe(true);
  }
  expect(
    isMomentarySearchStop(SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET.reason),
  ).toBe(true);
  expect(
    isMomentarySearchStop(SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason),
  ).toBe(false);
  // A complete answer carries no reason at all.
  expect(isMomentarySearchStop(undefined)).toBe(false);
});

test("a tool page ends as its outcome says, and a page that states its reach is no tool page", () => {
  expect(toolPageEnd({ nextCursor: null, paginationOutcome: undefined })).toBe(
    SEARCH_PAGE_END.COMPLETE,
  );
  expect(
    toolPageEnd({
      nextCursor: null,
      paginationOutcome: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
    }),
  ).toBe(SEARCH_PAGE_END.STOPPED);
  expect(
    toolPageEnd({
      nextCursor: "next",
      paginationOutcome: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
    }),
  ).toBe(SEARCH_PAGE_END.STOPPED);
  expect(
    searchPageEnd({
      nextCursor: "next",
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      reach: SEARCH_PAGE_REACH.SCAN_BUDGET,
    }),
  ).toBe(SEARCH_PAGE_END.STOPPED);
  const reachedShort = {
    nextCursor: null,
    paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
  };
  // @ts-expect-error -- a page with its own reach ends by searchPageEnd, never as a tool page.
  toolPageEnd(reachedShort);
});
