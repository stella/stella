/**
 * Properties of `collapseSpacedLetters` over its whole input class.
 *
 * The golden vectors in `letter-spacing-fold.test.ts` pin the cases someone
 * thought of. These pin the invariants instead, generated over letters ×
 * gap encodings × sentence shapes, because the defect this function
 * exists to survive was a *gap encoding* nobody had a vector for: an
 * Aspose spacer span whose whitespace the parser dropped, which the
 * committed fixtures then supplied back as pretty-printer newlines.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertySeed } from "@stll/property-testing";

import { publishedSpacing } from "../tests/published-spacing.js";
import { WHOLE_WORDS } from "./court-words.js";
import {
  collapseLetterSpacing,
  collapsePrintedSpacing,
  collapseSpacedLetters,
  readsAsSeveralWords,
} from "./letter-spacing.js";

// Seeded in PR CI so a counterexample is reproducible from the log, and
// unseeded under the nightly sweep so it explores new inputs. See
// propertySeed in @stll/property-testing.

// Czech and Slovak letters, the orthographies this function was written
// for. Diacritics are included deliberately: they are multi-codepoint
// under NFD and the run regex matches `\p{L}`, so a caron carries real
// risk of splitting a letter the collapse should have kept whole.
const ALPHABET = "abcdefghijklmnoprstuvyzáčďéěíňóřšťúůýž".split("");

const letter = fc.constantFrom(...ALPHABET);

/**
 * A word long enough to be collapsed.
 *
 * The function deliberately ignores runs shorter than four letters:
 * Czech and Slovak spell many one-letter prepositions, so `u a v` is far
 * more likely to be three words than one letter-spaced one. Round-trip
 * properties therefore only hold above that floor, and generating below
 * it would assert the opposite of the documented contract.
 */
const collapsibleWord = fc
  .array(letter, { minLength: 4, maxLength: 12 })
  .map((letters) => letters.join(""));

const sentence = fc
  .array(collapsibleWord, { minLength: 1, maxLength: 6 })
  .map((words) => words.join(" "));

/**
 * Whitespace a publisher puts between two letter-spaced words.
 *
 * Built from its code point rather than written literally: a no-break
 * space is indistinguishable from an ordinary one in source, and the
 * difference between the two is the entire subject of these tests.
 */
const NBSP = "\u00a0";

const WORD_GAPS = {
  "two spaces": "  ",
  "three spaces": "   ",
  "no-break space": NBSP,
  "two no-break spaces": `${NBSP}${NBSP}`,
} as const;

/** Render a sentence the way a publisher letter-spaces it for emphasis. */
const letterSpace = (text: string, gap: string): string =>
  text
    .split(" ")
    .map((word) => word.split("").join(" "))
    .join(gap);

/** Everything that is not an ASCII space, in order. */
const nonSpace = (text: string): string => text.replaceAll(" ", "");

/** The whitespace-separated words of a line, in order. */
const words = (text: string): string[] =>
  text.split(/\s+/u).filter((word) => word.length > 0);

/** Characters a court line mixes with letters, gap encodings included. */
const noiseCharacter = fc.constantFrom(" ", "  ", "   ", NBSP, ":", ".", ",");

const noisyLine = fc
  .array(fc.oneof(letter, noiseCharacter), { maxLength: 40 })
  .map((parts) => parts.join(""));

/**
 * The width that sets letters apart at a gap: one space, or the narrowest gap
 * of a stretch of four letters and more that has no single space in it.
 */
const trackingAt = (gaps: readonly number[], index: number): number => {
  const before = gaps.slice(0, index).lastIndexOf(1) + 1;
  const after = gaps.indexOf(1, index);
  const stretch = gaps.slice(before, after === -1 ? undefined : after);
  return stretch.length >= 3 ? Math.min(...stretch) : 1;
};

const printedPairs = (pairs: readonly (readonly [string, string])[]): string =>
  `${pairs.map(([char, gap]) => char + gap).join("")}x`;

/** After how many letters the text has a space. */
const boundariesOf = (text: string): Set<number> =>
  new Set(
    Array.from(
      text.matchAll(/ +/gu),
      ({ index }) => nonSpace(text.slice(0, index)).length,
    ),
  );

describe("collapseSpacedLetters (properties)", () => {
  /**
   * Round trip: letter-space a sentence, collapse it, get the sentence
   * back. This is the property that would have caught the cz-nss defect
   * at the string layer — the parser bug reached this function as a run
   * whose word gap had gone missing.
   *
   * Compared as a word sequence, not as a string: the function squeezes
   * runs of ASCII spaces but deliberately leaves no-break spaces alone,
   * so a two-no-break-space gap legitimately stays two characters wide.
   * The width of a gap is not the contract; where the gaps fall is, and
   * that is exactly what the cz-nss defect got wrong when it re-cut
   * `Žaloba se zamítá` into `Žalob as ez amítá`.
   */
  for (const [gapName, gap] of Object.entries(WORD_GAPS)) {
    describe(`with ${gapName} gaps`, () => {
      test("round-trips a letter-spaced sentence", async () => {
        await assertProperty(
          "round-trips a letter-spaced sentence",
          fc.property(sentence, (original) => {
            const collapsed = collapseSpacedLetters(letterSpace(original, gap));

            expect(words(collapsed)).toEqual(words(original));
          }),
          { numRuns: 300, seed: propertySeed() },
        );
      });
    });
  }

  /**
   * The function may delete and merge ASCII spaces. It may never touch
   * anything else — no letter reordered, dropped or introduced. This is
   * the invariant that makes the collapse safe to run over court text
   * the reader must reproduce verbatim.
   */
  test("changes only ASCII spaces", async () => {
    await assertProperty(
      "changes only ASCII spaces",
      fc.property(noisyLine, (input) => {
        const folded = collapseSpacedLetters(input);
        expect(nonSpace(folded)).toBe(nonSpace(input));
        expect(folded.match(/ {2,}/gu)?.length ?? 0).toBeLessThanOrEqual(
          input.match(/ {2,}/gu)?.length ?? 0,
        );
      }),
      { numRuns: 500, seed: propertySeed() },
    );
  });

  /** Only spaces are ever removed, so the result can never grow. */
  test("never grows the text", async () => {
    await assertProperty(
      "never grows the text",
      fc.property(noisyLine, (input) => {
        expect(collapseSpacedLetters(input).length).toBeLessThanOrEqual(
          input.length,
        );
      }),
      { numRuns: 500, seed: propertySeed() },
    );
  });

  /**
   * Regression for the defect this file was written to catch: the
   * function collapsed more on its second application than on its first,
   * so index-time and query-time normalization of the same text
   * disagreed. Fixed by applying the collapse to a fixpoint.
   */
  test("is idempotent", async () => {
    await assertProperty(
      "is idempotent",
      fc.property(noisyLine, (input) => {
        const once = collapseSpacedLetters(input);

        expect(collapseSpacedLetters(once)).toBe(once);
      }),
      { numRuns: 500, seed: propertySeed() },
    );
  });

  /**
   * The same guarantee stated from the other side: text already in normal
   * form is returned untouched. This is what lets a caller normalize
   * defensively without risking a second, different collapse.
   */
  test("is the identity on text already in normal form", async () => {
    await assertProperty(
      "is the identity on text already in normal form",
      fc.property(noisyLine, (input) => {
        const normalized = collapseSpacedLetters(input);

        expect(collapseSpacedLetters(normalized)).toBe(normalized);
      }),
      { numRuns: 500, seed: propertySeed() },
    );
  });

  test.each(["w  i  m  i  e  n  i  u", "v  m  e  n  e", "a  b  c  d"])(
    "reads uniform tracking like single spaces in %s",
    (printed) =>
      expect(collapseSpacedLetters(printed)).toBe(
        collapseSpacedLetters(printed.replaceAll("  ", " ")),
      ),
  );

  test("words tracked at two spaces keep the three between them", async () => {
    await assertProperty(
      "words tracked at two spaces keep the three between them",
      fc.property(
        fc.array(fc.constantFrom(...WHOLE_WORDS), {
          minLength: 2,
          maxLength: 5,
        }),
        (line) => {
          const long = line.filter((word) => Array.from(word).length >= 4);
          fc.pre(long.length >= 2);
          const printed = long
            .map((word) => Array.from(word).join("  "))
            .join("   ");
          expect(collapseSpacedLetters(printed)).toBe(long.join(" "));
        },
      ),
    );
  });

  test("folding never erases a wide boundary between letters", async () => {
    const line = (...gaps: string[]) =>
      fc.array(fc.tuple(letter, fc.constantFrom(...gaps)), {
        minLength: 3,
        maxLength: 35,
      });
    await assertProperty(
      "folding never erases a wide boundary between letters",
      fc.property(
        line(" ", "  ", "   "),
        // With three widths a joined pair can leave an even wider stretch for
        // the next pass, so the whole fold is checked over two.
        fc.oneof(line(" ", "  "), line(" ", "   ")),
        (mixed, tracked) => {
          const onePass = printedPairs(mixed);
          const passed = boundariesOf(collapseLetterSpacing(onePass));
          for (const [i, [, gap]] of mixed.entries()) {
            if (gap.length > 1) {
              expect(passed.has(i + 1)).toBe(true);
            }
          }

          const input = printedPairs(tracked);
          const once = collapseSpacedLetters(input);
          expect(collapseSpacedLetters(once)).toBe(once);
          const gaps = tracked.map(([, gap]) => gap.length);
          const kept = boundariesOf(once);
          for (const [i, gap] of gaps.entries()) {
            if (gap > trackingAt(gaps, i)) {
              expect(kept.has(i + 1)).toBe(true);
            }
          }
        },
      ),
    );
  });

  /**
   * Guard against the tempting wrong fix. Widening the pattern's letter
   * separator to `+` also makes one pass settle, and merges the whole
   * verdict into one word: a single space separates the letters of an
   * emphasized word, a wider gap separates two of them. If this ever
   * reads "Žalobasezamítá", that distinction has been lost.
   *
   * "s e" between two spaced words is one of them: wide gaps set it apart
   * inside the spaced phrase (see `collapseLetterSpacing`).
   */
  test("keeps letter-spaced words apart when the word gap is wider", () => {
    expect(collapseSpacedLetters("Ž a l o b a  s e  z a m í t á")).toBe(
      "Žaloba se zamítá",
    );
    expect(collapseSpacedLetters("Ž a l o b a  z a m í t á")).toBe(
      "Žaloba zamítá",
    );
  });
});

test("initials in ordinary prose keep their boundaries", async () => {
  await assertProperty(
    "initials in ordinary prose keep their boundaries",
    fc.property(
      // A longer row of capitals in prose reads as a word, as published.
      fc.array(letter, { minLength: 2, maxLength: 5 }),
      fc.constantFrom("", ".", ","),
      (letters, mark) => {
        const text = `Osoby ${letters.join(" ").toUpperCase()}${mark} podpisują umowę.`;
        expect(collapseSpacedLetters(text)).toBe(text);
      },
    ),
  );
});

test("wide gaps delimit a spaced word in prose", async () => {
  await assertProperty(
    "wide gaps delimit a spaced word in prose",
    fc.property(
      collapsibleWord,
      fc.constantFrom(...Object.values(WORD_GAPS)),
      (word, gap) => {
        const printed = `Before${gap}${letterSpace(word, gap)}${gap}after`;
        expect(words(collapseSpacedLetters(printed))).toEqual([
          "Before",
          word,
          "after",
        ]);
      },
    ),
  );
});

test("evidence retains a complete typographic join or the printed run", async () => {
  await assertProperty(
    "evidence retains a complete typographic join or the printed run",
    fc.property(
      fc.oneof(collapsibleWord, fc.constantFrom(...WHOLE_WORDS)),
      fc.constantFrom("", "Text ", "Uvádza, ", "„", "«", "\n"),
      fc.constantFrom("", " text", " m“", "“", ".", " .", "\n"),
      (word, before, after) => {
        const input = before + Array.from(word).join(" ") + after;
        const published = publishedSpacing(input);
        for (const fold of [
          collapseLetterSpacing,
          collapseSpacedLetters,
          collapsePrintedSpacing,
        ]) {
          const result = fold(input);
          expect([input, published]).toContain(result);
          if (before === "„" || before === "«" || after.endsWith("“")) {
            expect(result).toBe(input);
          }
        }
      },
    ),
  );
});

test("printed projection and search read the same words", async () => {
  await assertProperty(
    "printed projection and search read the same words",
    fc.property(noisyLine, (input) => {
      expect(words(collapsePrintedSpacing(input))).toEqual(
        words(collapseSpacedLetters(input)),
      );
    }),
  );
});

test("a chunk witness cannot cut into a longer run", async () => {
  await assertProperty(
    "a chunk witness cannot cut into a longer run",
    fc.property(collapsibleWord, letter, (word, ending) => {
      const printed = [
        word.slice(0, 2),
        ...Array.from(word.slice(2)),
        ending,
      ].join(" ");
      const options = { spacedWords: new Set([word]) };
      expect(collapseLetterSpacing(printed, options)).toBe(printed);
    }),
  );
});

test("single lower-case words in prose retain the published join", async () => {
  await assertProperty(
    "single lower-case words in prose retain the published join",
    fc.property(
      fc.oneof(
        fc.array(letter, { minLength: 4, maxLength: 30 }),
        fc
          .tuple(
            fc.array(letter, { maxLength: 3 }),
            fc.constantFrom(...WHOLE_WORDS),
            fc.array(letter, { minLength: 1, maxLength: 3 }),
          )
          .map(([prefix, piece, ending]) => [
            ...prefix,
            ...Array.from(piece),
            ...ending,
          ]),
      ),
      (letters) => {
        const word = letters.join("");
        // Only what the rule itself calls several words may differ. The
        // fixture vocabulary bounds how many ordinary words that is.
        fc.pre(!readsAsSeveralWords(word, false));
        // Four letters without a vowel, or two list points in order.
        fc.pre(word.length > 4 || /[aeiouy]/u.test(word.normalize("NFD")));
        fc.pre(!/^[a-h]i[a-h][iwz]$/u.test(word));
        // Four letters in alphabetical order, or two function words.
        fc.pre(!"abcdefghijklmnopqrstuvwxyz".includes(word));
        fc.pre(!/^(?:(?:je|sa|se|sú|to|že)){2}$/u.test(word));
        // List points rising from a to h, one conjunction between them or none.
        const points = word.replaceAll("i", "");
        fc.pre(
          points.length < 3 ||
            !/^[a-h]+$/u.test(points) ||
            [...new Set(points)].toSorted().join("") !== points,
        );
        // A row of one-letter words, which the published reading keeps too.
        fc.pre(!/^[ai]+[aikosuvwz]$/u.test(word));
        const printed = `Text ${letters.join(" ")} text`;
        expect(collapseSpacedLetters(printed)).toBe(publishedSpacing(printed));
        expect(
          collapseSpacedLetters(`Text  s a dnes ${letters.join(" ")} text`),
        ).toBe(`Text sa dnes ${word} text`);
      },
    ),
  );
});

test("two court words without their gap never become one", async () => {
  const word = fc.constantFrom(...WHOLE_WORDS);
  await assertProperty(
    "two court words without their gap never become one",
    fc.property(word, word, (first, second) => {
      const printed = Array.from(first + second).join(" ");
      expect(collapseSpacedLetters(printed)).toBe(printed);
      expect(collapseSpacedLetters(`Text ${printed} text`)).toBe(
        `Text ${printed} text`,
      );
    }),
  );
});

test("the published reading is the rule pages were stored with", async () => {
  const tracked = fc
    .tuple(
      fc.array(letter, { minLength: 2, maxLength: 12 }),
      fc.constantFrom(" ", "  ", NBSP),
    )
    .map(([letters, gap]) => letters.join(gap));
  const line = fc
    .array(
      fc.oneof(noisyLine, tracked, fc.constantFrom("Text", "s e", "A B", "\n")),
      { maxLength: 6 },
    )
    .chain((parts) => fc.constantFrom(" ", "  ").map((gap) => parts.join(gap)));
  await assertProperty(
    "the published reading is the rule pages were stored with",
    fc.property(line, (text) => {
      expect(collapseSpacedLetters(text, "published")).toBe(
        publishedSpacing(text),
      );
    }),
    { numRuns: 1000, seed: propertySeed() },
  );
});

/** The points of a list in order (`abc`, `bdf`), which spell no word. */
const isRising = (word: string): boolean =>
  /^[a-h]{3}$/u.test(word) &&
  Array.from(word).every((point, index) => point > (word[index - 1] ?? ""));

test("a short word the published reading has whole stays whole", async () => {
  const gap = fc.constantFrom(" ", "  ", "   ");
  await assertProperty(
    "a short word the published reading has whole stays whole",
    fc.property(
      fc.array(letter, { minLength: 2, maxLength: 3 }),
      fc.constantFrom(...WHOLE_WORDS),
      fc.array(fc.constantFrom("voči", "žalovanému", "mu", "dnes"), {
        maxLength: 5,
      }),
      gap,
      gap,
      (letters, long, between, left, right) => {
        const word = letters.join("");
        // Letters without a vowel and the labels of points spell no word.
        fc.pre(/[aeiouy]/u.test(word.normalize("NFD")));
        fc.pre(!["ab", "aib", "bic", "cid"].includes(word) && !isRising(word));
        const printed = `Text${left}${letters.join(" ")}${right}${between.join(
          " ",
        )}  ${Array.from(long).join(" ")}  text`;
        fc.pre(words(publishedSpacing(printed)).includes(word));
        expect(words(collapseSpacedLetters(printed))).toContain(word);
      },
    ),
  );
});
