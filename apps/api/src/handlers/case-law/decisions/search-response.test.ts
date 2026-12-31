import { panic } from "better-result";
import { describe, expect, expectTypeOf, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { COURT_TIER_LABELS } from "@stll/api-contract/case-law-court-tiers";
import { DECISION_TYPE_KIND_OTHER } from "@stll/api-contract/case-law-decision-types";
import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PHASE_NOT_DUE,
  SEARCH_TOTAL_NOT_COUNTED,
} from "@stll/api-contract/search";
import {
  courtListenerClusterReference,
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import { assertProperty } from "@stll/property-testing";

import { DECISION_DATE_OBSERVATION_METADATA_KEY } from "@/api/lib/case-law/decision-date-observation-metadata";
import {
  LEGAL_SEARCH_PROJECTION,
  type LegalSearchProjection,
} from "@/api/lib/legal-search/search-projection";
import { LIMITS } from "@/api/lib/limits";
import { escapeSearchHtml } from "@/api/lib/search/highlight";
import { responseByteBound } from "@/api/lib/search/response-byte-bound";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  type CaseLawSearchAnswer,
  type CaseLawSearchHit,
  type CaseLawSearchResult,
  projectCaseLawSearchResponse,
  projectCaseLawSearchResult,
} from "./search-response";
import { searchDecisionsSuccessResponseSchema } from "./search-schema";

type SearchResponse = v.InferOutput<
  typeof searchDecisionsSuccessResponseSchema
>;
const responseWithText = (text: string): CaseLawSearchAnswer => {
  const bucket = { value: text, label: text, count: Number.MAX_SAFE_INTEGER };
  const hit = {
    decisionId: text,
    caseNumber: text,
    caseNumberType: "case-number",
    slug: text,
    ecli: text,
    identifiers: [{ type: "case-number", value: text }],
    court: text,
    courtAbbreviation: text,
    courtTier: COURT_TIER_LABELS[0],
    country: text,
    language: text,
    languageAlternates: Array.from(
      { length: LIMITS.caseLawLanguageAlternatesPerGroupMax + 1 },
      () => ({
        caseNumber: text,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: text,
        court: text,
        decisionDate: text,
        id: text,
        language: text,
        slug: text,
      }),
    ),
    decisionDate: text,
    decisionType: text,
    decisionTypeKind: "finding",
    sourceUrl: text,
    keywords: null,
    headnote: {
      type: "keywords",
      items: Array.from(
        { length: LIMITS.caseLawHeadnoteKeywords + 1 },
        () => text,
      ),
      omitted: 0,
    },
    textWithheldReason: null,
    headline: `<mark>${escapeSearchHtml(text)}</mark>`,
    anchorId: text,
    citationCount: Number.MAX_VALUE,
    citationAuthority: -Number.MAX_VALUE,
    textAvailability: "available",
    matchingPassages: Number.MAX_SAFE_INTEGER,
    match: "all_terms",
    matchedTerms: [],
    missingTerms: [],
    createdAt: text,
  } as const satisfies CaseLawSearchAnswer["hits"][number];
  return {
    hits: Array.from({ length: 2 }, () => hit),
    facets: {
      courtYear: null,
      court: COURT_TIER_LABELS.map((tierLabel) => ({
        tierLabel,
        courts: Array.from(
          { length: LIMITS.caseLawFacetLimit + 1 },
          () => bucket,
        ),
      })),
      year: Array.from(
        { length: LIMITS.caseLawYearFacetLimit + 1 },
        () => bucket,
      ),
      decisionType: [{ ...bucket, value: DECISION_TYPE_KIND_OTHER }],
      source: [{ ...bucket, countType: "exact" }],
      language: [bucket],
    },
    total: SEARCH_TOTAL_NOT_COUNTED,
    hitOrder: "all_words_first",
    relaxedHitCount: 0,
    termDecisionCounts: null,
    nextCursor: text,
    phases: {
      scan: SEARCH_PAGINATION_COMPLETE,
      partialMatches: SEARCH_PHASE_NOT_DUE,
    },
    pageReach: SEARCH_PAGE_REACH.REACHED,
    queryUsed: text,
    warnings: [{ code: "function_words_optional", message: text, hint: text }],
  };
};

test("a search hit preserves each language version's reference type", () => {
  const answer = responseWithText("12-345");
  const decision = answer.hits.at(0) ?? panic("fixture has a hit");
  const alternate =
    decision.languageAlternates.at(0) ?? panic("fixture has an alternate");
  const references = [
    {
      language: "fr",
      caseNumber: courtListenerClusterReference("383875"),
      caseNumberType: DECISION_IDENTIFIER_TYPES.SOURCE_RECORD,
    },
    {
      language: "de",
      caseNumber: "12-345",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    },
  ];
  const languageAlternates = references.map((reference) => ({
    ...alternate,
    ...reference,
  }));
  const response = v.parse(
    searchDecisionsSuccessResponseSchema,
    projectCaseLawSearchResponse({
      ...answer,
      hits: [{ ...decision, languageAlternates }],
    }),
  );
  expect(response.hits.at(0)?.languageAlternates).toMatchObject(references);
});

test("quoted case numbers stay literal in search and highlighted excerpts", () => {
  const title = "<<i diritti>> <</script>> <<img src=x onerror=1>>";
  const hit = projectCaseLawSearchResponse(responseWithText(title)).hits.at(0);
  expect(hit?.caseNumber).toBe(title);
  expect(hit?.headline).toBe(
    "<mark>&lt;&lt;i diritti&gt;&gt; &lt;&lt;/script&gt;&gt; &lt;&lt;img src=x onerror=1&gt;&gt;</mark>",
  );
});

test("case-law search envelopes bound Unicode and every nested collection", async () => {
  await assertProperty(
    "case-law search envelopes bound Unicode and every nested collection",
    fc.property(
      fc.array(
        fc.constantFrom(
          "😀",
          "ř",
          "e\u0301",
          "\u0000",
          '"',
          "\\",
          "\ud800",
          "&",
        ),
        { minLength: 1, maxLength: 4 },
      ),
      (parts) => {
        const text = parts.join("").repeat(20_000);
        const response = projectCaseLawSearchResponse(responseWithText(text));
        expect(v.is(searchDecisionsSuccessResponseSchema, response)).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(
          responseByteBound(searchDecisionsSuccessResponseSchema),
        );
        for (const hit of response.hits) {
          expect(hit.headline?.match(/<mark>/gu)?.length ?? 0).toBe(
            hit.headline?.match(/<\/mark>/gu)?.length ?? 0,
          );
        }
      },
    ),
    { numRuns: 12 },
  );
});

test("case-law search caps a complete page envelope before serialization", () => {
  const fixture = responseWithText("ř");
  const hit = fixture.hits.at(0);
  expect(hit).toBeDefined();
  if (hit === undefined) {
    return;
  }
  const response = projectCaseLawSearchResponse({
    ...fixture,
    hits: Array.from(
      { length: LIMITS.caseLawSearchPageSizeMax + 1 },
      () =>
        ({
          ...hit,
          headnote: {
            type: "present",
            text: "😀".repeat(1000),
            truncated: false,
          },
        }) as const satisfies CaseLawSearchAnswer["hits"][number],
    ),
  });
  expect(response.hits).toHaveLength(LIMITS.caseLawSearchPageSizeMax);
  expect(response.hits.at(0)?.headnote).toEqual({
    type: "present",
    text: "😀".repeat(LIMITS.caseLawHeadnoteMaxChars),
    truncated: true,
  });
  expect(v.is(searchDecisionsSuccessResponseSchema, response)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(
    responseByteBound(searchDecisionsSuccessResponseSchema),
  );
});

test.each([false, true])(
  "case-law search preserves populated court/year facets with truncated=%s",
  (truncated) => {
    const courtYear = {
      buckets: [
        {
          court: "Nejvyšší soud",
          courtName: "Nejvyšší soud",
          courtAbbreviation: "NS",
          tier: "supreme",
          year: 2024,
          count: 17,
          citationSum: null,
          treatment: null,
        },
        {
          court: "Krajský soud v Brně",
          courtName: "Krajský soud v Brně",
          courtAbbreviation: null,
          tier: "regional",
          year: 2025,
          count: 3,
          citationSum: null,
          treatment: null,
        },
      ],
      truncated,
    } as const satisfies NonNullable<
      NonNullable<SearchResponse["facets"]>["courtYear"]
    >;
    const response = projectCaseLawSearchResponse({
      ...responseWithText("ř"),
      facets: {
        court: [],
        year: [],
        decisionType: [],
        source: [],
        language: [],
        courtYear,
      },
    });
    expect(response.facets?.courtYear).toEqual(courtYear);
    expect(v.is(searchDecisionsSuccessResponseSchema, response)).toBe(true);
  },
);

test("expanded search preserves the full headnote reading and separate classifications", () => {
  const fixture = responseWithText("ř");
  const hit = fixture.hits.at(0);
  if (hit === undefined) {
    throw new Error("Missing search hit");
  }
  const text = "The court requires proof of causation. ".repeat(80).trim();
  expect(text.length).toBeGreaterThan(LIMITS.caseLawHeadnoteMaxChars * 4);
  expect(text.length).toBeLessThan(LIMITS.mcpCaseLawHeadnoteMaxChars);
  const response = projectCaseLawSearchResponse(
    {
      ...fixture,
      hits: [
        {
          ...hit,
          headnote: { type: "present", text, truncated: false },
          keywords: {
            type: "keywords",
            items: ["Compensation", "Causation"],
            omitted: 0,
          },
        },
      ],
    },
    LIMITS.mcpCaseLawHeadnoteMaxChars,
  );
  expect(response.hits.at(0)?.headnote).toEqual({
    type: "present",
    text,
    truncated: false,
  });
  expect(response.hits.at(0)?.keywords).toEqual({
    type: "keywords",
    items: ["Compensation", "Causation"],
    omitted: 0,
  });
});

test("search responses project declared fields without arbitrary row metadata", () => {
  const answer = responseWithText("Synthetic search hit");
  const response = projectCaseLawSearchResponse({
    ...answer,
    hits: answer.hits.map((hit) => ({
      ...hit,
      metadata: {
        [DECISION_DATE_OBSERVATION_METADATA_KEY]: {
          candidateDate: "2020-06-12",
        },
        publisher: "Source",
      },
    })),
  });
  expect(JSON.stringify(response)).not.toContain(
    DECISION_DATE_OBSERVATION_METADATA_KEY,
  );
  expect(response.hits.every((hit) => !Object.hasOwn(hit, "metadata"))).toBe(
    true,
  );
});

test("a search hit lists the shown identifiers and counts the rest", () => {
  const fixture = responseWithText("text");
  const [hit] = fixture.hits;
  if (hit === undefined) {
    throw new Error("fixture has a hit");
  }
  const docket = Array.from({ length: 40 }, (_, index) => ({
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: `12-${String(100 + index)}`,
  }));
  const reporter = {
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: "999 F.4th 999",
  };
  const ecli = {
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value: "ECLI:US:WO:2026:999",
  };

  const [many, one] = projectCaseLawSearchResponse({
    ...fixture,
    hits: [
      {
        ...hit,
        caseNumber: reporter.value,
        caseNumberType: reporter.type,
        identifiers: [
          docket.at(0) ?? panic("fixture has case numbers"),
          ...docket.slice(1),
          ecli,
          reporter,
        ],
      },
      hit,
    ],
  }).hits;

  expect(many?.identifiers).toEqual([
    reporter,
    ecli,
    ...docket.slice(0, DECISION_IDENTIFIER_SHOWN_MAX_COUNT - 2),
  ]);
  expect(many?.identifiersOmitted).toBe(
    docket.length + 2 - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  );
  expect(many?.identifiersOmittedByType).toEqual({
    [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]:
      docket.length + 2 - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  });
  expect(one?.identifiers).toEqual(hit.identifiers);
  expect(one?.identifiersOmitted).toBe(0);
});

test("the hard identifier cap counts omitted citations and dockets separately", () => {
  const fixture = responseWithText("text");
  const hit = fixture.hits.at(0) ?? panic("fixture has a hit");
  const primary = {
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: "12-000(L)",
  };
  const otherDocket = { ...primary, value: "12-000(CON)" };
  const citations = Array.from({ length: 33 }, (_, index) => ({
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: `999 F.4th ${String(100 + index)}`,
  }));

  const response = projectCaseLawSearchResponse({
    ...fixture,
    hits: [
      {
        ...hit,
        caseNumber: primary.value,
        caseNumberType: primary.type,
        identifiers: [otherDocket, primary, ...citations],
      },
    ],
  });
  expect(response.hits.at(0)).toMatchObject({
    identifiers: [
      primary,
      ...citations.slice(0, DECISION_IDENTIFIER_SHOWN_MAX_COUNT - 1),
    ],
    identifiersOmitted: 3,
    identifiersOmittedByType: {
      [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]: 1,
      [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION]: 2,
    },
  });
});

describe("what a projection answers", () => {
  const WORD_FIELDS = ["match", "matchedTerms", "missingTerms"] as const;
  const EXCERPT_FIELDS = ["headline", "anchorId"] as const;
  /** Read from the page's phases, never from the words: every projection keeps them. */
  const INCOMPLETENESS_FIELDS = ["paginationOutcome", "pageReach"] as const;
  const response = projectCaseLawSearchResponse(responseWithText("smlouva"));

  test("reading answers every field", () => {
    expect(
      projectCaseLawSearchResult(LEGAL_SEARCH_PROJECTION.reading, response),
    ).toEqual(response);
  });

  test.each([
    {
      projection: LEGAL_SEARCH_PROJECTION.preview,
      unreadHitFields: WORD_FIELDS,
    },
    {
      projection: LEGAL_SEARCH_PROJECTION.citation,
      unreadHitFields: [...WORD_FIELDS, ...EXCERPT_FIELDS],
    },
  ])(
    "$projection leaves out what it did not read, and keeps what says the answer is incomplete",
    ({ projection, unreadHitFields }) => {
      const projected = asTestRaw<Record<string, unknown>>(
        projectCaseLawSearchResult(projection, response),
      );
      // The partial count and the warnings that tell it go together.
      expect(Object.keys(projected).toSorted()).toEqual(
        Object.keys(response)
          .filter((key) => key !== "relaxedHitCount" && key !== "warnings")
          .toSorted(),
      );
      for (const field of INCOMPLETENESS_FIELDS) {
        expect(projected[field]).toEqual(response[field]);
      }
      const hits = asTestRaw<Record<string, unknown>[]>(projected["hits"]);
      expect(hits).toHaveLength(response.hits.length);
      for (const [index, hit] of hits.entries()) {
        const full = response.hits[index] ?? panic("A hit went missing");
        expect(Object.keys(hit).toSorted()).toEqual(
          Object.keys(full)
            .filter((key) => !unreadHitFields.some((field) => field === key))
            .toSorted(),
        );
      }
    },
  );

  test("an unread field is absent from the type, so reading one does not compile", () => {
    type Hit = SearchResponse["hits"][number];
    expectTypeOf<keyof CaseLawSearchHit>().toEqualTypeOf<keyof Hit>();
    expectTypeOf<keyof CaseLawSearchHit<"preview">>().toEqualTypeOf<
      Exclude<keyof Hit, (typeof WORD_FIELDS)[number]>
    >();
    expectTypeOf<keyof CaseLawSearchHit<"citation">>().toEqualTypeOf<
      Exclude<
        keyof Hit,
        (typeof WORD_FIELDS)[number] | (typeof EXCERPT_FIELDS)[number]
      >
    >();
    expectTypeOf<keyof CaseLawSearchResult<"citation">>().toEqualTypeOf<
      Exclude<keyof SearchResponse, "relaxedHitCount" | "warnings">
    >();
    // Not knowing the projection answers only what every projection reads.
    expectTypeOf<keyof CaseLawSearchHit<LegalSearchProjection>>().toEqualTypeOf<
      keyof CaseLawSearchHit<"citation">
    >();
  });
});
