import { expect, test } from "bun:test";

import { fitsColumn } from "@/api/lib/db/column-width";

test("a width is met or passed in characters, whatever their UTF-16 length", () => {
  const column = { length: 4 };
  const clef = "𝄞";
  expect(clef.length).toBe(2);
  expect(
    ["abcd", "abcde", clef.repeat(4), clef.repeat(5)].map((value) =>
      fitsColumn(column, value),
    ),
  ).toEqual([true, false, true, false]);
});
