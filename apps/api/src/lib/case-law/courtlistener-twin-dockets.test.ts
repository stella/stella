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
  "many lists before a long closing word": (size) =>
    `Nos. ${wordsTo(size)
      .map((word) => `${word} 12`)
      .join(", ")} (${"Z".repeat(size)})`,
  "many slashes after a long number": (size) =>
    `Nos. ${numbersTo(size).join("-")}${numbersTo(size)
      .map((number) => `/${number}`)
      .join("")}`,
  "many wide ranges": (size) =>
    `Nos. ${numbersTo(size)
      .map((number) => `${100_000 + number}-${200_000 + number}`)
      .join(", ")}`,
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

/** A docket composed of `parts`, and another docket it is compared with. */
type Composed = {
  readonly whole: string;
  readonly parts: readonly string[];
  readonly other: string;
  /** Whether the whole also keeps all that a part says. */
  readonly keeps: "all" | "doubts";
};

const number = fc.integer({ min: 11, max: 14 });
const year = fc.integer({ min: 1997, max: 1998 });
const heading = fc.constantFrom("", "", "Civil ", "Misc. ");
const lead = fc.constantFrom("", "", "A-", "CR ");

/** One docket under its own label: "Civil No. A-13, 1997". */
const single = fc
  .tuple(heading, lead, number, fc.option(year, { nil: null }))
  .map(
    ([head, own, digits, dated]) =>
      `${head}No. ${own}${digits}${dated === null ? "" : `, ${dated}`}`,
  );

/** A list of one label, with its mark, its term and where the term stands. */
const labelled = fc
  .record({
    dated: fc.option(year, { nil: null }),
    head: heading,
    mark: fc.constantFrom("", "", "", ", Civil", ", CR"),
    items: fc.array(
      fc
        .tuple(lead, number, fc.constantFrom("", "", "", "-15", " (CR)"))
        .map((printed) => printed.join("")),
      { maxLength: 3, minLength: 1 },
    ),
    place: fc.constantFrom("leading", "trailing"),
  })
  .map(({ dated, head, items, mark, place }) => {
    const list = `${head}${items.length > 1 ? "Nos." : "No."} ${items.join(", ")}${mark}`;
    if (dated === null) {
      return list;
    }
    const term = `September Term ${dated}`;
    return place === "leading" ? `${term}, ${list}` : `${list}, ${term}`;
  });

/**
 * Dockets in one string. After a comma, what stands between two labels may be
 * either's, so the whole may say less than a part; it never says more.
 */
const joinedScopes = fc
  .tuple(
    labelled,
    fc.array(fc.tuple(fc.constantFrom("; ", ", "), labelled), {
      maxLength: 2,
      minLength: 1,
    }),
    single,
  )
  .map(([first, rest, other]): Composed => ({
    keeps: rest.every(([separator]) => separator === "; ") ? "all" : "doubts",
    other,
    parts: [first, ...rest.map(([, text]) => text)],
    whole: first + rest.map((each) => each.join("")).join(""),
  }));

/** A number with a lead under a heading: it reads the same at either end. */
const headedList = fc
  .tuple(
    fc.constantFrom("Civil ", "Misc. ", "(Civil) ", "Civil, "),
    fc.constantFrom("A-", "CR "),
    fc.array(number, { maxLength: 2, minLength: 1 }),
    number,
    heading,
  )
  .map(([head, own, others, digits, otherHead]): Composed => {
    const item = `${own}${digits}`;
    return {
      keeps: "doubts",
      other: `${otherHead}No. ${item}`,
      parts: [`${head}Nos. ${[...others, item].join(", ")}`],
      whole: `${head}Nos. ${[item, ...others].join(", ")}`,
    };
  });

/** A range as two of its dockets, whichever they are and however wide it is. */
const anyRange = fc
  .record({
    at: fc.nat(),
    from: fc.integer({ min: 2100, max: 99_999 }),
    isWhole: fc.boolean(),
    width: fc.oneof(
      fc.integer({ min: 1, max: 100 }),
      fc.integer({ min: 1, max: 7000 }),
    ),
  })
  .map(({ at, from, isWhole, width }): Composed => {
    const inner = from + (at % width);
    return {
      keeps: "doubts",
      other: isWhole ? `No. ${from}-${from + width}` : `No. ${inner}`,
      parts: isWhole ? [] : [`Nos. ${inner}-${inner + 1}`],
      whole: `Nos. ${from}-${from + width}`,
    };
  });

const relationOf = (left: string, right: string) => {
  const [one, other] = [docketNumbersOf(left), docketNumbersOf(right)];
  if (numbersDiffer(one, other)) {
    return "differ";
  }
  return docketsProveOne(one, other) ? "proof" : "open";
};

describe("docketNumbersOf", () => {
  test("a docket string says of another what its parts alone say, and no more", () => {
    assertProperty(
      "a docket string says of another what its parts alone say, and no more",
      fc.property(
        fc.oneof(joinedScopes, headedList, anyRange),
        ({ keeps, other, parts, whole }) => {
          const said = relationOf(whole, other);
          const ofParts = parts.map((part) => relationOf(part, other));
          const printed = { ofParts, other, parts, whole };
          if (said === "proof") {
            expect({ ...printed, ofParts: new Set(ofParts) }).toMatchObject({
              ofParts: new Set(ofParts).add("proof"),
            });
          }
          // A range is compared with no part where `other` is the range itself.
          if (said === "differ") {
            expect({ ...printed, differing: ofParts.length }).toEqual({
              ...printed,
              differing: ofParts.filter((each) => each === "differ").length,
            });
            expect([whole, other, parts.length]).not.toEqual([whole, other, 0]);
          }
          if (keeps === "all" && ofParts.includes("proof")) {
            expect({ ...printed, said }).toEqual({ ...printed, said: "proof" });
          }
          if (keeps === "all" && ofParts.every((each) => each === "differ")) {
            expect({ ...printed, said }).toEqual({
              ...printed,
              said: "differ",
            });
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a term, a heading and an open reading stay under their own label", () => {
    for (const [left, right, relation] of [
      ["No. 12, 1997; September Term 1998, No. 13", "No. 13, 1997", "differ"],
      ["No. 12, 1997; September Term 1998, No. 13", "No. 13, 1998", "proof"],
      ["No. 12; No. 13, 1997", "No. 12, 1998; No. 13, 1997", "proof"],
      ["No. 12, 1997; No. 13", "No. 13, 1998", "proof"],
      ["No. 12; Nos. 45, 1997", "No. 12", "proof"],
      ["No. 12; Nos. 45, 1997", "No. 45", "open"],
      ["Civil Nos. A-13, 14", "Civil No. A-13", "open"],
      ["Civil Nos. A-13, 14", "No. A-13", "open"],
      ["Civil, Nos. A-13, 14", "No. A-13", "open"],
      ["Civil No. A-13", "Civil No. A-13", "proof"],
      ["Nos. 12345-12400", "No. 12345-12400", "open"],
      ["Nos. 12345-12400", "No. 12365", "open"],
      ["Nos. 12345-12400", "No. 12401", "differ"],
      ["Nos. 12345-12400", "Nos. 12350-12500", "differ"],
      ["Nos. 12345-12400", "Nos. 12300-12500", "open"],
      ["Nos. 75-12345 to 75-12400", "No. 75-12365", "open"],
      ["Nos. 75-12345 to 75-12400", "No. 76-12365", "differ"],
      // A longer run after a year or a series is its number, not a range.
      ["Nos. 96-1234, 96-1235", "No. 96-1235", "proof"],
      ["Nos. 1997-12345, 1997-12346", "No. 1997-12345", "proof"],
      // A mark between two labels may be either's; a semicolon says whose.
      ["No. 12, Civil, No. 13", "No. 13", "open"],
      ["No. 12, Civil; No. 13", "No. 13", "proof"],
      // A number that may carry it does not differ from one that does.
      ["No. 13 (CR), Civil, No. 11", "Civil No. 13", "open"],
      ["No. 13 (CR), Civil, No. 11", "Misc. No. 13", "differ"],
      // So may a term, unless each label has one on the same side.
      ["No. 12, September Term 1997, No. 13", "No. 12, 1998", "open"],
      ["No. 12, September Term 1997, No. 13", "No. 13, 1998", "open"],
      ["No. 12, 1997, No. 13, 1998", "No. 12, 1997", "proof"],
      ["No. 12, 1997, No. 13, 1998", "No. 13, 1997", "differ"],
      [
        "September Term 1997, No. 12, September Term 1998, No. 13",
        "No. 12, 1997",
        "proof",
      ],
      [
        "September Term 1997, No. 12, September Term 1998, No. 13",
        "No. 13, 1997",
        "differ",
      ],
      ["1, No. 2, Civil, No. 3", "1, No. 2, CR, No. 3", "open"],
      ["1, No. 2, Civil, No. 3", "1, No. 2, Civil, No. 3", "proof"],
      // A run before a semicolon may be the year of what follows, or a docket.
      ["1997; No. 45", "No. 45", "open"],
    ] as const) {
      expect([left, right, relationOf(left, right)]).toEqual([
        left,
        right,
        relation,
      ]);
      expect(relationOf(right, left)).toBe(relation);
    }
  });

  test("a fraction or a raised digit is never part of the number before it", () => {
    assertProperty(
      "a fraction or a raised digit is never part of the number before it",
      fc.property(
        fc.integer({ min: 1, max: 999 }),
        fc.integer({ min: 0, max: 999 }),
        fc.constantFrom("½", "¼", "¾", "⅓", "¹", "²", "³", "⁴", "₂", "①"),
        (high, low, sign) => {
          const grouped = `${high},${String(low).padStart(3, "0")}`;
          const printed = `No. ${grouped}${sign}`;
          expect([printed, relationOf(printed, printed)]).toEqual([
            printed,
            "proof",
          ]);
          expect([
            printed,
            relationOf(printed, `No. ${grouped} ${sign}`),
          ]).toEqual([printed, "proof"]);
          // Read as one run, "45,580¹" would be a list of 45 and 5801.
          for (const part of [`${high}`, `${low}`, grouped]) {
            expect([
              printed,
              part,
              relationOf(printed, `No. ${part}`),
            ]).not.toEqual([printed, part, "proof"]);
          }
          fc.pre(high !== low);
          expect([printed, relationOf(printed, `No. ${high}`)]).toEqual([
            printed,
            "differ",
          ]);
        },
      ),
      { numRuns: 300 },
    );
  });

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
