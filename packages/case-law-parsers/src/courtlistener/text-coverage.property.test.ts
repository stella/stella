import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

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
/** What a comparison reports; word-alignment.property.test.ts owns the rest. */
const compare = (holder: string, text: string, ...elsewhere: string[]) => {
  const comparison = compareWithin(
    createColumnWork(),
    holder,
    text,
    ...elsewhere,
  );
  return comparison.status === TEXT_COMPARISON.DIFFERS
    ? { status: comparison.status, missing: comparison.missing }
    : comparison;
};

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

  test("words are matched in order however far apart the holder prints them", () => {
    const headnote = Array.from({ length: 60 }, (_, at) =>
      at % 20 === 10 ? ["fraud", "was", "found"][(at - 10) / 20] : "notice",
    ).join(" ");
    expect(compare(headnote, "fraud was found").status).toBe(
      TEXT_COMPARISON.HELD,
    );
    expect(compare(headnote, "found was fraud").status).toBe(
      TEXT_COMPARISON.DIFFERS,
    );
  });

  test("numbers printed between the words are all that is missing", () => {
    expect(
      compare(
        "the court will affirm today",
        "the 1 court 2 will 3 affirm 4 today",
      ),
    ).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.NUMBERS,
        characters: 4,
        longestRun: 1,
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

  test("no more texts are read than the work allows, however many there are", () => {
    const limit = 500;
    const readings = [compareColumnText, surplusText].map((read) => {
      let visited = 0;
      const sibling = readText("notice");
      const elsewhere = {
        *[Symbol.iterator]() {
          for (; visited < 100 * limit; visited += 1) {
            yield sibling;
          }
        },
      };
      const work = createColumnWork(limit);
      read({
        holder: readText(NOTICE),
        text: readText(COUNT),
        elsewhere,
        work,
      });
      return { visited, status: work.status };
    });
    for (const { status, visited } of readings) {
      expect(status).toBe("spent");
      expect(visited).toBeGreaterThan(0);
      expect(visited).toBeLessThanOrEqual(limit);
    }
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
  async () => {
    await assertProperty(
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
  "tokens inserted anywhere are all that is missing",
  async () => {
    await assertProperty(
      "tokens inserted anywhere are all that is missing",
      fc.property(
        tokens,
        fc.array(fc.tuple(fc.nat(), token), { minLength: 1, maxLength: 60 }),
        (words, inserted) => {
          let fuller = words;
          for (const [draw, added] of inserted) {
            fuller = fuller.toSpliced(draw % (fuller.length + 1), 0, added);
          }
          const size = inserted
            .map(([, added]) => added.replaceAll(/[.,]/gu, "").length)
            .reduce((sum, length) => sum + length, 0);
          const numbers = inserted.every(([, added]) => /^\d/u.test(added));
          expect(compare(fuller.join(" "), words.join(" ")).status).toBe(
            TEXT_COMPARISON.HELD,
          );
          const read = compareColumnText({
            holder: readText(words.join(" ")),
            text: readText(fuller.join(" ")),
            elsewhere: [],
            work: createColumnWork(),
          });
          if (read.status !== TEXT_COMPARISON.DIFFERS) {
            return panic(`The inserted tokens are ${read.status}`);
          }
          expect(read.partings.flatMap(({ holder }) => holder)).toEqual([]);
          expect(read.missing.characters).toBe(size);
          expect(read.missing.kind).toBe(
            numbers ? MISSING_TEXT_KIND.NUMBERS : MISSING_TEXT_KIND.WORDS,
          );
          return undefined;
        },
      ),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(20_000),
);

const COMMON_WORDS = ["the", "of", "and", "in"] as const;
const commonWord = fc.constantFrom(...COMMON_WORDS);

test(
  "common words two unlike passages share change nothing that is measured",
  async () => {
    await assertProperty(
      "common words two unlike passages share change nothing that is measured",
      fc.property(
        fc.array(fc.array(commonWord, { maxLength: 2 }), {
          minLength: 1,
          maxLength: 20,
        }),
        fc.array(fc.array(commonWord, { maxLength: 2 }), {
          minLength: 1,
          maxLength: 20,
        }),
        fc.nat({ max: 10 }),
        fc.nat({ max: 10 }),
        (inText, inHolder, before, after) => {
          let next = 0;
          const unique = () => {
            next += 1;
            return uniqueWord(next);
          };
          const context = (length: number) =>
            Array.from({ length }, unique).join(" ");
          const start = context(before);
          const end = context(after);
          // Every gap of one or two common words lies between words of its own.
          const passage = (gaps: readonly (readonly string[])[]) =>
            [unique(), ...gaps.flatMap((gap) => [...gap, unique()])].join(" ");
          const added = passage(inText);
          const held = passage(inHolder);
          const heldWithoutThem = held
            .split(" ")
            .filter((word) => !COMMON_WORDS.some((common) => common === word))
            .join(" ");
          const text = `${start} ${added} ${end}`;
          const size = added.replaceAll(" ", "").length;
          const expected = {
            status: TEXT_COMPARISON.DIFFERS,
            missing: {
              kind: MISSING_TEXT_KIND.WORDS,
              characters: size,
              longestRun: size,
            },
          };
          expect(compare(`${start} ${heldWithoutThem} ${end}`, text)).toEqual(
            expected,
          );
          expect(compare(`${start} ${held} ${end}`, text)).toEqual(expected);
        },
      ),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(20_000),
);

test(
  "a passage is held once for each time the holder prints it, in any order",
  async () => {
    const words = fc.array(
      fc.oneof(commonWord, fc.integer({ min: 0, max: 400 }).map(uniqueWord)),
      { minLength: 8, maxLength: 30 },
    );
    await assertProperty(
      "a passage is held once for each time the holder prints it, in any order",
      fc.property(words, words, (one, other) => {
        const first = one.join(" ");
        const second = other.join(" ");
        const swapped = compare(`${first} ${second}`, `${second} ${first}`);
        // Every word is answered for at most once, so the surplus is missing.
        expect(
          compare(`${first} ${second}`, `${second} ${first} ${second}`).status,
        ).toBe(TEXT_COMPARISON.DIFFERS);
        if (swapped.status === TEXT_COMPARISON.DIFFERS) {
          // Moving one passage may leave at most the words of the other.
          expect(swapped.missing.characters).toBeLessThan(
            Math.max(first.length, second.length),
          );
        }
      }),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(20_000),
);

describe("words matched between unlike passages", () => {
  test.each([
    ["in qaaa the qaaa the and qaaa the", "qaab in qaab the qaab the and the"],
    [
      "qaaa the the qaaa the the qaaa qaaa",
      "and qaab the the the the qaab the",
    ],
  ])("do not keep a passage from where it moved: %s", (first, second) => {
    expect(compare(`${first} ${second}`, `${second} ${first}`).status).toBe(
      TEXT_COMPARISON.HELD,
    );
  });

  test("a passage moved past a stray match is held whole", () => {
    expect(
      compare(`${NOTICE} Then came the rest. ${COUNT}`, `${COUNT} ${NOTICE}`)
        .status,
    ).toBe(TEXT_COMPARISON.HELD);
  });

  test("a word missing where it stands is not held by the passage elsewhere", () => {
    const found = "the court did find fraud in the sale of these goods";
    const notFound = found.replace("did find", "did not find");
    expect(
      compare(
        `${found} ${NOTICE} ${notFound}`,
        `${notFound} ${NOTICE} ${notFound}`,
      ),
    ).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.WORDS,
        characters: 3,
        longestRun: 3,
      },
    });
  });

  test("a word between two changed numbers does not make them words", () => {
    expect(compare("page 12 of 15", "page 13 of 16")).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.NUMBERS,
        characters: 6,
        longestRun: 6,
      },
    });
  });

  test("three words in a row are a match, not chance", () => {
    expect(
      compare("smith was bound by contract", "jones was bound by statute"),
    ).toEqual({
      status: TEXT_COMPARISON.DIFFERS,
      missing: {
        kind: MISSING_TEXT_KIND.WORDS,
        characters: 12,
        longestRun: 7,
      },
    });
  });
});

test(
  "a comparison within its work answers in full and one unit less not at all",
  async () => {
    await assertProperty(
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
  async () => {
    await assertProperty(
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
  async () => {
    await assertProperty(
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
  async () => {
    await assertProperty(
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
