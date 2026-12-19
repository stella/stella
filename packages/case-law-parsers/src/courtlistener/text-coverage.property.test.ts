import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  COLUMN_WORK_LIMIT,
  type ColumnWork,
  createColumnWork,
  spendWork,
} from "./column-work";
import {
  comparableText,
  compareColumnText,
  MISSING_TEXT_KIND,
  surplusText,
  TEXT_COMPARISON,
} from "./text-coverage";

/** Reads a text on work of its own, so a test counts the comparison alone. */
const readText = (text: string) =>
  comparableText(text, createColumnWork()) ??
  panic("The text is too long to read");

const compareWithin = (
  work: ColumnWork,
  holder: string,
  text: string,
  ...elsewhere: string[]
) =>
  compareColumnText({
    holder: readText(holder),
    text: readText(text),
    elsewhere: elsewhere.map(readText),
    work,
  });
const compare = (holder: string, text: string, ...elsewhere: string[]) =>
  compareWithin(createColumnWork(), holder, text, ...elsewhere);

/** Letters alone, so a word is one token: 0 is "qaaa", 1 is "qaab". */
const uniqueWord = (index: number): string =>
  `q${Array.from({ length: 3 }, (_, place) =>
    String.fromCodePoint(97 + (Math.floor(index / 26 ** (2 - place)) % 26)),
  ).join("")}`;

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
    ["a dash", "Nos. 96\u20135612", "Nos. 96-5612"],
  ])("%s is typography", (_, left, right) => {
    expect(compare(left, right).status).toBe(TEXT_COMPARISON.HELD);
    expect(compare(right, left).status).toBe(TEXT_COMPARISON.HELD);
  });

  test("a space inside a word makes other words", () => {
    for (const [left, right] of [
      ["the order is now here", "the order is nowhere"],
      ["the order is nowhere", "the order is now here"],
    ] as const) {
      expect(compare(left, right)).toMatchObject({
        status: TEXT_COMPARISON.DIFFERS,
        missing: { kind: MISSING_TEXT_KIND.WORDS, characters: 7 },
      });
    }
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

  test("another text altogether is one run, missing in full", () => {
    const unrelated = Array.from({ length: 900 }, () => "notice").join(" ");
    expect(compare(`${COUNT} ${COUNT}`, unrelated)).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.WORDS,
        characters: 5400,
        longestRun: 5400,
      },
    });
  });

  test("more scattered edits than the allowance are not aligned", () => {
    // Every sixth word differs: two edits, five words two lists share.
    const scattered = (edits: number, other: string) =>
      Array.from({ length: edits * 3 }, (_, at) =>
        at % 6 === 5 ? other : uniqueWord(at),
      ).join(" ");
    expect(
      compare(scattered(1000, "left"), scattered(1000, "right")),
    ).toMatchObject({
      status: TEXT_COMPARISON.DIFFERS,
      missing: { characters: 2500, longestRun: 5 },
    });
    expect(compare(scattered(1004, "left"), scattered(1004, "right"))).toEqual({
      status: TEXT_COMPARISON.UNALIGNED,
    });
  });

  test("words scattered through a passage only the holder prints are no match", () => {
    const headnote = Array.from({ length: 60 }, (_, at) =>
      at % 20 === 10 ? ["fraud", "was", "found"][(at - 10) / 20] : "notice",
    ).join(" ");
    expect(compare(headnote, "fraud was found")).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.WORDS,
        characters: 13,
        longestRun: 13,
      },
    });
  });

  test("a text is held where it is a word subsequence, whatever the other words say", () => {
    expect(compare("it did not find fraud", "it did find fraud").status).toBe(
      TEXT_COMPARISON.HELD,
    );
    expect(compare("it did find fraud", "it did not find fraud")).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.WORDS,
        characters: 3,
        longestRun: 3,
      },
    });
  });

  test.each([1000, 9000, 100_000])(
    "a passage of %d words only one text prints is one edit",
    (length) => {
      const headnote = Array.from(
        { length },
        (_, at) => `note${"x".repeat(at % 9)}`,
      ).join(" ");
      const doubled = "it did not it did find fraud";
      const text = "it did not find fraud";
      expect(compare(`${headnote} ${doubled}`, text)).toEqual(
        compare(doubled, text),
      );
      expect(compare(doubled, `${headnote} ${text}`)).toMatchObject({
        status: TEXT_COMPARISON.DIFFERS,
        missing: { characters: headnote.replaceAll(" ", "").length },
      });
    },
  );

  test("a letter outside the basic plane is one character", () => {
    expect(compare("it is so", "it is so \u{20000}\u{20001}")).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.WORDS,
        characters: 2,
        longestRun: 2,
      },
    });
  });

  test("a charge that does not fit ends the work for every later one", () => {
    const work = createColumnWork(10);
    expect(spendWork(work, 9)).toBe(true);
    expect(spendWork(work, 2)).toBe(false);
    expect(spendWork(work, 1)).toBe(false);
    expect(spendWork(work, 0)).toBe(false);
  });

  test("17 units read eight words beside nine and leave no partial answer", () => {
    const words = "one two three four five six seven eight";
    const work = createColumnWork(17);
    expect(compareWithin(work, words, `${words} not`)).toEqual({
      status: TEXT_COMPARISON.UNALIGNED,
    });
    expect(work).toEqual({ left: 0, status: "spent" });
  });

  test("a stretch too long to align in what is left ends the work", () => {
    const work = createColumnWork();
    const unrelated = (word: string) =>
      Array.from({ length: 4000 }, () => word).join(" ");
    expect(compareWithin(work, unrelated("held"), unrelated("notice"))).toEqual(
      { status: TEXT_COMPARISON.UNALIGNED },
    );
    expect(work.status).toBe("spent");
  });

  test("one word repeated through three texts stays within the limit", () => {
    const work = createColumnWork();
    const repeated = (count: number) =>
      Array.from({ length: count }, () => "notice").join(" ");
    const comparison = compareWithin(
      work,
      COUNT,
      `${COUNT} ${repeated(20_000)}`,
      repeated(20_000),
    );
    expect(comparison.status).toBe(TEXT_COMPARISON.UNALIGNED);
    expect(work.status).toBe("spent");
    expect(work.left).toBeGreaterThanOrEqual(0);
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
  "a comparison within its work answers in full and one unit less not at all",
  () => {
    assertProperty(
      "a comparison within its work answers in full and one unit less not at all",
      fc.property(tokens, tokens, tokens, (held, printed, other) => {
        const texts = [held, printed, other].map((words) => words.join(" "));
        const [holder = "", text = "", elsewhere = ""] = texts;
        const full = createColumnWork();
        const answer = compareWithin(full, holder, text, elsewhere);
        const cost = COLUMN_WORK_LIMIT - full.left;
        expect(
          compareWithin(createColumnWork(cost - 1), holder, text, elsewhere),
        ).toEqual({ status: TEXT_COMPARISON.UNALIGNED });
        expect(
          compareWithin(createColumnWork(cost), holder, text, elsewhere),
        ).toEqual(answer);
      }),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(20_000),
);

/** A run both texts print, and the word one of them prints after it. */
const printedRun = fc.record({
  length: fc.integer({ min: 12, max: 30 }),
  extra: fc.constantFrom("none", "holder", "text"),
});

test(
  "a block only one text prints leaves every other difference as it was",
  () => {
    assertProperty(
      "a block only one text prints leaves every other difference as it was",
      fc.property(
        fc.array(printedRun, { minLength: 1, maxLength: 6 }),
        fc.nat(),
        fc.integer({ min: 1, max: 5000 }),
        fc.constantFrom("holder", "text"),
        (runs, draw, length, side) => {
          const block = Array.from({ length }, () => "syllabus");
          const blockRun = draw % runs.length;
          let index = 0;
          const print = (printed: "holder" | "text", withBlock: boolean) => {
            index = 0;
            return runs
              .flatMap((run, nth) => {
                const words = Array.from({ length: run.length }, () =>
                  uniqueWord(index++),
                );
                const middle = Math.floor(run.length / 2);
                return [
                  ...words.slice(0, middle),
                  ...(withBlock && nth === blockRun ? block : []),
                  ...words.slice(middle),
                  ...(run.extra === printed ? ["added"] : []),
                ];
              })
              .join(" ");
          };
          const added = runs.filter(({ extra }) => extra === "text").length;
          const missing =
            added * "added".length +
            (side === "text" ? length * "syllabus".length : 0);
          const read = compare(
            print("holder", side === "holder"),
            print("text", side === "text"),
          );
          expect(read).toMatchObject(
            missing === 0
              ? { status: TEXT_COMPARISON.HELD }
              : {
                  status: TEXT_COMPARISON.DIFFERS,
                  missing: { characters: missing },
                },
          );
        },
      ),
      { numRuns: 200 },
    );
  },
  propertyTestTimeout(20_000),
);

test(
  "counting words alone never finds more missing than an alignment does",
  () => {
    assertProperty(
      "counting words alone never finds more missing than an alignment does",
      fc.property(tokens, tokens, tokens, (held, printed, other) => {
        const [holder, text, elsewhere] = [held, printed, other].map((words) =>
          readText(words.join(" ")),
        );
        if (
          holder === undefined ||
          text === undefined ||
          elsewhere === undefined
        ) {
          return panic("A drawn text is missing");
        }
        const options = { holder, text, elsewhere: [elsewhere] };
        const surplus = surplusText({ ...options, work: createColumnWork() });
        const full = compareColumnText({
          ...options,
          work: createColumnWork(),
        });
        const missing =
          full.status === TEXT_COMPARISON.DIFFERS ? full.missing : null;
        switch (surplus?.type) {
          case "order-only":
            break;
          case "surplus":
            expect(surplus.characters).toBeGreaterThan(0);
            expect(surplus.characters).toBeLessThanOrEqual(
              missing?.characters ?? 0,
            );
            break;
          case undefined:
            return panic("The count needs no more than the work");
          default:
            surplus satisfies never;
            return panic("Unhandled surplus");
        }
        return undefined;
      }),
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
