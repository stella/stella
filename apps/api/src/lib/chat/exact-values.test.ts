import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { replaceMappedValues } from "@/api/lib/chat/exact-values";

const piece = fc.constantFrom("a", "b", "[", "]", "1", "\u017E", "\u{1F600}");

/** What `replaceMappedValues` writes, by trying every value at every place. */
const replacedOneByOne = (
  text: string,
  replacements: ReadonlyMap<string, string>,
): string => {
  const longestFirst = [...replacements].toSorted(
    ([left], [right]) => right.length - left.length,
  );
  let replaced = "";
  let rest = text;
  while (rest !== "") {
    const from = rest;
    const next = longestFirst.find(([value]) => from.startsWith(value));
    replaced += next === undefined ? rest.charAt(0) : next[1];
    rest = rest.slice(next === undefined ? 1 : next[0].length);
  }
  return replaced;
};

test("the longest value at a place is replaced, and none inside it", () => {
  assertProperty(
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

        expect(replaceMappedValues(text, replacements)).toBe(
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
    replaceMappedValues(
      values.join(" "),
      new Map(values.map((value) => [value, "x"])),
    ),
  ).toBe(values.map(() => "x").join(" "));
});
