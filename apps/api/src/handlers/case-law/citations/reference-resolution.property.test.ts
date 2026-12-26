import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import {
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifierType,
} from "@stll/legal-ast/decision-identifier";
import { assertProperty, drawPropertySamples } from "@stll/property-testing";

import { resolveDecisionReference } from "@/api/handlers/case-law/citations/reference-resolution";
import type {
  ReferenceHolder,
  ReferenceResolution,
} from "@/api/handlers/case-law/citations/reference-resolution";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CITATION_COURT_COUNTRIES,
  type CitationCourtCountry,
} from "@/api/lib/case-law/citation-court-country";
import { CITATION_DECISION_TYPE_HINTS } from "@/api/lib/case-law/citation-decision-type-hint";
import {
  CITATION_COURT_COUNTRY_HOLDINGS,
  citationReaches,
  heldWithin,
} from "@/api/lib/case-law/citation-jurisdiction-policy";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";

/**
 * A court-country marker decides which corpus a citation reaches; its absence
 * changes nothing.
 *
 * The oracle is the reach as it was declared before a citation could name a
 * court's state, written out here so it cannot follow the policy: an
 * unmarked citation must resolve exactly as that reach resolved it, cross-
 * border count included, and a marked citation may link only into the named
 * state's holding, within that state's dates. Stored rows carry no marker,
 * so the first half is also why reading markers removes no stored link.
 * `reference-resolution.db.test.ts` holds the SQL resolver to the same
 * function.
 */
const REACH_BEFORE_COURT_COUNTRIES = {
  AUT: "european",
  BRA: "domestic",
  ESP: "european",
  COE: "domestic",
  CZE: "european",
  EU: "european",
  GBR: "european",
  HUN: "european",
  ITA: "european",
  POL: "european",
  SVK: "european",
  USA: "domestic",
} as const satisfies Record<CaseLawJurisdiction, "domestic" | "european">;

const reachedBefore = (
  {
    citing,
    identifierType,
  }: {
    citing: CaseLawJurisdiction;
    identifierType: DecisionIdentifierType | null;
  },
  holder: Pick<ReferenceHolder, "jurisdiction">,
): boolean =>
  citing === holder.jurisdiction ||
  (REACH_BEFORE_COURT_COUNTRIES[citing] === "european" &&
    (holder.jurisdiction === "EU" ||
      (identifierType === DECISION_IDENTIFIER_TYPES.ECLI &&
        holder.jurisdiction === "COE")));

const DATES = [
  null,
  "1976-06-16",
  "1992-12-31",
  "1993-01-01",
  "2009-06-24",
  "2019-03-03",
] as const;

const holderArbitrary = fc.record({
  jurisdiction: fc.constantFrom(...CASE_LAW_JURISDICTIONS),
  decisionDate: fc.constantFrom(...DATES),
  court: fc.constantFrom(
    "Nejvyšší soud",
    "Najvyšší súd SR",
    "Ústavní soud",
    "Ústavný súd SR",
  ),
  decisionTypeKey: fc.constantFrom(null, "rozsudek", "nález", "usnesení"),
  language: fc.constantFrom("cs", "sk", "de", "fr"),
  group: fc.constantFrom(null, "one-judgment", "another-judgment"),
  isPublished: fc.boolean(),
  answersPrintedSheet: fc.boolean(),
  sitsAtPrintedCourt: fc.boolean(),
  numbersAcrossKinds: fc.boolean(),
});

const caseArbitrary = fc.record({
  citing: fc.constantFrom(...CASE_LAW_JURISDICTIONS),
  citingDate: fc.constantFrom(null, "2010-01-01", "2021-01-01"),
  citingLanguage: fc.constantFrom("cs", "sk"),
  // A document number also reads the holders dated after the citing text.
  identifierType: fc.constantFrom(
    DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
    DECISION_IDENTIFIER_TYPES.ECLI,
  ),
  hints: fc.record({
    court: fc.constantFrom(null, "Najvyššieho súdu Českej republiky"),
    decisionType: fc.constantFrom(null, ...CITATION_DECISION_TYPE_HINTS),
    sheetNumber: fc.constantFrom(null, "33"),
    decisionDate: fc.constantFrom(...DATES),
  }),
  holders: fc.array(holderArbitrary, { maxLength: 6 }),
});

type GeneratedCase =
  typeof caseArbitrary extends fc.Arbitrary<infer T> ? T : never;

const CITING_ID = toSafeId<"caseLawDecision">(
  "00000000-0000-4000-8000-0000000000ff",
);

const holdersOf = ({ holders }: GeneratedCase): ReferenceHolder[] =>
  holders.map(({ group, ...holder }, index) => ({
    ...holder,
    decisionId: toSafeId<"caseLawDecision">(
      `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    ),
    languageGroupKey: group,
    sharesGroupWithOtherRulings:
      group !== null &&
      holders.some(
        (other, position) =>
          other.group === group &&
          holders.some(
            (twin, twinPosition) =>
              twinPosition !== position &&
              twin.group === group &&
              twin.language === other.language,
          ),
      ),
  }));

const resolve = (
  generated: GeneratedCase,
  courtCountry: CitationCourtCountry | null,
  holders: readonly ReferenceHolder[],
): ReferenceResolution | null =>
  resolveDecisionReference({
    citing: {
      decisionId: CITING_ID,
      jurisdiction: generated.citing,
      decisionDate: generated.citingDate,
      language: generated.citingLanguage,
    },
    reference: {
      citationKey: "29cdo/3317/2007",
      identifierType: generated.identifierType,
      hints: { ...generated.hints, courtCountry },
    },
    holders,
  });

/** Whether the time rule lets the citing decision cite `holder`. */
const citableBy = (
  generated: GeneratedCase,
  holder: ReferenceHolder,
): boolean =>
  holder.decisionDate === null ||
  generated.citingDate === null ||
  generated.citingDate >= holder.decisionDate;

/**
 * The outcome under the reach declared before markers: the doctrine over
 * the holders that reach admitted, and a holder it left out counted as
 * blocked.
 */
const resolvedBefore = (
  generated: GeneratedCase,
  holders: readonly ReferenceHolder[],
): ReferenceResolution | null => {
  const resolution = resolve(
    generated,
    null,
    holders.filter((holder) => reachedBefore(generated, holder)),
  );
  return resolution?.status === CITATION_RESOLUTION_STATUS.UNMATCHED
    ? {
        status: CITATION_RESOLUTION_STATUS.UNMATCHED,
        jurisdictionBlocked: holders.some(
          (holder) =>
            citableBy(generated, holder) && !reachedBefore(generated, holder),
        ),
      }
    : resolution;
};

const targetOf = (
  resolution: ReferenceResolution | null,
  holders: readonly ReferenceHolder[],
): ReferenceHolder | undefined =>
  resolution?.status === CITATION_RESOLUTION_STATUS.RESOLVED
    ? holders.find(({ decisionId }) => decisionId === resolution.decisionId)
    : undefined;

/** The judgment a link lands in, and how; the version it opens left out. */
const judgmentOf = (
  resolution: ReferenceResolution | null,
  holders: readonly ReferenceHolder[],
) => {
  const target = targetOf(resolution, holders);
  return {
    status: resolution?.status,
    rule:
      resolution?.status === CITATION_RESOLUTION_STATUS.RESOLVED
        ? resolution.rule
        : null,
    judgment: target?.languageGroupKey ?? target?.decisionId,
  };
};

/**
 * Holders through time: each flip gives one version its text or takes it
 * back, as a load, an erasure or a re-read does. Every step is checked
 * against the one before. Returns how many flips moved the link.
 */
const followFlips = (
  generated: GeneratedCase,
  flips: readonly number[],
): number => {
  let holders = holdersOf(generated);
  let before = resolve(generated, null, holders);
  let moved = 0;
  for (const flip of holders.length === 0 ? [] : flips) {
    const index = flip % holders.length;
    const flipped = holders.at(index);
    const linked = targetOf(before, holders);
    holders = holders.map((holder, position) =>
      position === index
        ? { ...holder, isPublished: !holder.isPublished }
        : holder,
    );
    const after = resolve(generated, null, holders);

    // Text moves a link between versions and changes no answer: never to
    // another judgment, never to ambiguous or unmatched.
    expect(judgmentOf(after, holders)).toEqual(judgmentOf(before, holders));
    // Only a version of the linked judgment can move its link, which is what
    // the resolution write reopens.
    if (
      flipped?.languageGroupKey === null ||
      flipped?.languageGroupKey !== linked?.languageGroupKey
    ) {
      expect(after).toEqual(before);
    }
    const target = targetOf(after, holders);
    if (
      target?.isPublished === false &&
      target.languageGroupKey !== null &&
      !target.sharesGroupWithOtherRulings
    ) {
      // A published version takes the link wherever the citation reaches one.
      expect(
        holders.filter(
          (holder) =>
            holder.languageGroupKey === target.languageGroupKey &&
            holder.isPublished &&
            holder.jurisdiction === target.jurisdiction &&
            citableBy(generated, holder),
        ),
      ).toEqual([]);
    }
    if (target?.decisionId !== linked?.decisionId) {
      // A ruling's text never moves a link to another ruling of its docket.
      expect(linked?.sharesGroupWithOtherRulings).toBe(false);
      moved += 1;
    }
    before = after;
  }
  return moved;
};

const flipsArbitrary = fc.array(fc.nat(), { minLength: 1, maxLength: 12 });

describe("language versions of one judgment", () => {
  test("a version gaining or losing its text moves links only within its judgment", async () => {
    await assertProperty(
      "a version gaining or losing its text moves links only within its judgment",
      fc.property(caseArbitrary, flipsArbitrary, (generated, flips) => {
        followFlips(generated, flips);
      }),
    );
  });

  test("the generated histories move links", async () => {
    // Not vacuous: some flip moves a link to another version.
    let moved = 0;
    for (const { value } of await drawPropertySamples(
      fc.record({ generated: caseArbitrary, flips: flipsArbitrary }),
      { numRuns: 4000, seed: 20_261_215 },
    )) {
      moved += followFlips(value.generated, value.flips);
    }
    expect(moved).toBeGreaterThan(0);
  });
});

describe("court-country markers", () => {
  test("unmarked reach covers every jurisdiction pair and identifier kind", () => {
    for (const citing of CASE_LAW_JURISDICTIONS) {
      for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
        for (const identifierType of [
          null,
          ...Object.values(DECISION_IDENTIFIER_TYPES),
        ]) {
          const holder = { jurisdiction, decisionDate: null };
          expect(
            citationReaches({
              citing,
              holder,
              identifierType,
              courtCountry: null,
            }),
            [citing, jurisdiction, identifierType].join(" / "),
          ).toBe(reachedBefore({ citing, identifierType }, holder));
        }
      }
    }
  });

  test("an unmarked citation resolves as before markers were read", async () => {
    await assertProperty(
      "an unmarked citation resolves as before markers were read",
      fc.property(caseArbitrary, (generated) => {
        const holders = holdersOf(generated);
        expect(resolve(generated, null, holders)).toEqual(
          resolvedBefore(generated, holders),
        );
      }),
    );
  });

  test("a marked citation links only into the named state's holding", async () => {
    await assertProperty(
      "a marked citation links only into the named state's holding",
      fc.property(
        caseArbitrary,
        fc.constantFrom(...CITATION_COURT_COUNTRIES),
        (generated, courtCountry) => {
          const holders = holdersOf(generated);
          const target = targetOf(
            resolve(generated, courtCountry, holders),
            holders,
          );
          if (target === undefined) {
            return;
          }
          const holding = CITATION_COURT_COUNTRY_HOLDINGS[courtCountry];
          expect(target.jurisdiction).toBe(holding.jurisdiction);
          expect(heldWithin(holding, target.decisionDate)).toBe(true);
        },
      ),
    );
  });

  test("the generated cases link marked citations into every holding", async () => {
    // Not vacuous: the second property's assertions run on links from both
    // citing states into each holding, across the border and at home.
    const links = new Set<string>();
    for (const { value: generated } of await drawPropertySamples(
      caseArbitrary,
      {
        numRuns: 4000,
        seed: 20_261_130,
      },
    )) {
      const holders = holdersOf(generated);
      for (const courtCountry of CITATION_COURT_COUNTRIES) {
        if (targetOf(resolve(generated, courtCountry, holders), holders)) {
          links.add(`${generated.citing}:${courtCountry}`);
        }
      }
    }
    expect(
      [...links].filter((link) => /^(?:CZE|SVK):/u.test(link)).toSorted(),
    ).toEqual([
      "CZE:CSK",
      "CZE:CZE",
      "CZE:SVK",
      "SVK:CSK",
      "SVK:CZE",
      "SVK:SVK",
    ]);
    // Jurisdictions that read no marker link nothing through one.
    expect([...links].filter((link) => !/^(?:CZE|SVK):/u.test(link))).toEqual(
      [],
    );
  });
});
