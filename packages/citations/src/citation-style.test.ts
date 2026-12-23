import { expect, test } from "bun:test";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";

import {
  citationStyleInUse,
  citationStyleOfPractice,
  FALLBACK_CITATION_STYLE,
} from "./citation-style";

const practice = (...codes: string[]) =>
  codes.map((countryCode, index) => ({ countryCode, isPrimary: index === 0 }));

const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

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

test("nothing stored follows a changed jurisdiction, a stored choice does not", () => {
  const inUse = (
    citationStyle: Parameters<typeof citationStyleInUse>[0]["citationStyle"],
  ) =>
    ["CZ", "GB"].map((code) =>
      citationStyleInUse({
        citationStyle,
        practiceJurisdictions: practice(code),
      }),
    );
  expect(inUse(null)).toEqual(["cz", "oscola"]);
  expect(inUse("eu")).toEqual(["eu", "eu"]);
});
