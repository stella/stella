import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  type CitationLanguage,
  citationLanguagesOf,
  DICTATION_CITATION_FORMS,
  writeCitations,
  writeDictationCitations,
} from "./citations";
import cases from "./citations.fixtures.json";
import RULES from "./citations.rules.json";

const NO_BREAK_SPACE = " ";

const LANGUAGES: readonly CitationLanguage[] = ["cs", "sk"];

// The desktop's pass (dictation_citations.rs) reads the same cases, so both
// write the same citations.
describe("writeCitations", () => {
  test("the shared cases are there", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  for (const { name, text, languages, expected } of cases) {
    test(name, () => {
      expect(writeCitations(text, citationLanguagesOf(languages))).toBe(
        expected,
      );
    });
  }
});

describe("citationLanguagesOf", () => {
  test("keeps the languages with rules, once each, from their tags", () => {
    expect(citationLanguagesOf(["sk-SK", "en", "cs", "sk"])).toEqual([
      "sk",
      "cs",
    ]);
    expect(citationLanguagesOf(["en-US", "de"])).toEqual([]);
  });
});

describe("writeDictationCitations", () => {
  test("as dictated leaves the text alone", () => {
    expect(
      writeDictationCitations({
        text: "paragraf dva",
        form: "as-dictated",
        tags: ["cs"],
      }),
    ).toBe("paragraf dva");
  });

  test("written writes it in the speaker's language", () => {
    expect(
      writeDictationCitations({
        text: "paragraf dva",
        form: "written",
        tags: ["cs-CZ"],
      }),
    ).toBe(`§${NO_BREAK_SPACE}2`);
  });

  test("the forms are the ones the rules file lists", () => {
    expect(RULES.forms).toEqual([...DICTATION_CITATION_FORMS]);
    expect(RULES.defaultForm).toBe("written");
  });
});

const unitWords = Object.values(RULES.languages).flatMap(({ units, act }) => [
  ...units.flatMap(({ spoken, written }) =>
    written === null ? spoken : [...spoken, written],
  ),
  ...act.spoken,
  act.written,
]);

const numberWords = Object.values(RULES.languages).flatMap(({ numbers }) => [
  ...Object.keys(numbers.units),
  ...Object.keys(numbers.teens),
  ...Object.keys(numbers.tens),
  ...numbers.hundreds,
  ...numbers.thousands,
]);

const otherWords = [
  "a",
  "b",
  "až",
  "nebo",
  "alebo",
  "lomeno",
  "lomené",
  "sbírky",
  "zbierky",
  "zákonů",
  "Sb.",
  "Z. z.",
  "zákon",
  "zákona",
  "podle",
  "tento",
  "stanoví",
  "smlouva",
  "věty",
  "první",
  "/",
  "a)",
  "2a",
  "89/2012",
];

const token = fc.oneof(
  fc.constantFrom(...unitWords, "§"),
  fc.constantFrom(...numberWords),
  fc.constantFrom(...otherWords),
  fc.nat({ max: 3000 }).map(String),
);

const separator = fc.constantFrom(
  " ",
  " ",
  " ",
  NO_BREAK_SPACE,
  ", ",
  ". ",
  "",
);

const dictated = fc
  .array(fc.tuple(token, separator), { maxLength: 24 })
  .map((pieces) => pieces.map(([word, gap]) => `${word}${gap}`).join(""));

const languages = fc.subarray([...LANGUAGES]);

/** Digit runs and one-letter words, in lower case, with how often each occurs. */
const keptTokens = (text: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const found of text.matchAll(
    /[0-9]+|(?<![\p{L}\p{N}])\p{L}(?![\p{L}\p{N}])/gu,
  )) {
    const word = found[0].toLowerCase();
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
};

describe("properties", () => {
  test("writing citations twice changes nothing more", () => {
    assertProperty(
      "writing citations twice changes nothing more",
      fc.property(dictated, languages, (text, chosen) => {
        const once = writeCitations(text, chosen);
        expect(writeCitations(once, chosen)).toBe(once);
      }),
    );
  });

  test("text without a citation word stays as it is", () => {
    const plain = fc
      .array(
        fc.tuple(
          fc.oneof(
            fc.constantFrom(...numberWords, "podle", "smlouva", "a", "b)", "/"),
            fc.nat({ max: 3000 }).map(String),
          ),
          separator,
        ),
        { maxLength: 24 },
      )
      .map((pieces) => pieces.map(([word, gap]) => `${word}${gap}`).join(""));
    assertProperty(
      "text without a citation word stays as it is",
      fc.property(plain, languages, (text, chosen) => {
        expect(writeCitations(text, chosen)).toBe(text);
      }),
    );
  });

  test("no digit or letter of the dictation is lost", () => {
    assertProperty(
      "no digit or letter of the dictation is lost",
      fc.property(dictated, languages, (text, chosen) => {
        const written = keptTokens(writeCitations(text, chosen));
        for (const [word, count] of keptTokens(text)) {
          expect(written.get(word) ?? 0).toBeGreaterThanOrEqual(count);
        }
      }),
    );
  });

  test("a section, subsection and letter spoken in words read as written", () => {
    const spokenNumber = (language: CitationLanguage, value: number) => {
      const { units, tens, teens } = RULES.languages[language].numbers;
      const named = (table: Record<string, number>, wanted: number) =>
        Object.entries(table).find(([, number]) => number === wanted)?.[0] ??
        "";
      if (value < 10) {
        return named(units, value);
      }
      if (value < 20) {
        return named(teens, value);
      }
      const unit = value % 10;
      const ten = named(tens, value - unit);
      return unit === 0 ? ten : `${ten} ${named(units, unit)}`;
    };
    assertProperty(
      "a section, subsection and letter spoken in words read as written",
      fc.property(
        fc.constantFrom(...LANGUAGES),
        fc.integer({ min: 1, max: 99 }),
        fc.integer({ min: 1, max: 99 }),
        fc.constantFrom("a", "b", "c", "d", "e", "f", "g", "h"),
        fc.boolean(),
        (language, section, subsection, letter, inDigits) => {
          const { units } = RULES.languages[language];
          const spokenAt = (rank: number) =>
            units.find((unit) => unit.rank === rank)?.spoken.at(0) ?? "";
          const subsectionWritten =
            units.find((unit) => unit.rank === 1)?.written ?? "";
          const say = (value: number) =>
            inDigits ? String(value) : spokenNumber(language, value);
          expect(
            writeCitations(
              `${spokenAt(0)} ${say(section)} ${spokenAt(1)} ${say(subsection)} ${spokenAt(2)} ${letter}`,
              [language],
            ),
          ).toBe(
            `§${NO_BREAK_SPACE}${section} ${subsectionWritten}${NO_BREAK_SPACE}${subsection} písm.${NO_BREAK_SPACE}${letter})`,
          );
        },
      ),
    );
  });
});
