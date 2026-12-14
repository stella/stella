import { expect, test } from "bun:test";

import { derivedTextAnswer } from "./derived-text-answer";

test.each([
  [true, { type: "read", text: "wording" }, { type: "text", text: "wording" }],
  [false, { type: "read", text: "wording" }, { type: "withheld" }],
  [true, { type: "unavailable" }, { type: "unavailable" }],
  [false, { type: "unavailable" }, { type: "unavailable" }],
  [false, { type: "not-read" }, { type: "withheld" }],
] as const)("licence %p over %p answers %p", (allowed, read, answer) => {
  expect(derivedTextAnswer(allowed, read)).toEqual(answer);
});

test("a permitted text nobody read is a programming error", () => {
  expect(() => derivedTextAnswer(true, { type: "not-read" })).toThrow(
    "A text its licence permits was never read",
  );
});
