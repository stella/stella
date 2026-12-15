import { expect, test } from "bun:test";

import { derivedTextAnswer } from "./derived-text-answer";

test.each([
  [true, { type: "pending" }, { type: "pending" }],
  [false, { type: "pending" }, { type: "pending" }],
  [true, { type: "retry" }, { type: "retry" }],
  [false, { type: "retry" }, { type: "retry" }],
  [true, { type: "unavailable" }, { type: "unavailable" }],
  [false, { type: "unavailable" }, { type: "unavailable" }],
  [true, { type: "read", text: "wording" }, { type: "text", text: "wording" }],
  [false, { type: "read", text: "wording" }, { type: "withheld" }],
  [false, { type: "not-read" }, { type: "withheld" }],
] as const)("licence %p over %p answers %p", (allowed, read, answer) => {
  expect(derivedTextAnswer(allowed, read)).toEqual(answer);
});

test("a permitted text nobody read is a programming error", () => {
  expect(() => derivedTextAnswer(true, { type: "not-read" })).toThrow(
    "A text its licence permits was never read",
  );
});
