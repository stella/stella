import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  type CitationLanguage,
  citationLanguagesOf,
  DICTATION_CITATION_FORMS,
  readCitations,
  writeCitations,
  writeDictationCitations,
} from "./citations";
import cases from "./citations.fixtures.json";
import RULES from "./citations.rules.json";

const NO_BREAK_SPACE = " ";

const LANGUAGES = citationLanguagesOf(Object.keys(RULES.languages));

// The desktop's pass (dictation_citations.rs) reads the same cases, so both
// write the same citations.
describe("writeCitations", () => {
  test("the shared cases cover every language with rules", () => {
    const covered = cases.flatMap(({ languages: tags }) =>
      citationLanguagesOf(tags),
    );
    expect(new Set(covered)).toEqual(new Set(LANGUAGES));
  });

  for (const { name, text, languages, expected } of cases) {
    test(name, () => {
      expect(writeCitations(text, citationLanguagesOf(languages))).toBe(
        expected,
      );
    });
  }
});

describe("the plurals of units", () => {
  for (const language of LANGUAGES) {
    test(`${language}: each is a word of its unit, beside one for a single`, () => {
      for (const unit of RULES.languages[language].units) {
        const spoken: readonly string[] = unit.spoken;
        const plurals = "plurals" in unit ? unit.plurals : [];
        expect(plurals.filter((word) => !spoken.includes(word))).toEqual([]);
        expect(plurals.length).toBeLessThan(spoken.length);
      }
    });
  }
});

describe("the words of divisions", () => {
  for (const language of LANGUAGES) {
    test(`${language}: there are some where the number follows them`, () => {
      expect(divisionWordsOf(language).length > 0).toBe(
        LABEL_FIRST.includes(language),
      );
    });

    test(`${language}: each stands in one list`, () => {
      const others = new Set([
        ...unitWordsOf(language),
        ...RULES.languages[language].counted,
      ]);
      const words = divisionWordsOf(language);
      expect(words.filter((word) => others.has(word))).toEqual([]);
      expect(new Set(words).size).toBe(words.length);
    });
  }
});

describe("citationLanguagesOf", () => {
  test("keeps the languages with rules, once each, from their tags", () => {
    expect(citationLanguagesOf(["sk-SK", "ja", "cs", "sk"])).toEqual([
      "sk",
      "cs",
    ]);
    expect(citationLanguagesOf(["pt-BR", "EN_us"])).toEqual(["pt", "en"]);
    expect(citationLanguagesOf(["ja", "zh-Hans"])).toEqual([]);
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

const unitWordsOf = (language: CitationLanguage): string[] => {
  const { units, act } = RULES.languages[language];
  return [
    ...units.flatMap((unit) => [
      ...unit.spoken,
      ...(unit.written === null ? [] : [unit.written]),
      ...("alsoWritten" in unit ? unit.alsoWritten : []),
    ]),
    ...("spoken" in act ? [...act.spoken, act.written] : []),
  ];
};

const numberWordsOf = (language: CitationLanguage): string[] => {
  const { numbers } = RULES.languages[language];
  return [
    ...Object.keys(numbers.units),
    ...Object.keys(numbers.teens),
    ...Object.keys(numbers.tens),
    ...Object.keys(numbers.hundreds),
    ...numbers.thousands,
    ...("ordinals" in numbers
      ? [
          numbers.ordinals.units,
          numbers.ordinals.teens,
          numbers.ordinals.tens,
          "tensAfterUnits" in numbers.ordinals
            ? numbers.ordinals.tensAfterUnits
            : {},
        ].flatMap((stems) =>
          Object.keys(stems).flatMap((stem) =>
            numbers.ordinals.endings.map((ending) => `${stem}${ending}`),
          ),
        )
      : []),
  ];
};

const joinersOf = (language: CitationLanguage): string[] =>
  RULES.languages[language].joiners;

/** The words that own the number after them: "title 17". */
const divisionWordsOf = (language: CitationLanguage): string[] => {
  const { spoken: words, counted } = RULES.languages[language].divisions;
  return [...words, ...counted];
};

/** The languages whose numbers follow their units. */
const LABEL_FIRST = LANGUAGES.filter((language) =>
  RULES.languages[language].units.every(
    ({ layout }) => layout.type !== "label-last",
  ),
);

/** The unit words that only name several: "sections". */
const pluralsOf = (language: CitationLanguage): string[] =>
  RULES.languages[language].units.flatMap((unit) =>
    "plurals" in unit ? unit.plurals : [],
  );

const numberWords = LANGUAGES.flatMap(numberWordsOf);

/** The numbers of one language that may count, in words and in digits. */
const countOf = (language: CitationLanguage): fc.Arbitrary<string> => {
  const { numbers } = RULES.languages[language];
  const stems: readonly string[] =
    "leadingOnly" in numbers ? numbers.leadingOnly : [];
  const words = [numbers.units, numbers.teens, numbers.tens, numbers.hundreds]
    .flatMap((values) => Object.keys(values))
    .filter((word) => !stems.includes(word));
  const mark = fc.constantFrom(".", ",");
  return fc.oneof(
    fc.integer({ min: 1, max: 999 }).map(String),
    fc
      .tuple(fc.nat({ max: 3000 }), mark, fc.nat({ max: 99 }))
      .map((parts) => parts.join("")),
    fc
      .tuple(
        fc.integer({ min: 1, max: 999 }),
        mark,
        fc.integer({ min: 100, max: 999 }),
      )
      .map((parts) => parts.join("")),
    ...(words.length === 0 ? [] : [fc.constantFrom(...words)]),
  );
};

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

const separator = fc.constantFrom(
  " ",
  " ",
  " ",
  NO_BREAK_SPACE,
  ", ",
  ". ",
  "-",
  "",
);

const joined = (
  token: fc.Arbitrary<string>,
  between: fc.Arbitrary<string>,
): fc.Arbitrary<string> =>
  fc
    .array(fc.tuple(token, between), { maxLength: 24 })
    .map((pieces) => pieces.map(([word, gap]) => `${word}${gap}`).join(""));

/** One language's unit words and joiners, with digits and a letter. */
const digitTokenOf = (language: CitationLanguage): fc.Arbitrary<string> =>
  fc.oneof(
    fc.constantFrom(...unitWordsOf(language)),
    fc.constantFrom(...joinersOf(language), "b"),
    fc.nat({ max: 3000 }).map(String),
  );

/** Words of one language's citations, with numbers, letters and other words. */
const tokenOf = (language: CitationLanguage): fc.Arbitrary<string> =>
  fc.oneof(
    fc.constantFrom(...unitWordsOf(language), "§"),
    fc.constantFrom(...numberWordsOf(language)),
    fc.constantFrom(...RULES.languages[language].counted),
    fc.constantFrom(...divisionWordsOf(language), "b"),
    fc.constantFrom(
      ...joinersOf(language),
      ...otherWords,
      "(1)",
      "(a)",
      "5.",
      "II",
    ),
    fc.nat({ max: 3000 }).map(String),
  );

/** What one language may look for per character of a text, however it repeats. */
const MAX_LOOKS_PER_CHARACTER = 40;
/**
 * How much more the last of three equal stretches of a text may take than the
 * one before it: a cost that grows with the length would add two thirds.
 */
const MAX_GROWTH = 1.1;
/** How often a stretch says its phrase: as often as the longest list takes. */
const STRETCH = 24;

/** `phrase` over and over costs the same per character at any length. */
const expectSteadyCost = (phrase: string, language: CitationLanguage): void => {
  const looksAt = (stretches: number): number =>
    readCitations(phrase.repeat(STRETCH * stretches), [language]).looks;
  const [one, two, three] = [looksAt(1), looksAt(2), looksAt(3)];
  const length = phrase.length * STRETCH;
  const said = `"${phrase}" over and over`;
  expect(three / (3 * length), said).toBeLessThanOrEqual(
    MAX_LOOKS_PER_CHARACTER,
  );
  expect(three - two, said).toBeLessThanOrEqual((two - one) * MAX_GROWTH);
};

/** What one language's lists and citations are made of, over and over. */
const repeatedPhrasesOf = (language: CitationLanguage): string[] => {
  const numbers = ["1", "1.", "(1)", "a", numberWordsOf(language).at(-1) ?? ""];
  const joiners = [", ", ...joinersOf(language).map((word) => ` ${word} `)];
  const lists = numbers.flatMap((number) =>
    [" ", ...joiners].map((joiner) => `${number}${joiner}`),
  );
  const words = new Set(
    RULES.languages[language].units.flatMap(({ spoken: forms, written }) => [
      forms.at(0) ?? "",
      ...(written === null ? [] : [written]),
    ]),
  );
  return [
    ...lists,
    ...Array.from(words).flatMap((word) => [
      `${word} `,
      ...numbers.flatMap((number) => [
        `${word} ${number} `,
        `${number} ${word} `,
      ]),
    ]),
  ];
};

const languages = fc.subarray([...LANGUAGES], { maxLength: 4 });

/** A dictation in one or two languages, and the languages of the speaker. */
const spoken = fc
  .tuple(
    fc.constantFrom(...LANGUAGES),
    fc.constantFrom(...LANGUAGES),
    languages,
  )
  .chain(([first, second, others]) =>
    fc.record({
      text: joined(fc.oneof(tokenOf(first), tokenOf(second)), separator),
      chosen: fc.constant([first, ...others]),
    }),
  );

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

/** Units whose numbers are written in Roman numerals, so their digits go. */
const romanWords = ["inciso", "incisos"];

/** One-letter words said inside a number: "treinta y uno". */
const numberJoiners = new Set(["y", "e"]);

describe("numbers that count the unit after them", () => {
  for (const language of LANGUAGES) {
    const { units, numbers } = RULES.languages[language];
    if (!units.some(({ layout }) => layout.type === "label-last")) {
      continue;
    }
    test(`${language}: a cardinal before a unit names none`, () => {
      const cardinals = [numbers.units, numbers.teens, numbers.tens].flatMap(
        (values) => Object.keys(values),
      );
      const words = units.flatMap(({ spoken: forms }) => forms.slice(0, 1));
      for (const cardinal of cardinals) {
        for (const word of words) {
          for (const lower of words) {
            const text = `${cardinal} ${word} ${cardinal} ${lower}`;
            expect(writeCitations(text, [language])).toBe(text);
          }
        }
      }
    });
  }
});

describe("the work a text takes", () => {
  for (const language of LANGUAGES) {
    test(`${language}: a repeated phrase costs the same each time`, () => {
      for (const phrase of repeatedPhrasesOf(language)) {
        expectSteadyCost(phrase, language);
      }
    });
  }
});

describe("properties", () => {
  test("any words said over and over cost the same each time", async () => {
    const dictation = fc.constantFrom(...LANGUAGES).chain((language) =>
      fc.record({
        language: fc.constant(language),
        phrase: fc
          .array(fc.tuple(tokenOf(language), separator), {
            minLength: 1,
            maxLength: 5,
          })
          .map((pieces) =>
            pieces.map(([word, gap]) => `${word}${gap}`).join(""),
          ),
      }),
    );
    await assertProperty(
      "any words said over and over cost the same each time",
      fc.property(dictation, ({ language, phrase }) => {
        fc.pre(phrase !== "");
        expectSteadyCost(phrase, language);
      }),
    );
  });

  test("writing one language's citations twice changes nothing more", async () => {
    await assertProperty(
      "writing one language's citations twice changes nothing more",
      fc.property(spoken, ({ text, chosen }) => {
        for (const language of chosen) {
          const once = writeCitations(text, [language]);
          expect(writeCitations(once, [language])).toBe(once);
        }
      }),
    );
  });

  test("a sentence of counted units never changes", async () => {
    const sentence = fc.constantFrom(...LABEL_FIRST).chain((language) => {
      const { units, joiners } = RULES.languages[language];
      const count = fc.tuple(
        countOf(language),
        fc.oneof(
          fc.constantFrom(...units.flatMap(({ spoken: forms }) => forms)),
          fc.constantFrom(...divisionWordsOf(language)),
        ),
        fc.constantFrom(
          " ",
          " ",
          ", ",
          ". ",
          ...joiners.map((word) => ` ${word} `),
        ),
      );
      return fc.record({
        text: fc
          .array(count, { minLength: 1, maxLength: 8 })
          .map((counts) =>
            counts
              .map(([number, unit, gap]) => `${number} ${unit}${gap}`)
              .join(""),
          ),
        chosen: languages.map((others) => [language, ...others]),
      });
    });
    await assertProperty(
      "a sentence of counted units never changes",
      fc.property(sentence, ({ text, chosen }) => {
        expect(writeCitations(text, chosen)).toBe(text);
      }),
    );
  });

  test("a plural with one number after a division never changes", async () => {
    const sentence = fc
      .constantFrom(
        ...LABEL_FIRST.filter((language) => pluralsOf(language).length > 0),
      )
      .chain((language) =>
        fc.record({
          text: fc
            .tuple(
              fc.constantFrom(...divisionWordsOf(language)),
              countOf(language),
              fc.constantFrom(...pluralsOf(language)),
              fc.integer({ min: 1, max: 999 }).map(String),
              fc.constantFrom(
                ...RULES.languages[language].units.flatMap(
                  ({ spoken: forms }) => forms,
                ),
              ),
            )
            .map((words) => words.join(" ")),
          language: fc.constant(language),
        }),
      );
    await assertProperty(
      "a plural with one number after a division never changes",
      fc.property(sentence, ({ text, language }) => {
        expect(writeCitations(text, [language])).toBe(text);
      }),
    );
  });

  test("a division and its number change nothing after them", async () => {
    const dictation = fc.constantFrom(...LABEL_FIRST).chain((language) => {
      const number = fc.oneof(
        fc.integer({ min: 1, max: 3000 }).map(String),
        fc.constantFrom(...numberWordsOf(language)),
      );
      return fc.record({
        division: fc.constantFrom(...divisionWordsOf(language)),
        owned: number,
        cited: fc
          .tuple(
            fc.constantFrom(
              ...RULES.languages[language].units
                .flatMap(({ spoken: forms }) => forms)
                .filter((word) => !pluralsOf(language).includes(word)),
            ),
            number,
          )
          .map((words) => words.join(" ")),
        chosen: languages.map((others) => [language, ...others]),
      });
    });
    await assertProperty(
      "a division and its number change nothing after them",
      fc.property(dictation, ({ division, owned, cited, chosen }) => {
        // A French "section" is a unit to an English speaker.
        fc.pre(!chosen.some((other) => unitWordsOf(other).includes(division)));
        expect(writeCitations(`${division} ${owned} ${cited}`, chosen)).toBe(
          `${division} ${owned} ${writeCitations(cited, chosen)}`,
        );
      }),
    );
  });

  // With the numbers in digits: a number word one language turned into digits
  // is one the others can read on from in a second pass.
  test("several languages write a dictation with digits alike twice", async () => {
    const dictation = fc
      .tuple(fc.constantFrom(...LANGUAGES), languages)
      .chain(([first, others]) =>
        fc.record({
          text: joined(
            digitTokenOf(first),
            fc.constantFrom(" ", " ", ", ", ". "),
          ),
          chosen: fc.constant([first, ...others]),
        }),
      );
    await assertProperty(
      "several languages write a dictation with digits alike twice",
      fc.property(dictation, ({ text, chosen: [first, ...others] }) => {
        // A word two languages know may go on from a sign only one wrote:
        // "§ 2 subsection 1" of a Czech and English speaker.
        const words = new Set(text.toLowerCase().split(/[ ,.]+/u));
        const chosen = [
          first,
          ...others.filter(
            (other) =>
              !unitWordsOf(other).some((word) =>
                words.has(word.toLowerCase().replace(/\.$/u, "")),
              ),
          ),
        ];
        const once = writeCitations(text, chosen);
        expect(writeCitations(once, chosen)).toBe(once);
      }),
    );
  });

  test("text without a citation word stays as it is", async () => {
    const plain = joined(
      fc.oneof(
        fc.constantFrom(...numberWords, "podle", "smlouva", "a", "b)", "/"),
        fc.nat({ max: 3000 }).map(String),
      ),
      separator,
    );
    await assertProperty(
      "text without a citation word stays as it is",
      fc.property(plain, languages, (text, chosen) => {
        expect(writeCitations(text, chosen)).toBe(text);
      }),
    );
  });

  test("no digit or letter of the dictation is lost", async () => {
    await assertProperty(
      "no digit or letter of the dictation is lost",
      fc.property(spoken, ({ text, chosen }) => {
        const written = keptTokens(writeCitations(text, chosen));
        fc.pre(!romanWords.some((word) => text.toLowerCase().includes(word)));
        for (const [word, count] of keptTokens(text)) {
          if (numberJoiners.has(word)) {
            continue;
          }
          expect(written.get(word) ?? 0).toBeGreaterThanOrEqual(count);
        }
      }),
    );
  });

  test("one more language changes nothing it does not read itself", async () => {
    const dictation = fc
      .constantFrom(...LANGUAGES)
      .chain((first) =>
        fc.tuple(
          fc.constant(first),
          fc.constantFrom(...LANGUAGES),
          joined(tokenOf(first), fc.constantFrom(" ", " ", ", ")),
        ),
      );
    await assertProperty(
      "one more language changes nothing it does not read itself",
      fc.property(dictation, ([first, second, text]) => {
        // A citation always holds a no-break space, so a language that leaves
        // plain spaces alone read none here.
        fc.pre(writeCitations(text, [second]) === text);
        // The two may disagree on a word both know, and the second may know
        // whose a number is ("zákona 5" of a Polish and Czech speaker) or
        // read one the first does not (the German "cent" of a French one).
        const words = new Set(text.split(/[ ,]+/u));
        fc.pre(
          ![
            ...unitWordsOf(second),
            ...divisionWordsOf(second),
            ...numberWordsOf(second).filter(
              (word) => !numberWordsOf(first).includes(word),
            ),
          ].some((word) => words.has(word)),
        );
        expect(writeCitations(text, [first, second])).toBe(
          writeCitations(text, [first]),
        );
      }),
    );
  });

  test("a section, subsection and letter spoken in words read as written", async () => {
    const spokenNumber = (language: "cs" | "sk", value: number) => {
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
    await assertProperty(
      "a section, subsection and letter spoken in words read as written",
      fc.property(
        fc.constantFrom("cs", "sk"),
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
