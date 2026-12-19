import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  comparableText,
  compareColumnText,
  MISSING_TEXT_KIND,
  TEXT_COMPARISON,
} from "./text-coverage";

const compare = (holder: string, text: string, ...elsewhere: string[]) =>
  compareColumnText(
    comparableText(holder),
    comparableText(text),
    elsewhere.map(comparableText),
  );

const NOTICE =
  "The carrier gave notice of the shortage to the consignee on the third day after landing.";
const COUNT =
  "The count stated in the bill binds the consignee who signed for it without protest.";

describe("what one text holds that another lacks", () => {
  test.each([
    [
      "a digit of an amount",
      "a fine of $100 was paid",
      "a fine of $1000 was paid",
    ],
    [
      "a thousands group",
      "a fine of $100 was paid",
      "a fine of $1,000 was paid",
    ],
    [
      "the point of an amount",
      "a fine of 1050 was paid",
      "a fine of $10.50 was paid",
    ],
    ["a leading point", "a share of 50 was held", "a share of .50 was held"],
    [
      "a digit of a year",
      "decided in 200 by the court",
      "decided in 2000 by the court",
    ],
    ["split digits", "a fine of 10 50 was paid", "a fine of 1050 was paid"],
  ])("%s is a number that differs", (_, holder, text) => {
    for (const [left, right] of [
      [holder, text],
      [text, holder],
    ] as const) {
      expect(compare(left, right)).toMatchObject({
        status: TEXT_COMPARISON.DIFFERS,
        missing: { kind: MISSING_TEXT_KIND.NUMBERS },
      });
    }
  });

  test("a word doubled in place is missing once", () => {
    expect(
      compare("it did not find fraud", "it did not not find fraud"),
    ).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.WORDS,
        characters: 3,
        longestRun: 3,
      },
    });
  });

  test.each([
    [
      "case and marks",
      "Smith v. Jones, 12 F.3d 345",
      "SMITH v Jones 12 F. 3d 345",
    ],
    ["spaces in a word", "the plain tiff appeals", "the plaintiff appeals"],
    ["a dash", "Nos. 96\u20135612", "Nos. 96-5612"],
  ])("%s is typography", (_, left, right) => {
    expect(compare(left, right).status).toBe(TEXT_COMPARISON.HELD);
    expect(compare(right, left).status).toBe(TEXT_COMPARISON.HELD);
  });

  test("a passage printed elsewhere is held once for each time it is printed", () => {
    expect(compare(`${NOTICE} ${COUNT}`, `${COUNT} ${NOTICE}`).status).toBe(
      TEXT_COMPARISON.HELD,
    );
    expect(compare(COUNT, `${COUNT} ${NOTICE}`, NOTICE).status).toBe(
      TEXT_COMPARISON.HELD,
    );
    expect(compare(COUNT, `${NOTICE} ${COUNT} ${NOTICE}`, NOTICE).status).toBe(
      TEXT_COMPARISON.DIFFERS,
    );
  });

  test("a word held elsewhere does not answer for the one missing here", () => {
    expect(
      compare("it did find fraud", "it did not find fraud", `not ${NOTICE}`)
        .status,
    ).toBe(TEXT_COMPARISON.DIFFERS);
  });

  test("two unrelated long texts are not aligned", () => {
    const unrelated = (word: string) =>
      Array.from(
        { length: 900 },
        (_, at) => `${word}${"x".repeat(at % 7)}`,
      ).join(" ");
    expect(compare(unrelated("left"), unrelated("right"))).toEqual({
      status: TEXT_COMPARISON.UNALIGNED,
    });
  });
});

/** Few words, so texts repeat themselves; numbers that contain each other. */
const token = fc.constantFrom(
  "the",
  "court",
  "not",
  "held",
  "notice",
  "of",
  "10",
  "100",
  "1000",
  "1,000",
  "10.50",
);
const tokens = fc.array(token, { minLength: 1, maxLength: 60 });

test(
  "a text that lost tokens never holds the one that has them",
  () => {
    assertProperty(
      "a text that lost tokens never holds the one that has them",
      fc.property(
        tokens,
        fc.nat(),
        fc.integer({ min: 1, max: 12 }),
        (whole, from, length) => {
          const at = from % whole.length;
          const cut = whole.toSpliced(at, length);
          const text = whole.join(" ");
          const shorter = cut.join(" ");
          expect(compare(text, text).status).toBe(TEXT_COMPARISON.HELD);
          expect(compare(text, shorter).status).toBe(TEXT_COMPARISON.HELD);
          expect(compare(shorter, text).status).toBe(TEXT_COMPARISON.DIFFERS);
        },
      ),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(20_000),
);

test(
  "one changed token is missing from each of the two texts",
  () => {
    assertProperty(
      "one changed token is missing from each of the two texts",
      fc.property(tokens, fc.nat(), token, (whole, from, other) => {
        const at = from % whole.length;
        fc.pre(whole[at] !== other);
        const changed = whole.with(at, other).join(" ");
        const text = whole.join(" ");
        expect(compare(changed, text).status).toBe(TEXT_COMPARISON.DIFFERS);
        expect(compare(text, changed).status).toBe(TEXT_COMPARISON.DIFFERS);
      }),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(20_000),
);
