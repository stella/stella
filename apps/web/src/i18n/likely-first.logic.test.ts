import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { COUNTRY_CODES } from "@stll/country-codes";
import type { CountryCode } from "@stll/country-codes";
import { UI_LANGUAGES } from "@stll/locales";
import type { UiLanguageCode } from "@stll/locales";

import { likelyCountries } from "@/i18n/likely-countries.logic";
import { likelyFirst } from "@/i18n/likely-first.logic";
import { countryName } from "@/lib/jurisdictions";

const nameIn =
  (locale: string) => (value: string, options: Intl.DisplayNamesOptions) =>
    new Intl.DisplayNames(locale, options).of(value);

const countriesByLocale = new Map(
  UI_LANGUAGES.map(({ code: locale }) => [
    locale,
    COUNTRY_CODES.map((code) => ({
      code,
      name: countryName(code, nameIn(locale)),
    })),
  ]),
);
const countriesIn = (locale: UiLanguageCode) =>
  countriesByLocale.get(locale) ?? panic(`No countries in ${locale}`);

const shown = (
  query: string,
  {
    likely = [],
    locale = "en",
  }: { likely?: CountryCode[]; locale?: UiLanguageCode } = {},
) =>
  likelyFirst({
    items: countriesIn(locale),
    keyOf: ({ code }) => code,
    likely,
    query,
    fields: ({ code, name }) => [name, code],
  }).map(({ code }) => code);

const nowhere = { selected: [], suggested: [], locale: "en" } as const;
const primary = (countryCode: CountryCode) => ({
  ...nowhere,
  selected: [{ countryCode, isPrimary: true }],
});

describe("likely countries", () => {
  test("the chosen ones lead, the primary one first, then its neighbours", () => {
    expect(likelyCountries(primary("CZ"))).toEqual([
      "CZ",
      "SK",
      "PL",
      "DE",
      "AT",
    ]);
    expect(
      likelyCountries({
        ...nowhere,
        selected: [
          { countryCode: "PL", isPrimary: false },
          { countryCode: "GB", isPrimary: false },
          { countryCode: "CZ", isPrimary: true },
        ],
      }),
    ).toEqual(["CZ", "PL", "GB", "SK", "DE", "AT"]);
  });

  test("before a choice, where the person seems to be and its neighbours", () => {
    expect(likelyCountries({ ...nowhere, suggested: ["CZ", "SK"] })).toEqual([
      "CZ",
      "SK",
      "PL",
      "DE",
      "AT",
    ]);
  });

  test("without any trace of the person, the language of the app answers", () => {
    for (const { code: locale } of UI_LANGUAGES) {
      expect(likelyCountries({ ...nowhere, locale }).length).toBeGreaterThan(3);
    }
    expect(likelyCountries({ ...nowhere, locale: "cs" }).at(0)).toBe("CZ");
  });

  test("every country has others to suggest, never itself again", () => {
    for (const code of COUNTRY_CODES) {
      const [first, ...others] = likelyCountries(primary(code));
      expect(first).toBe(code);
      expect(others.length).toBeGreaterThan(0);
      expect(others).not.toContain(code);
    }
  });
});

describe("a list of what is likely", () => {
  test("shows the likely ones in their order and nothing else", () => {
    expect(shown("", { likely: ["CZ", "SK", "CZ"] })).toEqual(["CZ", "SK"]);
    expect(shown("  ")).toEqual([]);
  });

  test.each(UI_LANGUAGES.map(({ code }) => code))(
    "a search in %s finds every country by its name and its code",
    (locale) => {
      const countries = countriesIn(locale);
      for (const { code, name } of countries) {
        const byName = shown(name, { locale });
        const namesakes = countries.filter((country) => country.name === name);
        expect(byName.slice(0, namesakes.length)).toContain(code);
        expect(shown(code.toLowerCase(), { locale }).at(0)).toBe(code);
      }
    },
  );

  test("case and accents do not matter, and the best match leads", () => {
    expect(shown("slo").slice(0, 2).toSorted()).toEqual(["SI", "SK"]);
    expect(shown("cesko", { locale: "cs" })).toEqual(["CZ"]);
    expect(shown("RAKOUSKO", { locale: "cs" })).toEqual(["AT"]);
  });
});
