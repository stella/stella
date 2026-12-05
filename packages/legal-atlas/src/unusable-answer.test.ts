import { describe, expect, test } from "bun:test";

import * as ingestionCycle from "./ingestion-cycle";
import {
  isUnusableAnswer,
  UnusableAnswer,
  unusableAnswerVerdict,
} from "./unusable-answer";

describe("the unusable-answer verdict", () => {
  test("is made by its owner's mint, frozen", () => {
    const verdict = unusableAnswerVerdict();
    expect(verdict).toBeInstanceOf(UnusableAnswer);
    expect(verdict.verdict).toBe("unusable");
    expect(Object.isFrozen(verdict)).toBe(true);
  });

  test("is not made without the mint, nor by a literal", () => {
    // A token that only looks like the mint, past the constructor's type.
    expect(() => {
      Reflect.construct(UnusableAnswer, [Symbol("UnusableAnswer")]);
    }).toThrow(
      "An unusable-answer verdict is made only from the page reader's",
    );
    // @ts-expect-error An object literal is not a verdict.
    const literal: UnusableAnswer = { verdict: "unusable" };
    expect(literal).not.toBeInstanceOf(UnusableAnswer);
  });

  test("only a minted verdict passes the membership check", () => {
    expect(isUnusableAnswer(unusableAnswerVerdict())).toBe(true);
    // A cast, a value on the class's prototype and a copy of a verdict's own
    // properties look like one and are not.
    const cast: unknown = { verdict: "unusable" };
    const onPrototype: unknown = Object.create(UnusableAnswer.prototype);
    const copied: unknown = Object.assign(
      Object.create(UnusableAnswer.prototype),
      unusableAnswerVerdict(),
    );
    for (const imitation of [cast, onPrototype, copied, undefined, null]) {
      expect(isUnusableAnswer(imitation)).toBe(false);
    }
    expect(onPrototype).toBeInstanceOf(UnusableAnswer);
  });

  test("the cycle's entry exports the verdict's check and type, never its mint", () => {
    expect(Object.keys(ingestionCycle)).not.toContain("UnusableAnswer");
    expect(Object.keys(ingestionCycle)).not.toContain("unusableAnswerVerdict");
    expect(ingestionCycle.isUnusableAnswer).toBe(isUnusableAnswer);
  });
});
