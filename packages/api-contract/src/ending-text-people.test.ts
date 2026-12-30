import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { endingTextPeople } from "./ending-text-people";
import type { EndingTextPeople } from "./ending-text-people";
import type { TextAuthors } from "./handler-refusal";

const FOLDED = { unfolded: false };
const UNFOLDED = { unfolded: true };

const CASES: [TextAuthors, EndingTextPeople | null][] = [
  [{ own: false, names: [], others: 0 }, null],
  [{ own: true, names: [], others: 0 }, { type: "own" }],
  [
    { own: false, names: [], others: 3 },
    { type: "unnamed", count: 3 },
  ],
  [
    { own: false, names: ["Alice", "Bob", "Carol"], others: 0 },
    {
      type: "people",
      own: false,
      names: ["Alice", "Bob", "Carol"],
      more: 0,
      canUnfold: false,
    },
  ],
  [
    { own: false, names: ["Alice", "Bob", "Carol", "Dan"], others: 0 },
    {
      type: "people",
      own: false,
      names: ["Alice", "Bob"],
      more: 2,
      canUnfold: true,
    },
  ],
  [
    { own: true, names: ["Alice"], others: 1 },
    {
      type: "people",
      own: true,
      names: ["Alice"],
      more: 1,
      canUnfold: false,
    },
  ],
];

test.each(CASES)("%j is shown as %j", (text, shown) => {
  expect(endingTextPeople(text, FOLDED)).toEqual(shown);
});

const authors = fc.record({
  own: fc.boolean(),
  names: fc.array(fc.string(), { maxLength: 8 }),
  others: fc.nat({ max: 8 }),
});

// Everyone is named or counted, and unfolding leaves only the unnamed.
test("api-contract.ending-text-people.complete", async () => {
  await assertProperty(
    "api-contract.ending-text-people.complete",
    fc.property(authors, (text) => {
      const everyone = text.names.length + text.others;
      const folded = endingTextPeople(text, FOLDED);
      const unfolded = endingTextPeople(text, UNFOLDED);
      if (folded?.type !== "people" || unfolded?.type !== "people") {
        expect(folded).toEqual(unfolded);
        return;
      }
      expect(folded.names.length + folded.more).toBe(everyone);
      expect(text.names.slice(0, folded.names.length)).toEqual(folded.names);
      expect(folded.canUnfold).toBe(folded.names.length < text.names.length);
      expect(unfolded).toEqual({
        type: "people",
        own: text.own,
        names: text.names,
        more: text.others,
        canUnfold: false,
      });
    }),
  );
});
