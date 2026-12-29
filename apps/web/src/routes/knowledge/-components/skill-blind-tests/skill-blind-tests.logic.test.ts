import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  SKILL_BLIND_TEST_VERDICTS,
  skillBlindTestPointsSchema,
} from "@stll/api-contract/skill-blind-test";
import type { SkillBlindTestResult } from "@stll/api-contract/skill-blind-test";
import { assertProperty } from "@stll/property-testing";

import {
  ANSWER_VIEWS,
  pointsToConfirm,
  resultsByUrgency,
  splitByDocuments,
  viewsAgainst,
  withAddedPoint,
} from "./skill-blind-tests.logic";

const verdict = fc.constantFrom(...SKILL_BLIND_TEST_VERDICTS);
const results = fc
  .array(fc.tuple(verdict, verdict), { maxLength: 20 })
  .map((pairs) =>
    pairs.map(([withSkill, withoutSkill], index): SkillBlindTestResult => ({
      point: {
        id: `p${String(index + 1)}`,
        kind: "conclusion",
        text: "Point",
        quote: null,
      },
      withSkill: { verdict: withSkill, quote: null },
      withoutSkill: { verdict: withoutSkill, quote: null },
      cause: null,
    })),
  );

describe("the results of a blind test", () => {
  test("a point can be corrected against its verdict, whatever that is", () => {
    for (const given of SKILL_BLIND_TEST_VERDICTS) {
      for (const options of Object.values(ANSWER_VIEWS)) {
        const views: readonly string[] = viewsAgainst(given, options);
        expect(views.includes("found")).toBe(given !== "found");
        expect(views.includes("missed")).toBe(given !== "missed");
      }
    }
  });

  test("web.skill-blind-tests.results-by-urgency", async () => {
    await assertProperty(
      "web.skill-blind-tests.results-by-urgency",
      fc.property(results, (given) => {
        const ordered = resultsByUrgency(given);
        const rank = ({ withSkill }: SkillBlindTestResult) =>
          SKILL_BLIND_TEST_VERDICTS.indexOf(withSkill.verdict);
        expect(ordered).toEqual(
          given.toSorted((left, right) => rank(left) - rank(right)),
        );
      }),
    );
  });

  test("web.skill-blind-tests.points-outside-documents", async () => {
    await assertProperty(
      "web.skill-blind-tests.points-outside-documents",
      fc.property(
        results,
        fc.array(fc.boolean(), { maxLength: 20 }),
        (given, claims) => {
          const absent = claims.map(
            (_claimed, index): SkillBlindTestResult => ({
              point: {
                id: `p${String(index + 101)}`,
                kind: "deadline",
                text: "Point",
                quote: null,
              },
              withSkill: { verdict: "missed", quote: null },
              withoutSkill: null,
              cause: { type: "fact_not_in_documents", path: null, quote: null },
            }),
          );
          const isClaimed = (_result: unknown, index: number) =>
            claims[index] === true;
          const claimed = absent.filter(isClaimed);
          const { inDocuments, notInDocuments } = splitByDocuments(
            [...absent, ...given],
            Object.fromEntries(
              claimed.map(({ point }) => [point.id, "found"] as const),
            ),
          );
          expect(inDocuments).toEqual([...claimed, ...given]);
          expect(notInDocuments).toEqual(
            absent.filter((result) => !claimed.includes(result)),
          );
        },
      ),
    );
  });
});

describe("the points an author confirms", () => {
  test("keep their own ids whatever was removed before one was added", () => {
    const three = withAddedPoint(withAddedPoint(withAddedPoint([])));
    const added = withAddedPoint(three.filter(({ id }) => id !== "p1")).map(
      (point) => ({
        ...point,
        text: ` ${point.id} `,
      }),
    );
    const confirmed = pointsToConfirm(added);
    expect(confirmed.map(({ text }) => text)).toEqual(["p2", "p3", "p4"]);
    expect(v.is(skillBlindTestPointsSchema, confirmed)).toBe(true);
  });

  test("leave out a point without text", () => {
    expect(pointsToConfirm(withAddedPoint([]))).toEqual([]);
  });
});
