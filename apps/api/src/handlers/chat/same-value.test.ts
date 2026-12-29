import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS } from "@stll/api-contract/chat-docx-suggestions";
import { createReviewerBridge, executeFolioToolCall } from "@stll/folio-agents";
import {
  FolioDocxReviewer,
  isFolioAIContentBlock,
} from "@stll/folio-core/server";
import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  inSmallLetters,
  readingsOf,
  readTextOf,
  sharedSpellingOf,
  spelledRangesIn,
  SPELLING_DIFFERENCES,
  valueKey,
  valueSpellingsOf,
} from "@/api/handlers/chat/same-value";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

const foundIn = (text: string, ...values: string[]): string[] => {
  const spellings = valueSpellingsOf(values);
  return spellings === undefined
    ? []
    : spelledRangesIn(readingsOf(text), spellings).map(({ end, start }) =>
        text.slice(start, end),
      );
};

const COMPANY = "Harbourline s.r.o.";
const NO_BREAK_SPACES = ["\u00A0", "\u2007", "\u202F"] as const;

/** Pieces of a text in which every difference may stand at any place. */
const piece = fc.constantFrom(
  ...["a", "Á", "č", "Ł", "ß", "İ", "Σ", "ς", "'", "-", ".", "1", " "],
  "a\u0301",
  "\u2019",
  "\u2011",
  "\u00A0",
  "\u2009",
  "\t",
  "\n",
  "\r\n",
  "\u00AD",
  "\u200B",
  "\uFEFF",
  "\u0301",
  "\u1112\u1161\u11AB",
  "\u1112",
  "\u1161",
  "\u11AB",
  "\uD558",
  "Harbourline",
  "HARBOURLINE",
  "s.r.o.",
);
const passage = fc
  .array(piece, { maxLength: 24 })
  .map((pieces) => pieces.join(""));

describe("a value", () => {
  for (const { example, name, placeholder } of SPELLING_DIFFERENCES) {
    test(`is the same in both spellings: ${name}`, () => {
      const [plain, other] = example;

      expect(other).not.toBe(plain);
      expect(valueKey(other)).toBe(valueKey(plain));
      expect(foundIn(`x ${other} y`, plain)).toEqual([other]);
      expect(foundIn(`x ${plain} y`, other)).toEqual([plain]);
      expect(sharedSpellingOf(other) === sharedSpellingOf(plain)).toBe(
        placeholder === "shared",
      );
    });
  }

  test("is another one with other digits, letters, dashes or a blank line", () => {
    for (const [value, other] of [
      ["1000 Kč", "1 000 Kč"],
      ["Vrbický", "Vrbicky"],
      ["Vrbický-Ryšánek", "Vrbický–Ryšánek"],
      ["Harbourline s.r.o.", "Harbourline\n\ns.r.o."],
      ["Harbourline s.r.o.", "Harbourline \r\n \r\ns.r.o."],
      ["m²", "m2"],
      ["Harbourline", "H a r b o u r l i n e"],
    ] as const) {
      expect(valueKey(value)).not.toBe(valueKey(other));
      expect(foundIn(other, value)).toEqual([]);
    }
  });

  test("is read by these rules", () => {
    expect(foundIn("Vrbický\u2011Ryšánek", "Vrbický-Ryšánek")).toEqual([
      "Vrbický\u2011Ryšánek",
    ]);
    expect(foundIn("O\u2019Connor", "O'Connor")).toEqual(["O\u2019Connor"]);
    expect(foundIn("Νίκοσ", "Νίκος")).toEqual(["Νίκοσ"]);
    expect(valueKey("Νίκος")).toBe("νίκοσ");
    for (const space of NO_BREAK_SPACES) {
      expect(sharedSpellingOf(`s.${space}r.`)).toBe("s. r.");
    }
  });

  test("with another mark is another one", () => {
    expect(foundIn("KA\u0130", "KAI")).toEqual([]);
    expect(foundIn("VRBICKY\u0301", "Vrbicky")).toEqual([]);
  });

  test("is found where what takes no width parts it from a word", () => {
    expect(foundIn("smlouvy\u200BHARBOURLINE S.R.O.", COMPANY)).toEqual([
      "HARBOURLINE S.R.O.",
    ]);
    expect(foundIn("smlouvy\u00ADVrbicky\u0301", "Vrbický")).toEqual([
      "Vrbicky\u0301",
    ]);
  });

  test("is found in capitals and over a line, not inside a word", () => {
    expect(foundIn("HARBOURLINE S.R.O. dodá", COMPANY)).toEqual([
      "HARBOURLINE S.R.O.",
    ]);
    expect(foundIn("Dodá Harbourline\r\ns.r.o. dnes", COMPANY)).toEqual([
      "Harbourline\r\ns.r.o.",
    ]);
    expect(foundIn("HARBOURLINES", "Harbourline")).toEqual([]);
    expect(foundIn("Harbour\u00ADlines", "Harbourline")).toEqual([]);
  });

  test("that starts with a capital is not found starting small", () => {
    expect(foundIn("nejvyšší soud", "Nejvyšší")).toEqual([]);
    expect(foundIn("NEJVYŠŠÍ SOUD", "Nejvyšší")).toEqual(["NEJVYŠŠÍ"]);
    expect(foundIn("Nejvyšší soud", "nejvyšší")).toEqual(["Nejvyšší"]);
    expect(
      foundIn("info@harbourline.example", "Info@Harbourline.example"),
    ).toEqual(["info@harbourline.example"]);
    expect(
      foundIn(
        "3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d",
        "3F2B8C1E-9A4D-4C7B-8E21-5D6F7A8B9C0D",
      ),
    ).toEqual(["3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d"]);
  });

  test("is found whole where a shorter one is written in it", () => {
    expect(foundIn("Dodá Harbourline\ns.r.o.", "Harbourline", COMPANY)).toEqual(
      ["Harbourline\ns.r.o."],
    );
  });

  test("is found where it shares a word with another", () => {
    expect(
      foundIn(
        "Dodá HARBOURLINE\u200BS.R.O. A SYNOVÉ dnes",
        COMPANY,
        "s.r.o. a synové",
      ),
    ).toEqual(["HARBOURLINE\u200BS.R.O. A SYNOVÉ"]);
    expect(
      foundIn("von HOLLENSTEINER", "Von Hollensteiner", "Hollensteiner"),
    ).toEqual(["HOLLENSTEINER"]);
  });

  test("is parted by what takes no width, but no letter from its mark", () => {
    expect(foundIn("VRBICKY\u00AD\u0301", "Vrbicky")).toEqual([]);
    expect(foundIn("VRBICKY\u00AD\u0301", "Vrbický")).toEqual([
      "VRBICKY\u00AD\u0301",
    ]);
    // No letter is composed of these two, nor of a syllable and a mark.
    expect(foundIn("VRBICKX\u200B\u0301", "Vrbickx")).toEqual([]);
    const marked = `${normalizeUnicode("김철", "NFD")}\u200B\u0301`;
    expect(readingsOf(marked).readings.map(({ text }) => text)).toEqual([
      "김철\u0301",
      "김철\u0301",
    ]);
    const syllables = normalizeUnicode("김\u200B철수", "NFD");
    expect(foundIn(syllables, "김")).toEqual([normalizeUnicode("김", "NFD")]);
    expect(foundIn(syllables, "김철수")).toEqual([syllables]);
  });

  test("is found in small letters where a longer one is not", () => {
    expect(
      foundIn(
        "von\u00A0Hollensteiner s.r.o.",
        "von Hollensteiner",
        "Von Hollensteiner s.r.o.",
      ),
    ).toEqual(["von\u00A0Hollensteiner"]);
    expect(foundIn("1\u00A02 synové", "1 2", "1 2 Synové")).toEqual([
      "1\u00A02",
    ]);
  });

  test("is found whichever other values are known", async () => {
    const words = ["von", "Hollensteiner", "Harbourline", "s.r.o.", "a", "12"];
    const written = [
      (word: string) => word,
      (word: string) => word.toLowerCase(),
      (word: string) => word.toUpperCase(),
      (word: string) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`,
    ] as const;
    const word = fc
      .tuple(fc.constantFrom(...words), fc.constantFrom(...written))
      .map(([plain, write]) => write(plain));
    const part = fc.tuple(
      fc.nat({ max: 5 }),
      fc.integer({ max: 3, min: 1 }),
      fc.constantFrom(...written),
    );
    const gap = fc.constantFrom(" ", "\u00A0", "  ", "\u200B");
    await assertProperty(
      "is found whichever other values are known",
      fc.property(
        fc.array(fc.tuple(word, gap), { maxLength: 6, minLength: 1 }),
        fc.array(part, { maxLength: 4, minLength: 2 }),
        (parts, slices) => {
          const text = parts.flat().join("");
          const values = slices.map(([from, count, write]) =>
            write(
              parts
                .slice(from % parts.length)
                .slice(0, count)
                .map(([plain]) => plain)
                .join(" "),
            ),
          );
          const rangesOf = (known: readonly string[]) => {
            const spellings = valueSpellingsOf(known);
            return spellings === undefined
              ? []
              : spelledRangesIn(readingsOf(text), spellings);
          };
          const all = rangesOf(values);

          for (const range of values.flatMap((value) => rangesOf([value]))) {
            expect(
              all.some(
                ({ end, start }) => start <= range.start && range.end <= end,
              ),
            ).toBe(true);
          }
        },
      ),
    );
  });

  test("is found whole, whichever values it shares its words with", async () => {
    const words = ["Harbourline", "Vrbický", "Ryšánek", "O'Connor", "s.r.o."];
    const part = fc.tuple(fc.nat({ max: 5 }), fc.integer({ max: 3, min: 1 }));
    await assertProperty(
      "is found whole, whichever values it shares its words with",
      fc.property(
        fc.array(fc.constantFrom(...words), { maxLength: 6, minLength: 2 }),
        fc.array(part, { maxLength: 4, minLength: 1 }),
        fc.constantFrom(" ", "\u00A0", "  ", "\n", "\u200B"),
        (written, parts, gap) => {
          const values = parts.map(([from, count]) =>
            written
              .slice(from % written.length)
              .slice(0, count)
              .join(" "),
          );
          const found = foundIn(written.join(gap).toUpperCase(), ...values);

          for (const value of values) {
            const key = valueKey(value);
            expect(
              found.some((one) =>
                readingsOf(one).readings.some((reading) =>
                  inSmallLetters(reading.text).includes(key),
                ),
              ),
            ).toBe(true);
          }
        },
      ),
    );
  });
});

describe("a text", () => {
  test("takes time in step with a run of what takes no width", () => {
    const leastTimeOf = (text: string) =>
      Math.min(
        ...Array.from({ length: 5 }, () => {
          const started = process.cpuUsage();
          readingsOf(text);
          const { system, user } = process.cpuUsage(started);
          return system + user;
        }),
      );
    for (const [before, after] of [
      ["a", "\u0301"],
      ["x", "\u0301"],
      ["a\u0301", "b"],
      ["\u1112\u1161", "\u0301"],
      ["\u1112\u1161", "\u11AB"],
    ] as const) {
      const textOf = (length: number) =>
        `${before}${"\u200B".repeat(length)}${after}`;
      // Eight times the text: some eight times the time, not sixty-four.
      const short = leastTimeOf(textOf(50_000));
      expect(leastTimeOf(textOf(400_000))).toBeLessThan(short * 30);
    }
  });

  test("is read as a value is", async () => {
    await assertProperty(
      "is read as a value is",
      fc.property(passage, (text) => {
        expect(inSmallLetters(readTextOf(text).text)).toBe(valueKey(text));
        expect(valueKey(valueKey(text))).toBe(valueKey(text));
        expect(readTextOf(text).text).toHaveLength(valueKey(text).length);
        expect(valueKey(normalizeUnicode(text, "NFD"))).toBe(valueKey(text));
      }),
    );
  });

  test("holds a value where it writes its key", async () => {
    // A mark is found with the character it stands on.
    const opens = (read: string, key: string) =>
      read.startsWith(key) ||
      (/^\p{M}/u.test(key) && read.replace(/^./su, "").startsWith(key));
    await assertProperty(
      "holds a value where it writes its key",
      fc.property(
        passage,
        fc.uniqueArray(passage, { maxLength: 4, minLength: 1 }),
        (text, values) => {
          const keys = values.map(valueKey).filter((key) => key !== "");
          for (const found of foundIn(text, ...values)) {
            // Finds that overlap are one, so a key opens it and a key ends it.
            const read = readingsOf(found).readings.map((reading) =>
              inSmallLetters(reading.text),
            );
            const isWritten = values.includes(found);
            expect(
              isWritten ||
                keys.some((key) => read.some((one) => opens(one, key))),
            ).toBe(true);
            expect(
              isWritten ||
                keys.some((key) => read.some((one) => one.endsWith(key))),
            ).toBe(true);
          }
        },
      ),
      {
        examples: [
          ["\u1112\u1161\u11AB\u2019\u0301", ["\u0301", ""]],
          ["a\u00AD\u0301", ["a"]],
        ],
      },
    );
  });

  test("holds every value written as it is", async () => {
    await assertProperty(
      "holds every value written as it is",
      fc.property(passage, passage, passage, (before, value, after) => {
        fc.pre(/^[\p{L}\p{N}].*[\p{L}\p{N}]$/su.test(value));
        const text = `${before} ${value} ${after}`;
        const spellings = valueSpellingsOf([value]);
        const start = before.length + 1;

        expect(
          spellings !== undefined &&
            spelledRangesIn(readingsOf(text), spellings).some(
              (range) =>
                range.start <= start && start + value.length <= range.end,
            ),
        ).toBe(true);
      }),
    );
  });
});

/** Whether an edit that names `find` changes a document that writes
 *  `written`. */
const editFinds = async (written: string, find: string): Promise<boolean> => {
  const runs = `Strana ${written} platí.`
    .replaceAll("\t", '</w:t><w:tab/><w:t xml:space="preserve">')
    .replaceAll("\n", '</w:t><w:br/><w:t xml:space="preserve">');
  const docx = await minimalDocx(
    `<w:p><w:r><w:t xml:space="preserve">${runs}</w:t></w:r></w:p>`,
  );
  const reviewer = await FolioDocxReviewer.fromBuffer(
    new Uint8Array(docx).buffer,
  );
  const block =
    reviewer.snapshot().blocks.find(isFolioAIContentBlock) ??
    panic("The document has no block");
  expect(block.text).toContain(written);
  const documentVersion = "fixture-version";
  const executed = executeFolioToolCall(
    "suggest_changes",
    {
      documentVersion,
      operations: [
        {
          blockId: block.id,
          find,
          id: "edit-1",
          replace: "Kupující",
          type: "replaceInBlock",
        },
      ],
    },
    createReviewerBridge(reviewer, {
      getDocumentVersion: () => documentVersion,
      mode: "direct",
    }),
    {
      suggestChanges: {
        ...DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS,
        documentVersion: { current: documentVersion },
      },
    },
  );
  return executed.ok
    ? executed.result.applied.length === 1
    : panic(`The edit was not read: ${executed.error}`);
};

// When an update of the editor finds one more, make its difference `shared`.
test("the spellings an edit finds by one another share a placeholder", async () => {
  const found: string[] = [];
  for (const { example, name } of SPELLING_DIFFERENCES) {
    const [plain, other] = example;
    // await-in-loop: one small document each.
    expect(await editFinds(plain, plain)).toBe(true);
    if (await editFinds(other, plain)) {
      found.push(name);
    }
  }
  for (const space of NO_BREAK_SPACES) {
    // await-in-loop: one small document each.
    expect(await editFinds(`a${space}b`, "a b")).toBe(true);
  }

  expect(found).toEqual(
    SPELLING_DIFFERENCES.flatMap(({ name, placeholder }) =>
      placeholder === "shared" ? [name] : [],
    ),
  );
});

test("a value is found among any number of others", () => {
  const values = Array.from(
    { length: 150_000 },
    (_, index) => `Harbourline Vrbický ${String(index + 1)}`,
  );
  const spellings = valueSpellingsOf(values);
  const text = "Smlouva: HARBOURLINE  VRBICKÝ 149999, podpis.";

  expect(
    spellings &&
      spelledRangesIn(readingsOf(text), spellings).map(({ end, start }) =>
        text.slice(start, end),
      ),
  ).toEqual(["HARBOURLINE  VRBICKÝ 149999"]);
});
