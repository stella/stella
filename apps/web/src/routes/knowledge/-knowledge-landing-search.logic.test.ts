import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { parseRouteSearch, stringifyRouteSearch } from "@/route-search-params";
import {
  knowledgeLandingSearchSchema,
  libraryAddress,
} from "@/routes/knowledge/-knowledge-landing-search.logic";

const reload = (search: Record<string, unknown>) =>
  v.parse(
    knowledgeLandingSearchSchema,
    parseRouteSearch(stringifyRouteSearch(search)),
  );

describe("knowledgeLandingSearchSchema", () => {
  test("keeps the order and its direction across a reload", () => {
    for (const desc of [true, false]) {
      expect(reload({ by: "name", desc, type: "clauses" })).toEqual({
        by: "name",
        desc,
        type: "clauses",
      });
    }
  });

  test("reads the direction an in-app navigation passes", () => {
    expect(v.parse(knowledgeLandingSearchSchema, { desc: true })).toEqual({
      desc: true,
    });
  });

  test("drops a direction it cannot read", () => {
    expect(
      v.parse(knowledgeLandingSearchSchema, parseRouteSearch("?desc=1")),
    ).toEqual({});
  });
});

describe("libraryAddress", () => {
  test("reads a reloaded address as the route does", () => {
    expect(
      libraryAddress(parseRouteSearch("?type=skills&by=name&desc=true")),
    ).toEqual({ tab: "skills", sort: { key: "name", desc: true } });
  });

  test("falls back to All in each order's natural direction", () => {
    expect(libraryAddress(parseRouteSearch("?type=nope&by=name"))).toEqual({
      tab: "all",
      sort: { key: "name", desc: false },
    });
    expect(libraryAddress({})).toEqual({
      tab: "all",
      sort: { key: "used", desc: true },
    });
    // Clause uses are not counted, so their tab opens newest first.
    expect(libraryAddress(parseRouteSearch("?type=clauses"))).toEqual({
      tab: "clauses",
      sort: { key: "updated", desc: true },
    });
  });
});
