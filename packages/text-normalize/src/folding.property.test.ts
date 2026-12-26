/**
 * Properties of the fold family: the normalizers that build search match
 * keys.
 *
 * Each is a many-to-one map from written text to a comparison key, and
 * each is applied on both sides of a comparison — once over indexed
 * text, once over a query — so the invariants that matter are stability
 * (folding twice changes nothing) and agreement between a fold and its
 * offset-carrying twin. An offset map that disagrees with its own text
 * misplaces every highlight after the first divergence.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertySeed } from "@stll/property-testing";

import { applyArabicFolds, applyArabicFoldsWithOffsets } from "./arabic.js";
import { foldToAscii } from "./ascii-fold.js";
import { stripDiacritics, stripDiacriticsForSlug } from "./diacritics.js";
import { arabicNormalize } from "./normalize.js";
import {
  findSearchMatchRanges,
  foldSearchMatchText,
  foldSearchMatchTextWithOffsets,
} from "./search-match.js";
import { slugify } from "./slug.js";

// Seeded in PR CI so a counterexample is reproducible from the log, and
// unseeded under the nightly sweep so it explores new inputs. See
// propertySeed in @stll/property-testing.

/**
 * Characters from every script and shape these folds claim to handle:
 * Latin with diacritics, Latin letters with no decomposition (ł, ø, ß),
 * compatibility ligatures, dotted and dotless i, Greek final sigma,
 * Arabic with tashkeel, and Arabic-Indic digits.
 */
const SCRIPT_CHARACTERS = "abzAZáčěŘšůžłøđßæœﬁﬂİıΣσςΟمحمدًٌَُّْ٠١٢٣0123".split(
  "",
);

/** No-break space: a word gap that survives HTML whitespace collapsing. */
const NBSP = String.fromCodePoint(0x00_a0);

/** Arabic tatweel, a pure elongation joiner the folds strip. */
const TATWEEL = String.fromCodePoint(0x06_40);

const SEPARATORS = [" ", "  ", "\n", "\t", NBSP, TATWEEL];

const ORIGINAL_CHARACTERS = [...SCRIPT_CHARACTERS, ...SEPARATORS];
const CHARACTERS = [
  ...ORIGINAL_CHARACTERS,
  "\u0301",
  "\u030c",
  "\u0327",
  "\u200d",
  "𝔄",
  "𐐀",
  "😀",
  "𐐨",
];

const text = fc
  .array(fc.constantFrom(...CHARACTERS), { maxLength: 24 })
  .map((parts) => parts.join(""));

// Extending this alphabet is out of scope pending SQL parity.
const sqlMirrorText = fc
  .array(fc.constantFrom(...ORIGINAL_CHARACTERS), { maxLength: 24 })
  .map((parts) => parts.join(""));

const FOLDS = {
  foldToAscii,
  stripDiacritics,
  stripDiacriticsForSlug,
  arabicNormalize,
  applyArabicFolds,
  foldSearchMatchText,
} as const satisfies Record<string, (value: string) => string>;

describe("fold family (properties)", () => {
  /**
   * A match key is stable: folding an already-folded string changes
   * nothing. Without this the index side and the query side of a
   * comparison can disagree purely over how many times each was folded.
   */
  for (const [name, fold] of Object.entries(FOLDS)) {
    describe(name, () => {
      test("is idempotent", async () => {
        await assertProperty(
          "is idempotent",
          fc.property(
            fold === arabicNormalize ? sqlMirrorText : text,
            (value) => {
              const once = fold(value);

              expect(fold(once)).toBe(once);
            },
          ),
          { numRuns: 400, seed: propertySeed() },
        );
      });
    });
  }

  /** Folding never invents characters out of an empty string. */
  test("every fold maps the empty string to itself", () => {
    for (const fold of Object.values(FOLDS)) {
      expect(fold("")).toBe("");
    }
  });
});

describe("offset-carrying folds (properties)", () => {
  /**
   * The contract that actually holds, and the one the callers rely on:
   * the two variants agree once the input is NFKC-normalized.
   *
   * They sit on opposite sides of one comparison in the API's search
   * highlighter — the source through the offset variant to keep its
   * positions, each candidate through the plain one — and both arrive
   * already NFKC-normalized, the source via
   * `normalizeSourceWithMappings` and the candidate via
   * `arabicNormalize`. A disagreement in that state would paint a
   * highlight over the wrong word.
   */
  test("the variants agree on NFKC-normalized input", async () => {
    await assertProperty(
      "the variants agree on NFKC-normalized input",
      fc.property(text, (value) => {
        const normalized = value.normalize("NFKC");

        expect(applyArabicFoldsWithOffsets(normalized).text).toBe(
          applyArabicFolds(normalized),
        );
      }),
      { numRuns: 400, seed: propertySeed() },
    );
  });

  /**
   * The asymmetry on raw input is deliberate, not a defect, and is
   * pinned here so it is not "fixed" into agreement later.
   *
   * The offset variant normalizes NFKC per character because it is fed
   * raw document text: Arabic PDFs carry presentation forms and
   * ligatures that have to expand to canonical letters to be searchable,
   * and per-character expansion is what keeps each output unit pointing
   * at the one source character it came from. The plain variant folds
   * only, leaving normalization to `arabicNormalize`.
   *
   * Aligning them by dropping that normalization breaks the offset
   * variant's whole purpose — see the presentation-form and ligature
   * cases in arabic.test.ts.
   */
  test("only the offset variant normalizes raw compatibility characters", () => {
    expect(applyArabicFolds("ﬁ")).toBe("ﬁ");
    expect(applyArabicFoldsWithOffsets("ﬁ").text).toBe("fi");
    expect(arabicNormalize("ﬁ")).toBe("fi");
  });

  test("foldSearchMatchTextWithOffsets agrees with foldSearchMatchText", async () => {
    await assertProperty(
      "foldSearchMatchTextWithOffsets agrees with foldSearchMatchText",
      fc.property(text, (value) => {
        expect(foldSearchMatchTextWithOffsets(value).text).toBe(
          foldSearchMatchText(value),
        );
      }),
      { numRuns: 400, seed: propertySeed() },
    );
  });

  /**
   * Every folded character maps back to a real, forward-ordered slice of
   * the original. A range running backwards or past the end of the input
   * is an anchor that cannot be rendered.
   */
  test("folded offsets stay inside the original and never run backwards", async () => {
    await assertProperty(
      "folded offsets stay inside the original and never run backwards",
      fc.property(text, (value) => {
        const { text: folded, originalRanges } =
          foldSearchMatchTextWithOffsets(value);

        expect(originalRanges).toHaveLength(folded.length);
        let previousStart = 0;
        let previousEnd = 0;
        for (const { start, end } of originalRanges) {
          expect(start).toBeGreaterThanOrEqual(previousStart);
          expect(end).toBeGreaterThan(start);
          expect(end).toBeGreaterThanOrEqual(previousEnd);
          expect(end).toBeLessThanOrEqual(value.length);
          previousStart = start;
          previousEnd = end;
        }
      }),
      { numRuns: 400, seed: propertySeed() },
    );
  });
});

describe("findSearchMatchRanges (properties)", () => {
  /**
   * Every reported range is a real occurrence: folding the slice it
   * points at yields the folded query. This is the property that keeps a
   * highlight on the text that actually matched, across a fold that
   * changes string length (`ß` to `ss`, `ﬁ` to `fi`).
   */
  test("every reported range folds to the query", async () => {
    await assertProperty(
      "every reported range folds to the query",
      fc.property(text, text, (content, query) => {
        // Mirror the trim the function applies to its own query, or the
        // needle looked for is not the one it searched with.
        const folded = foldSearchMatchText(query.trim());
        fc.pre(folded.length > 0);

        for (const { start, end } of findSearchMatchRanges(content, query)) {
          expect(foldSearchMatchText(content.slice(start, end))).toContain(
            folded,
          );
        }
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  /** Ranges are ordered and never overlap, so highlights cannot nest. */
  test("reported ranges are ordered and disjoint", async () => {
    await assertProperty(
      "reported ranges are ordered and disjoint",
      fc.property(text, text, (content, query) => {
        const ranges = findSearchMatchRanges(content, query);

        let previousEnd = 0;
        for (const { start, end } of ranges) {
          expect(start).toBeGreaterThanOrEqual(previousEnd);
          expect(end).toBeGreaterThan(start);
          previousEnd = end;
        }
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  /** A blank query matches nothing rather than everything. */
  test("a whitespace-only query reports no ranges", async () => {
    await assertProperty(
      "a whitespace-only query reports no ranges",
      fc.property(
        text,
        fc.constantFrom("", " ", "   ", "\n"),
        (content, query) => {
          expect(findSearchMatchRanges(content, query)).toEqual([]);
        },
      ),
      { numRuns: 200, seed: propertySeed() },
    );
  });
});

describe("slug keys (properties)", () => {
  test("are stable under repeated normalization within the budget", async () => {
    await assertProperty(
      "are stable under repeated normalization within the budget",
      fc.property(
        text,
        fc.constantFrom("ascii", "unicode"),
        fc.constantFrom("-", "_"),
        fc.integer({ min: 1, max: 48 }),
        (value, charset, separator, maxLength) => {
          const options = { charset, separator, maxLength, fallback: "x" };
          const once = slugify(value, options);
          expect(slugify(once, options)).toBe(once);
          expect(once.length).toBeLessThanOrEqual(maxLength);
          expect(once).toMatch(
            charset === "ascii" ? /^[a-z0-9_-]+$/u : /^[\p{L}\p{N}_-]+$/u,
          );
          expect(once.startsWith(separator)).toBe(false);
          expect(once.endsWith(separator)).toBe(false);
          expect(once.includes(separator.repeat(2))).toBe(false);
        },
      ),
      { numRuns: 100, seed: propertySeed() },
    );
  });
});

describe("search projection (properties)", () => {
  test("finds generated needles and maps every occurrence to source content", async () => {
    await assertProperty(
      "finds generated needles and maps every occurrence to source content",
      fc.property(
        text,
        fc.nat(),
        fc.integer({ min: 1, max: 6 }),
        (content, offset, width) => {
          const folded = foldSearchMatchTextWithOffsets(content);
          fc.pre(folded.text.trim().length > 0);
          const characters = Array.from(folded.text);
          const start = offset % characters.length;
          const query = characters
            .slice(start, start + width)
            .join("")
            .trim();
          fc.pre(query.length > 0);
          const ranges = findSearchMatchRanges(folded, query);
          expect(ranges.length).toBeGreaterThan(0);
          expect(findSearchMatchRanges(content, query)).toEqual(ranges);
          let previousEnd = 0;
          for (const range of ranges) {
            expect(range.start).toBeGreaterThanOrEqual(previousEnd);
            expect(range.end).toBeGreaterThan(range.start);
            expect(range.end).toBeLessThanOrEqual(content.length);
            expect(
              foldSearchMatchText(content.slice(range.start, range.end)),
            ).toContain(query);
            previousEnd = range.end;
          }
          for (const maxMatches of [0, 1, 2, ranges.length]) {
            expect(
              findSearchMatchRanges(folded, query, { maxMatches }),
            ).toEqual(ranges.slice(0, maxMatches));
          }
        },
      ),
      { numRuns: 100, seed: propertySeed() },
    );
  });

  test("keeps ranges bounded for incomplete UTF-16 needles", async () => {
    await assertProperty(
      "keeps ranges bounded for incomplete UTF-16 needles",
      fc.property(
        text,
        fc.integer({ min: 0xd8_00, max: 0xdf_ff }),
        (content, unit) => {
          const query = String.fromCodePoint(unit);
          let previousEnd = 0;
          for (const { start, end } of findSearchMatchRanges(content, query)) {
            expect(start).toBeGreaterThanOrEqual(previousEnd);
            expect(end).toBeGreaterThan(start);
            expect(end).toBeLessThanOrEqual(content.length);
            previousEnd = end;
          }
        },
      ),
      { numRuns: 100, seed: propertySeed() },
    );
  });
});
