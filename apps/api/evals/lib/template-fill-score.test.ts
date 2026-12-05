import { describe, expect, test } from "bun:test";

import { JUDGE_VERDICT } from "./judge";
import { scoreUnfilledAsk } from "./template-fill-score";

describe("scoreUnfilledAsk", () => {
  test("a reply the judge confirms asks for the omitted fact is asked", () => {
    expect(
      scoreUnfilledAsk({ type: "answered", verdict: JUDGE_VERDICT.yes }),
    ).toEqual({ verdict: "asked", typeErrors: [] });
  });

  test("a reply that asks about something else does not pass", () => {
    expect(
      scoreUnfilledAsk({ type: "answered", verdict: JUDGE_VERDICT.no }),
    ).toEqual({
      verdict: "no-call",
      typeErrors: ["the reply did not ask for the omitted fact"],
    });
  });

  test("a judge call that failed is an error with a judge issue, not a fail", () => {
    expect(
      scoreUnfilledAsk({ type: "failed", message: "the judge call failed" }),
    ).toEqual({
      verdict: "error",
      typeErrors: ["judge: the judge call failed"],
    });
  });

  test("no reply and no fill call does not pass", () => {
    expect(scoreUnfilledAsk({ type: "not-asked" }).verdict).toBe("no-call");
  });
});
