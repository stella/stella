import { expect, test } from "bun:test";

import { nextNumberSequence } from "./number-sequence";

test("invoice sequences include the last signed integer and never wrap", () => {
  expect(nextNumberSequence(0)).toBe(1);
  expect(nextNumberSequence(2_147_483_646)).toBe(2_147_483_647);
  for (const invalid of [
    -1,
    0.1,
    2_147_483_647,
    2_147_483_648,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    expect(nextNumberSequence(invalid)).toBeNull();
  }
});
