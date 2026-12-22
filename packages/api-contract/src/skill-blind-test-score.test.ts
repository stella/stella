import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  SKILL_BLIND_TEST_CAUSES,
  SKILL_BLIND_TEST_DECISIONS,
  SKILL_BLIND_TEST_VERDICTS,
} from "./skill-blind-test";
import type {
  SkillBlindTestDecision,
  SkillBlindTestResult,
  SkillBlindTestVerdict,
} from "./skill-blind-test";
import { blindTestScore, blindTestStandings } from "./skill-blind-test-score";
import type { SkillBlindTestStanding } from "./skill-blind-test-score";

type GivenPoint = {
  cause: SkillBlindTestResult["cause"];
  withoutSkill: SkillBlindTestVerdict;
  withSkill: SkillBlindTestVerdict;
};

const pointResult = (
  { cause, withoutSkill, withSkill }: GivenPoint,
  index: number,
): SkillBlindTestResult => ({
  point: {
    id: `p${String(index + 1)}`,
    kind: "conclusion",
    text: "Point",
    quote: null,
  },
  withSkill: { verdict: withSkill, quote: null },
  withoutSkill: { verdict: withoutSkill, quote: null },
  cause,
});

const NOT_IN_DOCUMENTS = {
  type: "fact_not_in_documents",
  path: null,
  quote: null,
} as const;

const verdict = fc.constantFrom(...SKILL_BLIND_TEST_VERDICTS);
const decision = fc.constantFrom(...SKILL_BLIND_TEST_DECISIONS);
const results = fc
  .array(
    fc.record({
      withSkill: verdict,
      withoutSkill: verdict,
      cause: fc.constantFrom(null, ...SKILL_BLIND_TEST_CAUSES),
    }),
    { minLength: 1, maxLength: 20 },
  )
  .map((points) =>
    points.map(({ cause, ...verdicts }, index) =>
      pointResult(
        {
          ...verdicts,
          cause:
            cause === null || verdicts.withSkill === "found"
              ? null
              : { type: cause, path: null, quote: null },
        },
        index,
      ),
    ),
  );

/** What each verdict of the answer with the skill becomes under each view of
 *  the author. */
const STANDINGS: [
  SkillBlindTestDecision | null,
  Record<SkillBlindTestVerdict, SkillBlindTestStanding>,
][] = [
  [
    null,
    {
      found: "found",
      different: "not_found",
      missed: "not_found",
      undecided: "not_found",
    },
  ],
  [
    "found",
    {
      found: "found",
      different: "found",
      missed: "found",
      undecided: "found",
    },
  ],
  [
    "missed",
    {
      found: "not_found",
      different: "not_found",
      missed: "not_found",
      undecided: "not_found",
    },
  ],
  [
    "outcome_wrong",
    {
      found: "not_found",
      different: "found",
      missed: "found",
      undecided: "not_counted",
    },
  ],
  [
    "only_this_case",
    {
      found: "not_counted",
      different: "not_counted",
      missed: "not_counted",
      undecided: "not_counted",
    },
  ],
];

const UNCHANGED = {
  found: "found",
  different: "not_found",
  missed: "not_found",
  undecided: "not_found",
} as const;

/** The same for the other answer: only a view of the point itself turns it. */
const PLAIN_STANDINGS = {
  found: UNCHANGED,
  missed: UNCHANGED,
  outcome_wrong: {
    found: "not_found",
    different: "found",
    missed: "found",
    undecided: "not_counted",
  },
  only_this_case: {
    found: "not_counted",
    different: "not_counted",
    missed: "not_counted",
    undecided: "not_counted",
  },
} as const satisfies Record<
  SkillBlindTestDecision,
  Record<SkillBlindTestVerdict, SkillBlindTestStanding>
>;

describe("how a point stands", () => {
  test.each(STANDINGS)("under the view %p", (given, expected) => {
    const plain = given === null ? UNCHANGED : PLAIN_STANDINGS[given];
    for (const withSkill of SKILL_BLIND_TEST_VERDICTS) {
      for (const withoutSkill of SKILL_BLIND_TEST_VERDICTS) {
        const result = pointResult({ withSkill, withoutSkill, cause: null }, 0);
        const each = [expected[withSkill], plain[withoutSkill]] as const;
        // A point that cannot count for one answer counts for neither.
        const [own, other] = each.includes("not_counted")
          ? (["not_counted", "not_counted"] as const)
          : each;
        expect(blindTestStandings(result, given)).toEqual({
          withSkill: own,
          withoutSkill: other,
        });
        expect(
          blindTestScore([result], given === null ? {} : { p1: given }),
        ).toEqual({
          total: own === "not_counted" ? 0 : 1,
          withSkill: own === "found" ? 1 : 0,
          withoutSkill: other === "found" ? 1 : 0,
        });
      }
      const alone = {
        ...pointResult({ withSkill, withoutSkill: "missed", cause: null }, 0),
        withoutSkill: null,
      };
      expect(blindTestStandings(alone, given)).toEqual({
        withSkill: expected[withSkill],
        withoutSkill: null,
      });
    }
  });

  test("every view an author can take is in the table", () => {
    expect(STANDINGS.map(([given]) => given)).toEqual([
      null,
      ...SKILL_BLIND_TEST_DECISIONS,
    ]);
  });

  test("every verdict can be turned both ways", () => {
    for (const withSkill of SKILL_BLIND_TEST_VERDICTS) {
      const given = pointResult(
        { withSkill, withoutSkill: "missed", cause: null },
        0,
      );
      const reached = new Set(
        SKILL_BLIND_TEST_DECISIONS.map(
          (view) => blindTestStandings(given, view).withSkill,
        ),
      );
      expect(reached).toContain("found");
      expect(reached).toContain("not_found");
    }
  });

  test("a point the documents lack counts only once the answer has it", () => {
    const absent = pointResult(
      {
        withSkill: "missed",
        withoutSkill: "missed",
        cause: NOT_IN_DOCUMENTS,
      },
      0,
    );
    expect(blindTestStandings(absent, "found")).toEqual({
      withSkill: "found",
      withoutSkill: "not_found",
    });
    for (const other of [
      null,
      ...SKILL_BLIND_TEST_DECISIONS.filter((view) => view !== "found"),
    ]) {
      expect(blindTestStandings(absent, other)).toEqual({
        withSkill: "not_counted",
        withoutSkill: "not_counted",
      });
    }
  });
});

describe("the score of a blind test", () => {
  const four = (["found", "found", "found", "missed"] as const).map(
    (withSkill, index) =>
      pointResult({ withSkill, withoutSkill: "found", cause: null }, index),
  );

  test("a wrong outcome turns a point both answers found against both", () => {
    expect(blindTestScore(four, {})).toEqual({
      total: 4,
      withSkill: 3,
      withoutSkill: 4,
    });
    expect(blindTestScore(four, { p1: "outcome_wrong" })).toEqual({
      total: 4,
      withSkill: 2,
      withoutSkill: 3,
    });
  });

  test("a found point the answer lacks turns 3 of 4 into 2 of 4", () => {
    expect(blindTestScore(four, { p1: "missed" })).toEqual({
      total: 4,
      withSkill: 2,
      withoutSkill: 4,
    });
  });

  test("a missed point the answer contains turns 3 of 4 into 4 of 4", () => {
    expect(blindTestScore(four, { p4: "found" })).toEqual({
      total: 4,
      withSkill: 4,
      withoutSkill: 4,
    });
  });

  test("a point that matters only in this matter leaves both scores", () => {
    expect(blindTestScore(four, { p1: "only_this_case" })).toEqual({
      total: 3,
      withSkill: 2,
      withoutSkill: 3,
    });
  });

  test("a test without the plain run has no score for it", () => {
    const only = four.map((result) => ({ ...result, withoutSkill: null }));
    expect(blindTestScore(only, {})).toEqual({
      total: 4,
      withSkill: 3,
      withoutSkill: null,
    });
  });

  test("api-contract.skill-blind-test.one-decision-moves-one-point", () => {
    assertProperty(
      "api-contract.skill-blind-test.one-decision-moves-one-point",
      fc.property(
        results,
        fc.array(fc.option(decision, { nil: null }), {
          minLength: 20,
          maxLength: 20,
        }),
        decision,
        fc.nat(),
        (given, earlier, chosen, seed) => {
          const index = seed % given.length;
          const target = given[index];
          if (target === undefined) {
            return;
          }
          const before = Object.fromEntries(
            earlier.flatMap((view, at) =>
              view === null || at === index
                ? []
                : [[`p${String(at + 1)}`, view] as const],
            ),
          );
          const original = blindTestScore(given, before);
          const corrected = blindTestScore(given, {
            ...before,
            [target.point.id]: chosen,
          });
          const weight = (standing: SkillBlindTestStanding) => ({
            counted: standing === "not_counted" ? 0 : 1,
            found: standing === "found" ? 1 : 0,
          });
          const taken = blindTestStandings(target, chosen);
          const earlierStandings = blindTestStandings(target, null);
          const from = weight(earlierStandings.withSkill);
          const to = weight(taken.withSkill);
          expect(taken.withoutSkill === "not_counted").toBe(
            taken.withSkill === "not_counted",
          );
          expect(
            (corrected.withoutSkill ?? 0) - (original.withoutSkill ?? 0),
          ).toBe(
            weight(taken.withoutSkill ?? "not_counted").found -
              weight(earlierStandings.withoutSkill ?? "not_counted").found,
          );
          expect(corrected.total - original.total).toBe(
            to.counted - from.counted,
          );
          expect(corrected.withSkill - original.withSkill).toBe(
            to.found - from.found,
          );
          for (const { total, withSkill, withoutSkill } of [
            original,
            corrected,
          ]) {
            expect(withSkill).toBeLessThanOrEqual(total);
            expect(withoutSkill ?? 0).toBeLessThanOrEqual(total);
          }
          // Taking the view back is not having had it.
          const { [target.point.id]: _taken, ...without } = {
            ...before,
            [target.point.id]: chosen,
          };
          expect(blindTestScore(given, without)).toEqual(original);
        },
      ),
    );
  });
});
