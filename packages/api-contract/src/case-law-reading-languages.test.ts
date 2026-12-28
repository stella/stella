import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  CASE_LAW_READING_LANGUAGES_MAX,
  caseLawLanguageVersionRank,
  caseLawLanguageVersionsFirst,
  caseLawReadingLanguages,
  parseCaseLawReadingLanguages,
  pickCaseLawLanguageVersion,
} from "./case-law-reading-languages";

const practised = (countryCode: string, isPrimary = false) => ({
  countryCode,
  isPrimary,
});

const versions = (...languages: string[]) =>
  languages.map((language) => ({ id: `id-${language}`, language }));

describe("the caller's languages", () => {
  test("the caller's language, the practice jurisdictions' languages, then English", () => {
    expect(
      caseLawReadingLanguages({
        callerLanguage: "cs",
        practiceJurisdictions: [practised("SK")],
      }),
    ).toEqual(["cs", "sk", "en"]);
    // The primary jurisdiction leads wherever it is stored.
    expect(
      caseLawReadingLanguages({
        callerLanguage: "pt-BR",
        practiceJurisdictions: [practised("SK"), practised("be", true)],
      }),
    ).toEqual(["pt", "nl", "fr", "de", "sk", "en"]);
  });

  test("a caller who states no language reads their jurisdictions', then English", () => {
    expect(caseLawReadingLanguages({})).toEqual(["en"]);
    expect(
      caseLawReadingLanguages({ practiceJurisdictions: [practised("CZ")] }),
    ).toEqual(["cs", "en"]);
    expect(caseLawReadingLanguages({ callerLanguage: "not a tag" })).toEqual([
      "en",
    ]);
  });

  test("a jurisdiction no language is recorded for adds none", () => {
    expect(
      caseLawReadingLanguages({
        callerLanguage: "cs",
        practiceJurisdictions: [practised("ZZ")],
      }),
    ).toEqual(["cs", "en"]);
  });

  test("a request's list is normalized, deduplicated and bounded", () => {
    expect(parseCaseLawReadingLanguages("EN,cs,en-GB,,not a tag,fr")).toEqual([
      "en",
      "cs",
      "fr",
    ]);
    // English ends every order, stated or not.
    expect(parseCaseLawReadingLanguages(undefined)).toEqual(["en"]);
    expect(parseCaseLawReadingLanguages("cs")).toEqual(["cs", "en"]);
    const many = Array.from({ length: 30 }, (_, index) =>
      String.fromCodePoint(97 + (index % 26), 97 + Math.floor(index / 26)),
    );
    expect(parseCaseLawReadingLanguages(many)).toHaveLength(
      CASE_LAW_READING_LANGUAGES_MAX,
    );
    expect(parseCaseLawReadingLanguages(many).at(-1)).toBe("en");
    // Practice languages that fill the bound never push English out.
    const everyJurisdiction = ["BE", "CH", "FI", "LU", "CZ", "SK", "HU"].map(
      (countryCode) => ({ countryCode, isPrimary: false }),
    );
    const bounded = caseLawReadingLanguages({
      callerLanguage: "pl",
      practiceJurisdictions: everyJurisdiction,
    });
    expect(bounded).toHaveLength(CASE_LAW_READING_LANGUAGES_MAX);
    expect(bounded.at(-1)).toBe("en");
  });
});

describe("the version shown first", () => {
  const reader = { readingLanguages: ["cs", "sk", "en"] } as const;

  test("a reading language beats the language of the case", () => {
    expect(
      pickCaseLawLanguageVersion(versions("bg", "el", "cs", "fr"), {
        ...reader,
        caseLanguage: "el",
      })?.language,
    ).toBe("cs");
  });

  test("English comes before the language of the case", () => {
    expect(
      pickCaseLawLanguageVersion(versions("bg", "el", "fr", "en"), {
        ...reader,
        caseLanguage: "el",
      })?.language,
    ).toBe("en");
  });

  test("in none of the reader's languages, the language of the case", () => {
    expect(
      pickCaseLawLanguageVersion(versions("bg", "el", "lt"), {
        ...reader,
        caseLanguage: "el",
      })?.language,
    ).toBe("el");
  });

  test("among equals the first listed version stands", () => {
    expect(
      pickCaseLawLanguageVersion(versions("bg", "lt"), reader)?.language,
    ).toBe("bg");
    expect(pickCaseLawLanguageVersion([], reader)).toBeNull();
  });

  test("the rank orders reading languages, then the case's, then the rest", () => {
    const rank = (language: string) =>
      caseLawLanguageVersionRank(language, { ...reader, caseLanguage: "EL" });
    expect(["cs", "sk", "en-GB", "el", "bg"].map(rank)).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });
});

describe("the version that stands for each decision", () => {
  const group = (caseLanguage: string | null, ...languages: string[]) =>
    languages.map((language) => ({
      id: `${language}-version`,
      language,
      languageGroupKey: "group",
      caseLanguage,
    }));
  const first = (
    rows: ReturnType<typeof group>,
    readingLanguages: readonly string[],
  ) => caseLawLanguageVersionsFirst(rows, { readingLanguages }).at(0)?.language;

  test("the caller's language, else English, else the language of the case", () => {
    expect(first(group("de", "bg", "cs", "de", "en"), ["cs", "en"])).toBe("cs");
    expect(first(group("de", "bg", "de", "en"), ["cs", "en"])).toBe("en");
    expect(first(group("de", "bg", "de"), ["en"])).toBe("de");
    // The language of the case is a fact of the decision; one version
    // stating it is enough.
    expect(first([...group(null, "bg"), ...group("de", "de")], ["en"])).toBe(
      "de",
    );
    expect(first(group(null, "bg", "lt"), ["en"])).toBe("bg");
  });

  test("case-law-reading-languages.versions-first-permutes", async () => {
    // Reordering moves only a group's chosen version into the group's first
    // position, and that version ranks best in the group: no row is lost or
    // duplicated, every group keeps its first position, rows outside a group
    // keep theirs.
    await assertProperty(
      "case-law-reading-languages.versions-first-permutes",
      fc.asyncProperty(
        fc
          .array(
            fc.record({
              language: fc.constantFrom("bg", "cs", "de", "en", "fr"),
              languageGroupKey: fc.option(fc.constantFrom("a", "b", "c")),
              caseLanguage: fc.option(fc.constantFrom("de", "fr")),
            }),
            { maxLength: 12 },
          )
          .map((rows) => rows.map((row, index) => ({ ...row, id: index }))),
        fc.subarray(["cs", "de", "en", "fr"]),
        async (rows, readingLanguages) => {
          const ordered = caseLawLanguageVersionsFirst(rows, {
            readingLanguages,
          });
          expect(ordered.map(({ id }) => id).toSorted((a, b) => a - b)).toEqual(
            rows.map(({ id }) => id),
          );
          const groupStarts = (list: typeof rows) =>
            list.map(
              (row, index) =>
                row.languageGroupKey === null ||
                list.findIndex(
                  (other) => other.languageGroupKey === row.languageGroupKey,
                ) === index,
            );
          expect(groupStarts(ordered)).toEqual(groupStarts(rows));
          for (const [index, row] of rows.entries()) {
            if (row.languageGroupKey === null) {
              expect(ordered[index]).toBe(row);
            }
          }
          for (const key of ["a", "b", "c"]) {
            const members = rows.filter((row) => row.languageGroupKey === key);
            const shown = ordered.find((row) => row.languageGroupKey === key);
            if (shown === undefined) {
              continue;
            }
            const caseLanguage =
              members.find((member) => member.caseLanguage !== null)
                ?.caseLanguage ?? null;
            const rank = (language: string) =>
              caseLawLanguageVersionRank(language, {
                readingLanguages,
                caseLanguage,
              });
            expect(rank(shown.language)).toBe(
              Math.min(...members.map(({ language }) => rank(language))),
            );
          }
        },
      ),
    );
  });
});
