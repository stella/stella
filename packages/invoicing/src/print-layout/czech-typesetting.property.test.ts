import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  czechNonBreakingSpaces,
  sectionNonBreakingSpaces,
} from "./czech-typesetting";

const NBSP = "\u00A0";

// Czech-looking text: words, one-letter words, numbers, dates, units and
// section signs, joined by plain and no-break spaces.
const token = fc.oneof(
  fc.constantFrom("v", "k", "s", "z", "o", "u", "a", "i", "V", "A", "§", "§§"),
  fc.constantFrom("Praze", "smlouvy", "ks", "Kč", "h", "%", "Sb.", "ze", "dne"),
  fc.constantFrom("21.", "9.", "2026", "100", "000,00", "(v", "„a"),
  fc.integer({ min: 0, max: 99_999 }).map(String),
  fc.string({ maxLength: 6 }),
);
const text = fc
  .array(fc.tuple(token, fc.constantFrom(" ", " ", NBSP, "")), {
    maxLength: 24,
  })
  .map((parts) => parts.map(([word, space]) => word + space).join(""));

test("czech typesetting replaces spaces only and is idempotent", async () => {
  await assertProperty(
    "czech typesetting replaces spaces only and is idempotent",
    fc.property(text, (input) => {
      const output = czechNonBreakingSpaces(input);
      expect(output.length).toBe(input.length);
      // Both spaces are single UTF-16 code units, so code units line up.
      for (let index = 0; index < output.length; index += 1) {
        const [original, character] = [input.at(index), output.at(index)];
        if (character !== original) {
          expect([original, character]).toEqual([" ", NBSP]);
        }
      }
      expect(czechNonBreakingSpaces(output)).toBe(output);
    }),
  );
});

test("Czech typesetting keeps dates, short words, units and amounts together", () => {
  expect(
    czechNonBreakingSpaces(
      "Smlouva o dílo ze dne 21. 9. 2026 v Praze, 1 ks, 100 000,00 Kč, 21 %, § 12 a s. r. o.",
    ),
  ).toBe(
    `Smlouva o${NBSP}dílo ze dne 21.${NBSP}9.${NBSP}2026 v${NBSP}Praze, 1${NBSP}ks, 100${NBSP}000,00${NBSP}Kč, 21${NBSP}%, §${NBSP}12 a${NBSP}s. r. o.`,
  );
});

test("every language keeps a section sign with its number, and nothing else", () => {
  expect(
    sectionNonBreakingSpaces("§ 38 of the Act, 21. 9. 2026 in a city"),
  ).toBe(`§${NBSP}38 of the Act, 21. 9. 2026 in a city`);
});
