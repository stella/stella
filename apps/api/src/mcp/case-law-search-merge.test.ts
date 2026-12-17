import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  type DecisionSearchMatch,
  orderCaseLawHits,
} from "@stll/api-contract/search";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { assertProperty } from "@stll/property-testing";

import { mergeCaseLawSearchHits } from "./stella-tools-case-law-helpers";

type Hit = Parameters<typeof mergeCaseLawSearchHits>[0][number][number];

const hitOf = (decisionId: string, match: DecisionSearchMatch): Hit => ({
  caseNumber: `case ${decisionId}`,
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  citationAuthority: 1,
  citationCount: 0,
  country: "CZE",
  court: "Nejvyšší soud",
  courtAbbreviation: "NS",
  courtTier: "supreme",
  anchorId: null,
  createdAt: "2024-02-02T00:00:00.000Z",
  identifiersOmitted: 0,
  decisionDate: "2024-02-01",
  decisionId,
  decisionType: "judgment",
  decisionTypeKind: "judgment",
  ecli: null,
  headline: decisionId,
  textWithheldReason: null,
  identifiers: [
    {
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: `case ${decisionId}`,
    },
  ],
  language: "cs",
  languageAlternates: [],
  headnote: { type: "absent", reason: "not_published" },
  keywords: null,
  textAvailability: "available",
  matchingPassages: 1,
  match,
  matchedTerms: [],
  missingTerms: [],
  slug: `slug-${decisionId}`,
  sourceUrl: "https://example.test/decision",
});

const DECISIONS = ["a", "b", "c", "d", "e", "f", "g"] as const;

/**
 * One page per phrasing, as each phrasing's search returns it: distinct
 * decisions, full matches first. Phrasings share decisions, and one may
 * return as a partial match a decision another returns as a full one.
 */
const phrasingPages = fc.array(
  fc
    .uniqueArray(
      fc.record({
        decisionId: fc.constantFrom(...DECISIONS),
        match: fc.constantFrom<DecisionSearchMatch>("all_terms", "some_terms"),
      }),
      { selector: ({ decisionId }) => decisionId, maxLength: DECISIONS.length },
    )
    .map((hits) =>
      orderCaseLawHits(hits).map(({ decisionId, match }) =>
        hitOf(decisionId, match),
      ),
    ),
  { minLength: 1, maxLength: 5 },
);

describe("merging the pages of several phrasings", () => {
  test("shows each decision once, as a full match if any phrasing found it one, full matches first", () => {
    assertProperty(
      "merged case-law phrasings keep full matches first and each decision once",
      fc.property(phrasingPages, (pages) => {
        const merged = mergeCaseLawSearchHits(pages);
        const ids = merged.map(({ hit }) => hit.decisionId);

        expect(new Set(ids).size).toBe(ids.length);
        expect(new Set(ids)).toEqual(
          new Set(pages.flatMap((page) => page.map((hit) => hit.decisionId))),
        );
        const firstPartial = merged.findIndex(
          ({ match }) => match === "some_terms",
        );
        expect(
          merged
            .slice(firstPartial === -1 ? merged.length : firstPartial)
            .every(({ match }) => match === "some_terms"),
        ).toBe(true);
        for (const entry of merged) {
          const returnedBy = pages.flatMap((page, index) =>
            page.some((hit) => hit.decisionId === entry.hit.decisionId)
              ? [index]
              : [],
          );
          expect(entry.matchedQueries).toEqual(returnedBy);
          expect(entry.match).toBe(
            pages.some((page) =>
              page.some(
                (hit) =>
                  hit.decisionId === entry.hit.decisionId &&
                  hit.match === "all_terms",
              ),
            )
              ? "all_terms"
              : "some_terms",
          );
          expect(entry.hit.match).toBe(entry.match);
        }
      }),
    );
  });

  test("a decision one phrasing found partial and another full leads as the full match", () => {
    const merged = mergeCaseLawSearchHits([
      [hitOf("a", "all_terms"), hitOf("b", "some_terms")],
      [hitOf("b", "all_terms"), hitOf("c", "some_terms")],
    ]);

    expect(
      merged.map(({ hit, match, matchedQueries }) => [
        hit.decisionId,
        match,
        matchedQueries,
      ]),
    ).toEqual([
      // Its full-match rank ties the other's, and two phrasings found it.
      ["b", "all_terms", [0, 1]],
      ["a", "all_terms", [0]],
      ["c", "some_terms", [1]],
    ]);
  });
});
