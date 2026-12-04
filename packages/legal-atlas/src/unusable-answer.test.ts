import { describe, expect, test } from "bun:test";

import * as ingestionCycle from "./ingestion-cycle";
import { UnusableAnswer, unusableAnswerVerdict } from "./unusable-answer";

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

  test("the cycle's entry exports the verdict's type alone", () => {
    expect(Object.keys(ingestionCycle)).not.toContain("UnusableAnswer");
    expect(Object.keys(ingestionCycle)).not.toContain("unusableAnswerVerdict");
  });
});
