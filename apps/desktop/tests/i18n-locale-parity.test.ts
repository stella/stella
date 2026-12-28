import { describe, expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";

import { CATALOGS } from "./catalog-messages";

// The desktop ships exactly the locales the web app ships, with the same keys
// in every catalogue.
const shippedLocales = [...CATALOGS.keys()];

/** Message paths mapped to their text, e.g. `tray.settings`. */
const readCatalogue = (locale: string): Record<string, string> =>
  Object.fromEntries(CATALOGS.get(locale) ?? []);

// A `{name}` argument the source carries must survive translation. The pattern
// skips `{count, plural, …}` (a comma follows that name), so only real
// placeholders are compared. Which arguments appear is what has to match, not
// how often: a locale with more plural branches repeats `{count}` more times.
const PLACEHOLDER_PATTERN = /\{([A-Za-z]\w*)\}/gu;

const placeholders = (message: string): string[] => [
  ...new Set(
    [...message.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[1] ?? ""),
  ),
];

// The catalogue half of the `no-em-dash-copy` oxlint rule, which does not parse
// JSON: copy breaks a sentence with a period, comma, colon or parentheses. A
// value that is only the glyph is the empty-cell marker, not punctuation.
const EM_DASH = "\u2014";

const english = readCatalogue("en");
const translatedLocales = UI_LOCALES.filter((locale) => locale !== "en");

describe("desktop locale catalogues", () => {
  test("ship exactly the UI locales the web app ships", () => {
    expect(shippedLocales.toSorted()).toEqual([...UI_LOCALES].toSorted());
  });

  for (const locale of shippedLocales) {
    test(`${locale} copy contains no em dash`, () => {
      const withEmDash = Object.entries(readCatalogue(locale))
        .filter(
          ([, message]) => message.includes(EM_DASH) && message !== EM_DASH,
        )
        .map(([key]) => key);
      expect(withEmDash).toEqual([]);
    });
  }

  for (const locale of translatedLocales) {
    test(`${locale} has every English key and no extras`, () => {
      expect(Object.keys(readCatalogue(locale)).toSorted()).toEqual(
        Object.keys(english).toSorted(),
      );
    });

    test(`${locale} keeps the placeholders of the English source`, () => {
      const catalogue = readCatalogue(locale);
      for (const [key, source] of Object.entries(english)) {
        expect([key, placeholders(catalogue[key] ?? "").toSorted()]).toEqual([
          key,
          placeholders(source).toSorted(),
        ]);
      }
    });
  }
});
