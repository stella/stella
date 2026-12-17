import { panic } from "better-result";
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

/**
 * The judgments the pages show: one in three language versions, one in two,
 * and two with a single version each.
 */
const JUDGMENTS = {
  a: ["a-cs", "a-en", "a-de"],
  b: ["b-cs", "b-sk"],
  c: ["c"],
  d: ["d"],
} as const satisfies Record<string, readonly string[]>;

const versionsOf = (decisionId: string) =>
  Object.entries(JUDGMENTS).find(([, versions]) =>
    versions.some((id) => id === decisionId),
  ) ?? panic(`No judgment has the version ${decisionId}`);

const judgmentOf = (decisionId: string): string => versionsOf(decisionId)[0];

/** A version's alternates, as the page reads them: none for a lone version. */
const alternatesOf = (decisionId: string): Hit["languageAlternates"] => {
  const [, versions] = versionsOf(decisionId);
  return versions.length < 2
    ? []
    : versions.map((id) => ({
        caseNumber: `case ${id}`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: "CZE",
        court: "Nejvyšší soud",
        decisionDate: "2024-02-01",
        id,
        language: id.split("-").at(1) ?? "cs",
        slug: `slug-${id}`,
      }));
};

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
  languageAlternates: alternatesOf(decisionId),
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

const VERSIONS = Object.values(JUDGMENTS).flat();

/**
 * One page per phrasing, as each phrasing's search returns it: one version of
 * a judgment at most, full matches first. Phrasings share judgments, may show
 * another version of one, and one may return as a partial match a judgment
 * another returns as a full one.
 */
const phrasingPages = fc.array(
  fc
    .uniqueArray(
      fc.record({
        decisionId: fc.constantFrom(...VERSIONS),
        match: fc.constantFrom<DecisionSearchMatch>("all_terms", "some_terms"),
      }),
      {
        selector: ({ decisionId }) => judgmentOf(decisionId),
        maxLength: VERSIONS.length,
      },
    )
    .map((hits) =>
      orderCaseLawHits(hits).map(({ decisionId, match }) =>
        hitOf(decisionId, match),
      ),
    ),
  { minLength: 1, maxLength: 5 },
);

describe("merging the pages of several phrasings", () => {
  test("shows each judgment once, in any version, as a full match if any phrasing found it one, full matches first", () => {
    assertProperty(
      "merged case-law phrasings keep full matches first and each judgment once",
      fc.property(phrasingPages, (pages) => {
        const merged = mergeCaseLawSearchHits(pages);
        const judgments = merged.map(({ hit }) => judgmentOf(hit.decisionId));

        expect(new Set(judgments).size).toBe(judgments.length);
        expect(new Set(judgments)).toEqual(
          new Set(
            pages.flatMap((page) =>
              page.map((hit) => judgmentOf(hit.decisionId)),
            ),
          ),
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
          const judgment = judgmentOf(entry.hit.decisionId);
          const ofJudgment = (hit: Hit) =>
            judgmentOf(hit.decisionId) === judgment;
          const returnedBy = pages.flatMap((page, index) =>
            page.some(ofJudgment) ? [index] : [],
          );
          expect(entry.matchedQueries).toEqual(returnedBy);
          expect(entry.match).toBe(
            pages.some((page) =>
              page.some((hit) => ofJudgment(hit) && hit.match === "all_terms"),
            )
              ? "all_terms"
              : "some_terms",
          );
          expect(entry.hit.match).toBe(entry.match);
        }
      }),
    );
  });

  test("a judgment one phrasing found partial and another full, in another version, leads as the full match", () => {
    const merged = mergeCaseLawSearchHits([
      [hitOf("c", "all_terms"), hitOf("b-cs", "some_terms")],
      [hitOf("b-sk", "all_terms"), hitOf("d", "some_terms")],
    ]);

    expect(
      merged.map(({ hit, match, matchedQueries }) => [
        hit.decisionId,
        match,
        matchedQueries,
      ]),
    ).toEqual([
      // Its full-match rank ties the other's, and two phrasings found it:
      // shown once, by the version holding every word.
      ["b-sk", "all_terms", [0, 1]],
      ["c", "all_terms", [0]],
      ["d", "some_terms", [1]],
    ]);
  });
});
