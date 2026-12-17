import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";

import { publicDecisionSearchSchema } from "./-case-detail-search";
import {
  optionalLawCountrySchema,
  optionalLawSearchQuerySchema,
} from "./-search-query.logic";

describe("law search query validation", () => {
  test("accepts queries above the old UI cap through the API boundary", () => {
    for (const length of [257, SEARCH_QUERY_MAX_LENGTH]) {
      const query = "x".repeat(length);
      expect(v.parse(optionalLawSearchQuerySchema, query)).toBe(query);
    }
    expect(
      v.safeParse(
        optionalLawSearchQuerySchema,
        "x".repeat(SEARCH_QUERY_MAX_LENGTH + 1),
      ).success,
    ).toBe(false);
  });
  test("trims before applying the bound and omits empty queries", () => {
    const query = "x".repeat(SEARCH_QUERY_MAX_LENGTH);
    expect(v.parse(optionalLawSearchQuerySchema, `  ${query}  `)).toBe(query);
    expect(v.parse(optionalLawSearchQuerySchema, "  ")).toBeUndefined();
    expect(v.parse(optionalLawSearchQuerySchema, undefined)).toBeUndefined();
  });
});

test("law country and decision links trim before applying their own bounds", () => {
  expect(v.parse(optionalLawCountrySchema, " ABC ")).toBe("ABC");
  expect(v.parse(optionalLawCountrySchema, " ")).toBeUndefined();
  expect(v.is(optionalLawCountrySchema, "ABCD")).toBe(false);
  const query = "x".repeat(512);
  expect(v.parse(publicDecisionSearchSchema, { q: ` ${query} ` }).q).toBe(
    query,
  );
  expect(
    v.parse(publicDecisionSearchSchema, { q: `${query}x` }).q,
  ).toBeUndefined();
});
