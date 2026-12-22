import { describe, expect, expectTypeOf, test } from "bun:test";
import * as v from "valibot";

import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_NOT_COUNTED,
} from "@stll/api-contract/search";

import type { LegislationSearchHandlerAnswer } from "@/api/handlers/legislation/search";
import { searchLegislationSuccessResponseSchema } from "@/api/handlers/legislation/search-schema";
import { CORPUS_SCAN_ENDS } from "@/api/tests/helpers/corpus-scan-ends";

// The public search's answer: it names no projection, so every field.
type SearchLegislationSuccess = Extract<
  LegislationSearchHandlerAnswer,
  { items: readonly unknown[] }
>;

const validResponse = {
  items: [
    {
      match: { type: "strict" },
      documentId: "document-id",
      eli: "eli",
      slug: null,
      title: "title",
      country: "XX",
      language: "xx",
      documentType: null,
      status: "status",
      effectiveDate: null,
      wordingCheck: "date_unchecked",
      versionValidFrom: null,
      versionValidTo: null,
      sourceUrl: null,
      headline: null,
      score: 0,
    },
  ],
  nextCursor: null,
  paginationOutcome: SEARCH_PAGINATION_COMPLETE,
  pageReach: SEARCH_PAGE_REACH.REACHED,
  total: SEARCH_TOTAL_NOT_COUNTED,
} satisfies SearchLegislationSuccess;

describe("legislation search response schema", () => {
  test("matches the handler's complete success payload", () => {
    expectTypeOf<
      v.InferOutput<typeof searchLegislationSuccessResponseSchema>
    >().toEqualTypeOf<SearchLegislationSuccess>();
  });

  test("accepts the complete response", () => {
    expect(v.is(searchLegislationSuccessResponseSchema, validResponse)).toBe(
      true,
    );
  });

  test.each(CORPUS_SCAN_ENDS)("sends $name", ({ end }) => {
    expect(
      v.is(searchLegislationSuccessResponseSchema, {
        ...validResponse,
        paginationOutcome: end.paginationOutcome,
      }),
    ).toBe(true);
  });

  test("rejects a response outside the declared contract", () => {
    expect(
      v.is(searchLegislationSuccessResponseSchema, {
        ...validResponse,
        total: null,
      }),
    ).toBe(false);
  });

  test("sends only the declared fields of a response", () => {
    // The validated output is what leaves the server, so an undeclared field
    // is dropped rather than sent.
    const parsed = v.safeParse(searchLegislationSuccessResponseSchema, {
      ...validResponse,
      unexpected: true,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.output).toEqual(validResponse);
  });
});
