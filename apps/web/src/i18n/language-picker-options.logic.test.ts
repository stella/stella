import { describe, expect, test } from "bun:test";

import { compareByLocale } from "@stll/collation";
import { LANGUAGES, UI_LANGUAGES } from "@stll/locales";

import {
  languagePickerLabel,
  languagePickerOptions,
  selectedLanguagePickerOption,
} from "@/i18n/language-picker-options.logic";
import { rankBySearchQuery } from "@/i18n/search-rank.logic";

const codes = (options: readonly { code: string }[]) =>
  options.map(({ code }) => code).toSorted();

describe("languagePickerOptions", () => {
  test("offers exactly the shipped languages, far fewer than the full list", () => {
    const options = languagePickerOptions({ displayLocale: "en" });
    expect(codes(options)).toEqual(
      UI_LANGUAGES.map(({ code }) => code).toSorted(),
    );
    expect(options.length).toBeLessThan(LANGUAGES.length / 4);
    const labels = options.map(({ label }) => label);
    expect(labels).toContain("Czech");
    expect(labels).toContain("English");
    expect(labels).not.toContain("Afar");
  });

  test("names and orders the languages as the interface speaks", () => {
    const options = languagePickerOptions({ displayLocale: "cs" });
    const labels = options.map(({ label }) => label);
    expect(labels).toContain("Čeština");
    expect(labels).toContain("Angličtina");
    expect(labels).toEqual(labels.toSorted(compareByLocale("cs")));
  });

  test("keeps a stored language outside the list so the field still shows it", () => {
    const options = languagePickerOptions({
      displayLocale: "en",
      keep: ["nl", null],
    });
    expect(options).toHaveLength(UI_LANGUAGES.length + 1);
    expect(selectedLanguagePickerOption(options, "nl")).toEqual({
      code: "nl",
      label: "Dutch",
      searchTerms: ["Dutch", "Nederlands", "nl"],
    });
  });

  test("a regional stored tag selects its shipped base language without a duplicate", () => {
    const options = languagePickerOptions({
      displayLocale: "en",
      keep: ["pt-BR"],
    });
    expect(options).toHaveLength(UI_LANGUAGES.length);
    expect(selectedLanguagePickerOption(options, "pt-BR")?.code).toBe("pt");
    expect(selectedLanguagePickerOption(options, null)).toBeNull();
  });

  test("a chosen chip reads exactly as its row in the list", () => {
    for (const displayLocale of ["en", "cs", "de"]) {
      for (const option of languagePickerOptions({ displayLocale })) {
        expect(languagePickerLabel(option.code, displayLocale)).toBe(
          option.label,
        );
      }
    }
    expect(languagePickerLabel("de", "en")).toBe("German");
    expect(languagePickerLabel("de", "cs")).toBe("Němčina");
  });

  test("a query finds a row by its label, its own name or its code", () => {
    const options = languagePickerOptions({ displayLocale: "en" });
    const found = (query: string) =>
      rankBySearchQuery({
        items: options,
        query,
        fields: ({ searchTerms }) => searchTerms,
      }).map(({ code }) => code);
    expect(found("German")).toEqual(["de"]);
    expect(found("deutsch")).toEqual(["de"]);
    expect(found("Cestina")).toEqual(["cs"]);
    expect(found("cs")).toEqual(["cs"]);
    expect(found("")).toHaveLength(options.length);
  });

  test("leaves out codes the field has already picked", () => {
    const options = languagePickerOptions({
      displayLocale: "en",
      exclude: new Set(["cs", "en"]),
    });
    expect(codes(options)).not.toContain("cs");
    expect(codes(options)).not.toContain("en");
    expect(options).toHaveLength(UI_LANGUAGES.length - 2);
  });
});
