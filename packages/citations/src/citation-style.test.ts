import { describe, expect, test } from "bun:test";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";

import {
  citationStyleOfPractice,
  citationStylesFor,
  FALLBACK_CITATION_STYLE,
  NATIONAL_CITATION_STYLE,
  organizationStyleChoices,
} from "./citation-style";

const practice = (...codes: string[]) =>
  codes.map((countryCode, index) => ({ countryCode, isPrimary: index === 0 }));

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

test("every two-letter country code resolves to a released style", () => {
  const released = new Set<string>(RELEASED_CITATION_STYLE_IDS);
  const others = LETTERS.flatMap((first) =>
    LETTERS.map((second) => first + second),
  ).filter((code) => !released.has(citationStyleOfPractice(practice(code))));
  expect(others).toEqual([]);
});

test("a country with a style of its own gets it and the rest the fallback", () => {
  const styles = ["CZ", "SK", "GB", "IE", "DE", "US"].map((code) =>
    citationStyleOfPractice(practice(code)),
  );
  expect(styles).toEqual([
    "cz",
    "cz",
    "oscola",
    "oscola",
    FALLBACK_CITATION_STYLE,
    FALLBACK_CITATION_STYLE,
  ]);
  expect(citationStyleOfPractice([])).toBe(FALLBACK_CITATION_STYLE);
});

test("the primary jurisdiction decides, wherever it is listed", () => {
  expect(
    citationStyleOfPractice([
      { countryCode: "GB", isPrimary: false },
      { countryCode: "CZ", isPrimary: true },
    ]),
  ).toBe("cz");
  expect(
    citationStyleOfPractice([
      { countryCode: "GB", isPrimary: false },
      { countryCode: "CZ", isPrimary: false },
    ]),
  ).toBe("oscola");
});

const COUNTRY_STYLES = [
  { code: "CZ", literature: "cz", primary: "cz" },
  { code: "SK", literature: "cz", primary: "cz" },
  { code: "GB", literature: "oscola", primary: "oscola" },
  { code: "IE", literature: "oscola", primary: "oscola" },
  { code: "DE", literature: "eu", primary: "national" },
  { code: "FR", literature: "eu", primary: "national" },
  { code: "PL", literature: "eu", primary: "national" },
  { code: "US", literature: "eu", primary: "national" },
  { code: null, literature: "eu", primary: "national" },
] as const;

describe.each(COUNTRY_STYLES)(
  "the styles in $code",
  ({ code, literature, primary }) => {
    const practiceJurisdictions = code === null ? [] : practice(code);

    test("follow the country until somebody picks", () => {
      const styles = citationStylesFor({
        organization: null,
        personal: null,
        practiceJurisdictions,
      });
      expect(styles.literature.style).toBe(literature);
      expect(styles.primary.style).toBe(primary);
    });

    test("follow the person, then the organization, for every source", () => {
      for (const organization of [null, ...RELEASED_CITATION_STYLE_IDS]) {
        for (const personal of [null, ...RELEASED_CITATION_STYLE_IDS]) {
          const picked = personal ?? organization;
          const styles = citationStylesFor({
            organization,
            personal,
            practiceJurisdictions,
          });
          expect(styles.literature.style).toBe(picked ?? literature);
          expect(styles.primary.style).toBe(picked ?? primary);
        }
      }
    });

    test("offer the national form only where clearing a pick brings it", () => {
      for (const organization of [null, ...RELEASED_CITATION_STYLE_IDS]) {
        for (const personal of [null, ...RELEASED_CITATION_STYLE_IDS]) {
          const settings = { organization, practiceJurisdictions };
          const styles = citationStylesFor({ ...settings, personal });
          const cleared = citationStylesFor({ ...settings, personal: null });
          expect(styles.literature.choices).toEqual([
            ...RELEASED_CITATION_STYLE_IDS,
          ]);
          expect(styles.primary.choices).toEqual([
            ...(cleared.primary.style === NATIONAL_CITATION_STYLE
              ? [NATIONAL_CITATION_STYLE]
              : []),
            ...RELEASED_CITATION_STYLE_IDS,
          ]);
        }
      }
    });

    test("let an administrator pick what the country implies by clearing", () => {
      for (const organization of [null, ...RELEASED_CITATION_STYLE_IDS]) {
        const shown = organizationStyleChoices({
          organization,
          practiceJurisdictions,
        });
        expect(shown.style).toBe(organization ?? primary);
        expect(shown.choices.map(({ style }) => style)).toEqual([
          ...(primary === NATIONAL_CITATION_STYLE
            ? [NATIONAL_CITATION_STYLE]
            : []),
          ...RELEASED_CITATION_STYLE_IDS,
        ]);
        for (const { stored, style } of shown.choices) {
          expect(stored === null).toBe(style === primary);
          // The pick is what the setting shows once it is stored.
          expect(
            organizationStyleChoices({
              organization: stored,
              practiceJurisdictions,
            }).style,
          ).toBe(style);
        }
      }
    });
  },
);
