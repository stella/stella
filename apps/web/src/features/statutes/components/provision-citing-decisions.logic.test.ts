import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  citationSectionView,
  orderCitingDecisions,
} from "./provision-citing-decisions.logic";

// A small id alphabet, so generated lists overlap the way a leading read and
// the full list do: the same decision arriving through both.
const decisionsArbitrary = fc.array(
  fc.constantFrom("a", "b", "c", "d", "e", "f").map((decisionId) => ({
    decisionId,
  })),
);

const idsOf = <T extends string>(rows: readonly { decisionId: T }[]) =>
  rows.map((row) => row.decisionId);

describe("orderCitingDecisions", () => {
  test("pinned leading decisions head one list, each decision once and marked", () => {
    const ordered = orderCitingDecisions({
      leading: [{ decisionId: "b" }, { decisionId: "d" }],
      pinLeading: true,
      rest: [{ decisionId: "a" }, { decisionId: "b" }, { decisionId: "c" }],
    });

    expect(
      ordered.map(({ decision, leading }) => [decision.decisionId, leading]),
    ).toEqual([
      ["b", true],
      ["d", true],
      ["a", false],
      ["c", false],
    ]);
  });

  test("a filtered list keeps its own rows and order, marking the leading ones", () => {
    const ordered = orderCitingDecisions({
      leading: [{ decisionId: "b" }, { decisionId: "d" }],
      pinLeading: false,
      rest: [{ decisionId: "c" }, { decisionId: "b" }],
    });

    expect(
      ordered.map(({ decision, leading }) => [decision.decisionId, leading]),
    ).toEqual([
      ["c", false],
      ["b", true],
    ]);
  });

  test("every decision is listed once, leading ones first and marked exactly when they lead", async () => {
    await assertProperty(
      "every decision is listed once, leading ones first and marked exactly when they lead",
      fc.property(
        decisionsArbitrary,
        decisionsArbitrary,
        fc.boolean(),
        (leading, rest, pinLeading) => {
          const ordered = orderCitingDecisions({ leading, pinLeading, rest });
          const ids = ordered.map(({ decision }) => decision.decisionId);
          const leadingIds = new Set(idsOf(leading));
          const expected = new Set([
            ...(pinLeading ? idsOf(leading) : []),
            ...idsOf(rest),
          ]);

          expect(new Set(ids).size).toBe(ids.length);
          expect(new Set(ids)).toEqual(expected);
          for (const row of ordered) {
            expect(row.leading).toBe(leadingIds.has(row.decision.decisionId));
          }
          if (pinLeading) {
            const firstOther = ordered.findIndex((row) => !row.leading);
            expect(
              firstOther === -1 ||
                ordered.slice(firstOther).every((row) => !row.leading),
            ).toBe(true);
          }
        },
      ),
    );
  });
});

const leadingReads = {
  pending: { status: "pending", hasRows: false },
  error: { status: "error", hasRows: false },
  rows: { status: "success", hasRows: true },
  empty: { status: "success", hasRows: false },
} as const;

const listReads = {
  ...leadingReads,
  cursor: leadingReads.empty,
};

const countReads = {
  building: { status: "building", value: undefined },
  counted: { status: "ready", value: 12 },
  missing: { status: "ready", value: undefined },
  error: { status: "error", value: undefined },
} as const;

const sectionCases = [false, true].flatMap((filtered) =>
  Object.entries(countReads).flatMap(([counts, projection]) =>
    Object.entries(listReads).flatMap(([page, list]) =>
      Object.entries(leadingReads).map(([head, leading]) => ({
        filtered,
        counts,
        projection,
        page,
        list,
        head,
        leading,
      })),
    ),
  ),
);

for (const {
  filtered,
  counts,
  projection,
  page,
  list,
  head,
  leading,
} of sectionCases) {
  test(`citation section filtered=${filtered} counts=${counts} list=${page} leading=${head}`, () => {
    const view = citationSectionView({
      filtered,
      counts: projection,
      list: { ...list, hasNextPage: page === "cursor" },
      leading,
    });
    // The filter form is available in every visible section. Only a terminal
    // filter miss may show empty copy and its dedicated clear action.
    if (filtered) {
      expect(view.visible).toBe(true);
    }
    expect(view.count).toBe(counts === "counted" ? 12 : null);
    expect(view.filteredEmpty).toBe(filtered && page === "empty");
    expect(view.retryCounts).toBe(counts === "error");
    expect(view.visible && view.retryList).toBe(page === "error");
    expect(view.visible && view.retryLeading).toBe(head === "error");
    expect(view.visible && view.loadMore).toBe(page === "cursor");
    if (page === "rows" || head === "rows") {
      expect(view.visible).toBe(true);
    }
    if (!filtered && (head === "pending" || head === "empty")) {
      const suppressLoader =
        counts === "missing" && head === "pending" && page === "pending";
      expect(view.visible).toBe(page !== "empty" && !suppressLoader);
    }
  });
}
