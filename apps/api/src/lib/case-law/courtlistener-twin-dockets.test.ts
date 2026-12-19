import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  docketNumbersOf,
  docketsProveOne,
  numbersDiffer,
} from "@/api/lib/case-law/courtlistener-twin-dockets";

/** Characters and entries a value holds, each shared part counted once. */
const sizeOf = (value: unknown): number => {
  const seen = new Set<unknown>();
  const waiting = [value];
  let size = 0;
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    size += typeof next === "string" ? next.length : 1;
    if (typeof next !== "object" || next === null || seen.has(next)) {
      continue;
    }
    seen.add(next);
    if (next instanceof Map) {
      waiting.push(...next.keys(), ...next.values());
    } else if (next instanceof Set) {
      waiting.push(...next);
    } else {
      waiting.push(...Object.values(next));
    }
  }
  return size;
};

/** Dockets that grow in every part at once: `size` numbers, marks or words. */
const SHAPES = {
  "a list": (size) => `Nos. ${numbersTo(size).join(", ")}`,
  "a long shared lead": (size) =>
    `${wordsTo(size).join(" ")} Nos. ${numbersTo(size).join(", ")}`,
  "a long shared mark": (size) =>
    `Nos. ${numbersTo(size).join(", ")} (${wordsTo(size).join(" ")})`,
  "an ambiguous list": (size) =>
    `CR ${numbersTo(size)
      .map((number) => (number % 2 === 0 ? `${number}-CA` : `${number}`))
      .join(", ")}`,
  "a label each": (size) =>
    numbersTo(size)
      .map((number) => `${number % 2 === 0 ? "CR" : "CA"} No. ${number}`)
      .join(", "),
  "a term each": (size) =>
    numbersTo(size)
      .map((number) => `No. ${number}, September Term, ${1900 + (number % 99)}`)
      .join(", "),
  "terms before the numbers": (size) =>
    `${numbersTo(size)
      .map((number) => `September Term, ${1900 + (number % 99)}`)
      .join(", ")}, Nos. ${numbersTo(size).join(", ")}`,
  "loose marks": (size) =>
    `${wordsTo(size).join(", ")}, Nos. ${numbersTo(size).join(", ")}`,
  "one number beside another word each time": (size) =>
    wordsTo(size)
      .map((word) => `No. 12-${word}`)
      .join(", "),
  "open parentheses": (size) => `No. 12 ${"(".repeat(size)}`,
  "spaces and dashes": (size) =>
    `No. 12${" ".repeat(size)}${"-".repeat(size)}${" ".repeat(size)}13`,
} as const satisfies Record<string, (size: number) => string>;

function numbersTo(size: number): number[] {
  return Array.from({ length: size }, (_, at) => at + 1);
}

/** Words that are no label, series, month or sitting. */
function wordsTo(size: number): string[] {
  return numbersTo(size).map((at) =>
    Array.from(String(at), (digit) => "zqxwkvjyfb"[Number(digit)]).join(""),
  );
}

describe("docketNumbersOf", () => {
  test("what a docket reads as grows with its length, whatever it shares", () => {
    assertProperty(
      "what a docket reads as grows with its length, whatever it shares",
      fc.property(
        fc.constantFrom(...Object.values(SHAPES)),
        fc.integer({ min: 200, max: 400 }),
        (print, size) => {
          const [once, twice] = [size, 2 * size].map((each) =>
            sizeOf(docketNumbersOf(print(each))),
          );
          // Twice the numbers and words: twice the size, where a part read
          // again for every number would give four times.
          expect(twice).toBeLessThanOrEqual(2.5 * (once ?? 0));
        },
      ),
      { numRuns: 40 },
    );
  });

  // Read again for each number, 20,000 of them would take far longer.
  for (const [shape, print] of Object.entries(SHAPES)) {
    test(`20,000 numbers or words are read and compared: ${shape}`, () => {
      const [one, other] = [docketNumbersOf(print(20_000)), print(19_999)];
      const another = docketNumbersOf(other);
      expect(numbersDiffer(one, another)).toBe(numbersDiffer(another, one));
      expect(docketsProveOne(one, another)).toBe(docketsProveOne(another, one));
    });
  }

  test("two dockets read the same exactly where every other docket sees them alike", () => {
    const docket = fc.constantFrom(
      "No. 12",
      "12",
      "No. 012 (GK)",
      "No. 12, September Term, 1997",
      "September Term 1997, No. 12",
      "1997, No. 12",
      "CR 12",
      "No. 12 (CR)",
      "Nos. 12, 13",
      "Nos. 13, 12",
      "No. 160, Docket 12",
      "No. 161, Docket 12",
      "12_1",
      "1:12",
      "October Term, 1997",
      "1997",
    );
    assertProperty(
      "two dockets read the same exactly where every other docket sees them alike",
      fc.property(docket, docket, docket, (left, right, other) => {
        const [one, two, third] = [left, right, other].map((each) =>
          docketNumbersOf(each),
        );
        fc.pre(one?.key === two?.key);
        expect(numbersDiffer(one ?? null, two ?? null)).toBe(false);
        expect(numbersDiffer(one ?? null, third ?? null)).toBe(
          numbersDiffer(two ?? null, third ?? null),
        );
      }),
      { numRuns: 300 },
    );
  });
});
