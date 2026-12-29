import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  type DecisionSearchMatch,
  orderCaseLawHits,
} from "@stll/api-contract/search";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { assertProperty } from "@stll/property-testing";

import { DECISION_WORK_MANIFESTATIONS_MAX } from "@/api/lib/case-law/decision-work";

import { hitInReadingLanguage } from "./case-law-reading-languages";
import { mergeCaseLawSearchHits } from "./stella-tools-case-law-helpers";

type Hit = Parameters<typeof mergeCaseLawSearchHits>[0][number][number];

type Version = { id: string; language: string };

/**
 * The versions of one work under a language-group key, as `decision-work.ts`
 * defines it: the rows whose language no other row of the key holds, when
 * there are two or more and the key is within the work ceiling. Two
 * decisions in one language under one key are two judgments, each a work of
 * its own.
 */
const workOf = (group: readonly Version[]): readonly Version[] => {
  if (group.length > DECISION_WORK_MANIFESTATIONS_MAX) {
    return [];
  }
  const versions = [...Map.groupBy(group, ({ language }) => language)].flatMap(
    ([, same]) => (same.length === 1 ? same : []),
  );
  return versions.length < 2 ? [] : versions;
};

/**
 * A hit's alternates: its work's versions when the hit is one of them. A
 * reader that hands the key's list to every decision of the key (`perKey`)
 * gives it to a decision the list does not name as well.
 */
const alternatesOf = ({
  version,
  group,
  perKey,
}: {
  version: Version;
  group: readonly Version[];
  perKey: boolean;
}): Hit["languageAlternates"] => {
  const work = workOf(group);
  return perKey || work.some(({ id }) => id === version.id)
    ? work.map(({ id, language }) => ({
        caseNumber: `case ${id}`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: "CZE",
        court: "Nejvyšší soud",
        decisionDate: "2024-02-01",
        id,
        language,
        slug: `slug-${id}`,
      }))
    : [];
};

type HitOfOptions = {
  version: Version;
  group: readonly Version[];
  match: DecisionSearchMatch;
  perKey?: boolean;
};

const hitOf = ({
  version,
  group,
  match,
  perKey = false,
}: HitOfOptions): Hit => {
  const { id: decisionId, language } = version;
  return {
    caseNumber: `case ${decisionId}`,
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    citationAuthority: 1,
    citationCount: null,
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
    language,
    languageAlternates: alternatesOf({ version, group, perKey }),
    headnote: { type: "absent", reason: "not_published" },
    keywords: null,
    textAvailability: "available",
    matchingPassages: 1,
    match,
    matchedTerms: [],
    missingTerms: [],
    slug: `slug-${decisionId}`,
    sourceUrl: "https://example.test/decision",
  };
};

/**
 * Decisions under a few language-group keys. A key may hold several decisions
 * in one language beside other languages', as one docket key can: those are
 * distinct judgments, not versions of one. Its size is drawn small or around
 * the work ceiling, past which no row of it is a version.
 */
const corpus = fc
  .array(
    fc
      .tuple(
        fc.oneof(
          fc.nat({ max: 3 }),
          fc.integer({
            min: DECISION_WORK_MANIFESTATIONS_MAX - 2,
            max: DECISION_WORK_MANIFESTATIONS_MAX + 2,
          }),
        ),
        fc.subarray(["sk", "en", "de"]),
      )
      .map(([czech, others]) => [
        ...Array.from({ length: czech }, () => "cs"),
        ...others,
      ])
      .filter((languages) => languages.length > 0),
    { minLength: 1, maxLength: 4 },
  )
  .map((groups) =>
    groups.map((languages, group) =>
      languages.map((language, index) => ({
        id: `g${group}-${index}-${language}`,
        language,
      })),
    ),
  );

/**
 * The judgment a decision is, by the corpus: its key's work when it is one
 * of the work's versions, else the decision alone.
 */
const judgmentsOf = (groups: readonly (readonly Version[])[]) => {
  const judgmentByDecision = new Map<string, string>();
  for (const [index, group] of groups.entries()) {
    const work = new Set(workOf(group).map(({ id }) => id));
    for (const { id } of group) {
      judgmentByDecision.set(id, work.has(id) ? `group-${index}` : id);
    }
  }
  return (decisionId: string) =>
    judgmentByDecision.get(decisionId) ??
    panic(`No decision ${decisionId} in the corpus`);
};

/**
 * One page per phrasing, as each phrasing's search returns it: one decision
 * per language-group key at most, full matches first. Phrasings share
 * judgments, may show another version or another decision of one key, and
 * one may return as a partial match a decision another returns as a full one.
 */
const phrasingPagesOver = (
  groups: readonly (readonly Version[])[],
  perKey: boolean,
) =>
  fc.array(
    fc
      .uniqueArray(
        fc.record({
          group: fc.nat({ max: groups.length - 1 }),
          pick: fc.nat(),
          match: fc.constantFrom<DecisionSearchMatch>(
            "all_terms",
            "some_terms",
          ),
        }),
        { selector: ({ group }) => group, maxLength: groups.length },
      )
      .map((picks) =>
        orderCaseLawHits(picks, "all_words_first").map(
          ({ group: index, pick, match }) => {
            const group = groups[index] ?? panic("A pick names a group");
            const version =
              group[pick % group.length] ?? panic("A group has a version");
            return hitOf({ version, group, match, perKey });
          },
        ),
      ),
    { minLength: 1, maxLength: 5 },
  );

describe("merging the pages of several phrasings", () => {
  test("shows each judgment once, in any version, as a full match if any phrasing found it one, full matches first, never folds two decisions of one language, and reads each as one of its own versions", async () => {
    await assertProperty(
      "shows each judgment once, in any version, as a full match if any phrasing found it one, full matches first, never folds two decisions of one language, and reads each as one of its own versions",
      fc.property(
        corpus.chain((groups) =>
          fc
            .boolean()
            .chain((perKey) =>
              fc.tuple(
                fc.constant(groups),
                phrasingPagesOver(groups, perKey),
                fc.option(fc.subarray(["en", "cs", "sk"]), { nil: null }),
              ),
            ),
        ),
        ([groups, pages, readingLanguages]) => {
          const merged = mergeCaseLawSearchHits(pages, "all_words_first");
          const shown = new Set(
            pages.flatMap((page) => page.map(({ decisionId }) => decisionId)),
          );
          const judgmentOf = judgmentsOf(groups);
          const judgments = merged.map(({ hit }) => judgmentOf(hit.decisionId));

          expect(new Set(judgments).size).toBe(judgments.length);
          expect(new Set(judgments)).toEqual(
            new Set([...shown].map(judgmentOf)),
          );
          // Two decisions in one language are never one entry, whatever
          // versions their key names.
          const languageOf = new Map(
            pages.flat().map((hit) => [hit.decisionId, hit.language]),
          );
          for (const entry of merged) {
            const folded = [...shown].filter(
              (id) => judgmentOf(id) === judgmentOf(entry.hit.decisionId),
            );
            const languages = folded.map((id) => languageOf.get(id));
            expect(new Set(languages).size).toBe(folded.length);
          }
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
                page.some(
                  (hit) => ofJudgment(hit) && hit.match === "all_terms",
                ),
              )
                ? "all_terms"
                : "some_terms",
            );
            expect(entry.hit.match).toBe(entry.match);
          }
          // Read in the caller's languages, each entry stands as a version
          // of its own judgment, so no two entries become one result.
          const shownAs = merged.map(
            ({ hit }) => hitInReadingLanguage(hit, readingLanguages).decisionId,
          );
          expect(new Set(shownAs).size).toBe(shownAs.length);
          for (const [index, { hit }] of merged.entries()) {
            expect(judgmentOf(shownAs[index] ?? "")).toBe(
              judgmentOf(hit.decisionId),
            );
          }
        },
      ),
    );
  });

  test("a judgment one phrasing found partial and another full, in another version, leads as the full match", () => {
    const b = [
      { id: "b-cs", language: "cs" },
      { id: "b-sk", language: "sk" },
    ];
    const lone = (id: string) => ({ id, language: "cs" });
    const merged = mergeCaseLawSearchHits(
      [
        [
          hitOf({ version: lone("c"), group: [lone("c")], match: "all_terms" }),
          hitOf({
            version: b[0] ?? panic("b-cs"),
            group: b,
            match: "some_terms",
          }),
        ],
        [
          hitOf({
            version: b[1] ?? panic("b-sk"),
            group: b,
            match: "all_terms",
          }),
          hitOf({
            version: lone("d"),
            group: [lone("d")],
            match: "some_terms",
          }),
        ],
      ],
      "all_words_first",
    );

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
