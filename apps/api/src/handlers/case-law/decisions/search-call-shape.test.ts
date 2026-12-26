import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  SEARCH_CALL_FILTER,
  SEARCH_CALL_INTENT,
  SEARCH_CALL_PAGE,
  SEARCH_CALL_PHRASINGS,
  SEARCH_DECISIONS_INPUT_ROLES,
  searchCallCountry,
  type SearchCallShape,
  searchCallShapeOf,
  searchPhrasingClass,
} from "@/api/handlers/case-law/decisions/search-call-shape";
import { searchDecisionsBodySchema } from "@/api/handlers/case-law/decisions/search-schema";
import { LIMITS } from "@/api/lib/limits";
import { encodePaginationCursor } from "@/api/lib/pagination";
import {
  searchCaseLawArgs,
  searchCaseLawCallProfile,
} from "@/api/mcp/stella-tools-case-law-helpers";

const searchCaseLawCallShape = (
  args: Parameters<typeof searchCaseLawCallProfile>[0],
) => searchCaseLawCallProfile(args).shape;

/** One entry of each class the search parses. */
const PHRASINGS = [
  "22 Cdo 2653/2012",
  "ECLI:CZ:NS:2013:22.CDO.2653.2012.1",
  '"náhrada škody"',
  "„odpovědnost za škodu“",
  "náhrada škody",
  "!!! ???",
];

const BUCKET_SIZES = new Map([
  [SEARCH_CALL_PHRASINGS.one, [1]],
  [SEARCH_CALL_PHRASINGS.few, [2, 3]],
  [SEARCH_CALL_PHRASINGS.many, [4, 5]],
]);

/** The shape is one member of the union, not a mix of two branches. */
const expectWellFormed = (shape: SearchCallShape) => {
  expect(Object.values(SEARCH_CALL_INTENT)).toContain(shape.intent);
  expect(Object.values(SEARCH_CALL_FILTER)).toContain(shape.filter);
  expect(Object.values(SEARCH_CALL_PHRASINGS)).toContain(shape.phrasings);
  expect(Object.values(SEARCH_CALL_PAGE)).toContain(shape.page);
  if (shape.intent === SEARCH_CALL_INTENT.provision) {
    expect(shape.phrasings).toBe(SEARCH_CALL_PHRASINGS.one);
    expect(shape.filter).not.toBe(SEARCH_CALL_FILTER.provision);
  }
};

const optional = <T>(arbitrary: fc.Arbitrary<T>) =>
  fc.option(arbitrary, { nil: undefined });

const issuedCursor = encodePaginationCursor(["synthetic", 1]);

const mcpInput = fc.record(
  {
    queries: optional(
      fc.array(fc.constantFrom(...PHRASINGS), {
        minLength: 1,
        maxLength: LIMITS.caseLawSearchQueriesMax,
      }),
    ),
    cursor: optional(fc.constantFrom(issuedCursor, "not-issued")),
    limit: optional(fc.integer({ min: 5, max: 20 })),
    facets: optional(fc.constant(["court" as const])),
    court: optional(fc.constant("Nejvyšší soud")),
    courts: optional(fc.constant(["Nejvyšší soud", "Ústavní soud"])),
    category: optional(fc.constant("A")),
    docket_registers: optional(fc.constant(["Cdo"])),
    senate: optional(fc.integer({ min: 1, max: 99 })),
    provision: optional(fc.constant("§ 2910 OZ")),
    has_legal_sentence: optional(fc.boolean()),
    language: optional(fc.constant("cs")),
    preferred_language: optional(fc.constant("en")),
    decision_type: optional(fc.constant("rozsudek")),
    date_from: optional(fc.constant("2020-01-01")),
    date_to: optional(fc.constant("2024-12-31")),
    sort: optional(fc.constantFrom("relevance", "newest")),
    strict: optional(fc.boolean()),
  },
  { requiredKeys: [] },
);

const httpInput = fc.record(
  {
    query: fc.constantFrom(...PHRASINGS),
    cursor: optional(fc.constant(issuedCursor)),
    offset: optional(fc.integer({ min: 0, max: 40 })),
    court: optional(fc.constant("Nejvyšší soud")),
    courts: optional(fc.constant(["Nejvyšší soud"])),
    provision: optional(fc.constant("§ 2910 OZ")),
    dateFrom: optional(fc.constant("2020-01-01")),
    language: optional(fc.constant("cs")),
    strict: optional(fc.boolean()),
  },
  { requiredKeys: ["query"] },
);

describe("every valid search input has exactly one shape", () => {
  test("every valid search_case_law input maps to one shape", async () => {
    await assertProperty(
      "every valid search_case_law input maps to one shape",
      fc.property(mcpInput, (input) => {
        const parsed = v.safeParse(searchCaseLawArgs, {
          country: "CZE",
          ...input,
        });
        fc.pre(parsed.success);
        const args = parsed.output;
        const shape = searchCaseLawCallShape(args);

        expectWellFormed(shape);
        expect(searchCaseLawCallShape(args)).toEqual(shape);
        expect(shape.intent === SEARCH_CALL_INTENT.provision).toBe(
          args.queries === undefined,
        );
        if (args.queries !== undefined) {
          expect(BUCKET_SIZES.get(shape.phrasings)).toContain(
            args.queries.length,
          );
        }
        expect(shape.page === SEARCH_CALL_PAGE.deep).toBe(
          args.cursor !== undefined,
        );
      }),
    );
  });

  test("every valid HTTP search body maps to one shape", async () => {
    await assertProperty(
      "every valid HTTP search body maps to one shape",
      fc.property(httpInput, (input) => {
        const parsed = v.safeParse(searchDecisionsBodySchema, {
          country: "CZE",
          ...input,
        });
        fc.pre(parsed.success);
        const body = parsed.output;
        const shape = searchCallShapeOf({
          input: body,
          roles: SEARCH_DECISIONS_INPUT_ROLES,
          phrasingClasses: [
            searchPhrasingClass(body.query, searchCallCountry(body.country)),
          ],
        });

        expectWellFormed(shape);
        expect(shape.phrasings).toBe(SEARCH_CALL_PHRASINGS.one);
        expect(shape.page === SEARCH_CALL_PAGE.deep).toBe(
          body.cursor !== undefined || (body.offset ?? 0) > 0,
        );
      }),
    );
  });
});

describe("what a shape says about a call", () => {
  const shapeOf = (args: Record<string, unknown>) => {
    const parsed = v.parse(searchCaseLawArgs, { country: "CZE", ...args });
    return searchCaseLawCallShape(parsed);
  };

  test("a call's intent is its costliest phrasing's", () => {
    expect(shapeOf({ queries: ["22 Cdo 2653/2012"] }).intent).toBe(
      "identifier",
    );
    expect(
      shapeOf({ queries: ["22 Cdo 2653/2012", "náhrada škody"] }).intent,
    ).toBe("term");
    expect(
      shapeOf({ queries: ["náhrada škody", '"náhrada škody"'] }).intent,
    ).toBe("phrase");
  });

  test("one filter kind names itself, two are other", () => {
    expect(shapeOf({ queries: ["a"] }).filter).toBe("none");
    expect(shapeOf({ queries: ["a"], court: "Nejvyšší soud" }).filter).toBe(
      "court",
    );
    expect(shapeOf({ queries: ["a"], courts: ["Nejvyšší soud"] }).filter).toBe(
      "courts",
    );
    expect(shapeOf({ queries: ["a"], provision: "§ 2910 OZ" }).filter).toBe(
      "provision",
    );
    expect(
      shapeOf({
        queries: ["a"],
        court: "Nejvyšší soud",
        date_from: "2020-01-01",
      }).filter,
    ).toBe("other");
  });

  test("a provision list is its own intent, never its own filter", () => {
    expect(shapeOf({ provision: "§ 2910 OZ" })).toEqual({
      intent: "provision",
      filter: "none",
      phrasings: "1",
      page: "first",
    });
    expect(
      shapeOf({ provision: "§ 2910 OZ", court: "Nejvyšší soud" }).filter,
    ).toBe("court");
  });

  test("presentation does not change the shape", () => {
    expect(
      shapeOf({
        queries: ["a"],
        limit: 5,
        sort: "newest",
        strict: true,
        preferred_language: "en",
      }),
    ).toEqual(shapeOf({ queries: ["a"] }));
  });
});
