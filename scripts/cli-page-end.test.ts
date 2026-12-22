import { expect, test } from "bun:test";

import {
  CASE_LAW_SEARCH_PAGINATION_OUTCOMES,
  SEARCH_PAGE_END,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
  searchPageEnd,
} from "../packages/api-contract/src/search";
import { pageEndOf } from "../packages/cli/src/page-end";

// The published CLI cannot import the private contract, so it reads a page's
// end itself. This binds that reading to the contract's over every page a
// tool (outcome only), an HTTP route (outcome and reach) or a plain list
// (neither) answers.
const OUTCOMES = [
  undefined,
  ...CASE_LAW_SEARCH_PAGINATION_OUTCOMES,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
];
const REACHES = [undefined, ...Object.values(SEARCH_PAGE_REACH)];
const PAGES = OUTCOMES.flatMap((paginationOutcome) =>
  REACHES.flatMap((pageReach) =>
    [null, "next"].map((nextCursor) => ({
      nextCursor,
      paginationOutcome,
      pageReach,
    })),
  ),
);

test.each(PAGES)(
  "the CLI reads the end of a page ($paginationOutcome, reach $pageReach, cursor $nextCursor) as the contract does",
  ({ nextCursor, paginationOutcome, pageReach }) => {
    const payload = {
      ...(paginationOutcome === undefined ? {} : { paginationOutcome }),
      ...(pageReach === undefined ? {} : { pageReach }),
    };
    expect(pageEndOf(payload, nextCursor)).toBe(
      searchPageEnd({
        nextCursor,
        paginationOutcome: paginationOutcome ?? SEARCH_PAGINATION_COMPLETE,
        reach: pageReach ?? SEARCH_PAGE_REACH.REACHED,
      }),
    );
  },
);

test.each([
  { paginationOutcome: "complete" },
  { paginationOutcome: { reason: "scan_budget" } },
  { pageReach: "sideways" },
])("a page whose end cannot be read never reads as the end: %o", (payload) => {
  expect(pageEndOf(payload, null)).toBe(SEARCH_PAGE_END.STOPPED);
});
