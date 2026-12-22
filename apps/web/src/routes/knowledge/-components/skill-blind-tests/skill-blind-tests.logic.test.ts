import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import {
  SKILL_BLIND_TEST_VERDICTS,
  skillBlindTestPointsSchema,
} from "@stll/api-contract/skill-blind-test";
import type { SkillBlindTestResult } from "@stll/api-contract/skill-blind-test";
import { assertProperty } from "@stll/property-testing";

import {
  pointsToConfirm,
  resultsByUrgency,
  scoreOf,
  splitByDocuments,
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
  test("all stay, the missed ones first and each group in its own order", () => {
    assertProperty(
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

  test("a point no document holds is set apart and leaves the score alone", () => {
    assertProperty(
      "web.skill-blind-tests.points-outside-documents",
      fc.property(results, results, (given, outside) => {
        const absent = outside.map((result): SkillBlindTestResult => ({
          ...result,
          withSkill: { verdict: "missed", quote: null },
          cause: { type: "fact_not_in_documents", path: null, quote: null },
        }));
        const { counted, notInDocuments } = splitByDocuments([
          ...absent,
          ...given,
        ]);
        expect(counted).toEqual(given);
        expect(notInDocuments).toEqual(absent);
        expect(scoreOf(counted)).toEqual(scoreOf(given));
      }),
    );
  });

  test("a test without the plain run has no score for it", () => {
    const [point] = [
      {
        point: { id: "p1", kind: "deadline", text: "Point", quote: null },
        withSkill: { verdict: "found", quote: "Point" },
        withoutSkill: null,
        cause: null,
      } as const,
    ];
    expect(scoreOf([point])).toEqual({
      total: 1,
      withSkill: 1,
      withoutSkill: null,
    });
  });
});

describe("the points an author confirms", () => {
  test("keep their own ids whatever was removed before one was added", () => {
    const three = withAddedPoint(withAddedPoint(withAddedPoint([])));
    const added = withAddedPoint(three.filter(({ id }) => id !== "p1")).map(
      (point) => ({ ...point, text: ` ${point.id} ` }),
    );
    const confirmed = pointsToConfirm(added);
    expect(confirmed.map(({ text }) => text)).toEqual(["p2", "p3", "p4"]);
    expect(v.is(skillBlindTestPointsSchema, confirmed)).toBe(true);
  });

  test("leave out a point without text", () => {
    expect(pointsToConfirm(withAddedPoint([]))).toEqual([]);
  });
});
