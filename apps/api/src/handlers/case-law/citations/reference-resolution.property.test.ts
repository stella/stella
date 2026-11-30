import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { assertProperty, drawPropertySamples } from "@stll/property-testing";

import {
  CITATION_COURT_STATES,
  type CitationCourtState,
} from "@/api/handlers/case-law/citation-court-state";
import { CITATION_DECISION_TYPE_HINTS } from "@/api/handlers/case-law/citation-decision-type-hint";
import {
  CITATION_COURT_STATE_HOLDINGS,
  CITATION_RESOLUTION_JURISDICTION_POLICY,
  heldWithin,
} from "@/api/handlers/case-law/citation-jurisdiction-policy";
import { CITATION_RESOLUTION_STATUS } from "@/api/handlers/case-law/citation-resolution-status";
import { resolveDecisionReference } from "@/api/handlers/case-law/citations/reference-resolution";
import type {
  ReferenceHolder,
  ReferenceResolution,
} from "@/api/handlers/case-law/citations/reference-resolution";
import { toSafeId } from "@/api/lib/branded-types";

/**
 * Opening the Czech–Slovak border to marked citations must only add links.
 *
 * The oracle is the reach as it was declared before a citation could name a
 * court's state, written out here so it cannot follow the policy: a citation
 * whose marker opens nothing must resolve exactly as that reach resolved it,
 * and a link outside that reach must go into the corpus of the state the text
 * named, within that state's dates. `reference-resolution.db.test.ts` holds
 * the SQL resolver to the same function.
 */
const REACH_BEFORE_COURT_STATES = {
  AUT: ["AUT", "EU"],
  BRA: ["BRA"],
  CZE: ["CZE", "EU"],
  EU: ["EU"],
  GBR: ["GBR", "EU"],
  HUN: ["HUN", "EU"],
  POL: ["POL", "EU"],
  SVK: ["SVK", "EU"],
  USA: ["USA"],
} as const satisfies Record<
  CaseLawJurisdiction,
  readonly CaseLawJurisdiction[]
>;

const reachedBefore = (
  citing: CaseLawJurisdiction,
  holder: ReferenceHolder,
): boolean =>
  REACH_BEFORE_COURT_STATES[citing].some(
    (jurisdiction) => jurisdiction === holder.jurisdiction,
  );

/** Whether the citing jurisdiction's policy lets this marker open anything. */
const opensReach = (
  citing: CaseLawJurisdiction,
  courtState: CitationCourtState | null,
): boolean =>
  CITATION_RESOLUTION_JURISDICTION_POLICY[citing].alsoResolvesToWhenNamed.some(
    (named) => named === courtState,
  );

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
  language: fc.constantFrom("cs", "sk"),
  group: fc.constantFrom(null, "one-judgment"),
  answersPrintedSheet: fc.boolean(),
  sitsAtPrintedCourt: fc.boolean(),
});

const caseArbitrary = fc.record({
  citing: fc.constantFrom(...CASE_LAW_JURISDICTIONS),
  citingDate: fc.constantFrom(null, "2010-01-01", "2021-01-01"),
  citingLanguage: fc.constantFrom("cs", "sk"),
  courtState: fc.constantFrom(null, ...CITATION_COURT_STATES),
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
  }));

const resolve = (
  generated: GeneratedCase,
  courtState: CitationCourtState | null,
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
      hints: { ...generated.hints, courtState },
    },
    holders,
  });

/** Outcome, target and rule; the cross-border count is a diagnostic. */
const linkOf = (resolution: ReferenceResolution | null) =>
  resolution?.status === CITATION_RESOLUTION_STATUS.RESOLVED
    ? resolution
    : (resolution?.status ?? null);

describe("a court-state marker only adds links", () => {
  test("a citation whose marker opens nothing resolves as before", () => {
    assertProperty(
      "a citation whose marker opens nothing resolves as before",
      fc.property(caseArbitrary, (generated) => {
        const courtState = opensReach(generated.citing, generated.courtState)
          ? null
          : generated.courtState;
        const holders = holdersOf(generated);
        const before = resolve(
          generated,
          null,
          holders.filter((holder) => reachedBefore(generated.citing, holder)),
        );
        expect(linkOf(resolve(generated, courtState, holders))).toEqual(
          linkOf(before),
        );
      }),
    );
  });

  test("a link outside the earlier reach goes where the text named", () => {
    assertProperty(
      "a link outside the earlier reach goes where the text named",
      fc.property(caseArbitrary, (generated) => {
        const holders = holdersOf(generated);
        const resolution = resolve(generated, generated.courtState, holders);
        if (resolution?.status !== CITATION_RESOLUTION_STATUS.RESOLVED) {
          return;
        }
        const target = holders.find(
          ({ decisionId }) => decisionId === resolution.decisionId,
        );
        if (target === undefined || reachedBefore(generated.citing, target)) {
          return;
        }
        expect(generated.courtState).not.toBeNull();
        expect(opensReach(generated.citing, generated.courtState)).toBe(true);
        const holding =
          generated.courtState === null
            ? null
            : CITATION_COURT_STATE_HOLDINGS[generated.courtState];
        expect(target.jurisdiction).toBe(holding?.jurisdiction ?? null);
        expect(
          holding !== null && heldWithin(holding, target.decisionDate),
        ).toBe(true);
      }),
    );
  });

  test("the generated cases reach the border both ways", () => {
    // Not vacuous: the second property's assertions run, on links into both
    // corpora and into the Czechoslovak holding.
    const crossings = new Set<string>();
    for (const { value: generated } of drawPropertySamples(caseArbitrary, {
      numRuns: 4000,
      seed: 20_261_130,
    })) {
      const holders = holdersOf(generated);
      const resolution = resolve(generated, generated.courtState, holders);
      const target =
        resolution?.status === CITATION_RESOLUTION_STATUS.RESOLVED
          ? holders.find(
              ({ decisionId }) => decisionId === resolution.decisionId,
            )
          : undefined;
      if (target !== undefined && !reachedBefore(generated.citing, target)) {
        crossings.add(`${generated.citing}:${String(generated.courtState)}`);
      }
    }
    expect([...crossings].toSorted()).toEqual([
      "CZE:SVK",
      "SVK:CSK",
      "SVK:CZE",
    ]);
  });
});
