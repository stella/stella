import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { mappedValuesReplacer } from "@/api/lib/chat/exact-values";

const piece = fc.constantFrom(
  "a",
  "b",
  "[",
  "]",
  "1",
  "\u017E",
  "\u{1F600}",
  "\uD83D",
  "\uDE00",
);

/** What `mappedValuesReplacer` writes, by trying every value at every
 *  character. */
const replacedOneByOne = (
  text: string,
  replacements: ReadonlyMap<string, string>,
): string => {
  const longestFirst = [...replacements].toSorted(
    ([left], [right]) => right.length - left.length,
  );
  let replaced = "";
  let rest = Array.from(text);
  while (rest.length > 0) {
    const from = rest;
    const next = longestFirst.find(([value]) =>
      Array.from(value).every((character, index) => from[index] === character),
    );
    replaced += next === undefined ? (rest[0] ?? "") : next[1];
    rest = rest.slice(next === undefined ? 1 : Array.from(next[0]).length);
  }
  return replaced;
};

test("the longest value at a place is replaced, and none inside it", async () => {
  await assertProperty(
    "the longest value at a place is replaced, and none inside it",
    fc.property(
      fc.string({ maxLength: 14, unit: piece }),
      fc.uniqueArray(fc.string({ maxLength: 6, minLength: 1, unit: piece }), {
        maxLength: 8,
      }),
      (text, values) => {
        const replacements = new Map(
          values.map((value, index) => [value, `<${String(index)}>`]),
        );

        expect(mappedValuesReplacer(replacements)(text)).toBe(
          replacedOneByOne(text, replacements),
        );
      },
    ),
  );
});

test("any number of values is replaced in one text", () => {
  const values = Array.from(
    { length: 200_000 },
    (_, index) => `[PERSON_${String(index + 1)}]`,
  );

  expect(
    mappedValuesReplacer(new Map(values.map((value) => [value, "x"])))(
      values.join(" "),
    ),
  ).toBe(values.map(() => "x").join(" "));
});
