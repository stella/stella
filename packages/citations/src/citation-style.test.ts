import { expect, test } from "bun:test";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";

import {
  citationStyleFor,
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

test.each([
  { personal: null, organization: null, styles: ["cz", "oscola", "eu"] },
  { personal: null, organization: "eu", styles: ["eu", "eu", "eu"] },
  {
    personal: "oscola",
    organization: null,
    styles: ["oscola", "oscola", "oscola"],
  },
  { personal: "cz", organization: "eu", styles: ["cz", "cz", "cz"] },
] as const)(
  "a person's pick ($personal) precedes the organization's ($organization) and the country",
  ({ organization, personal, styles }) => {
    expect(
      ["CZ", "GB", "DE"].map((code) =>
        citationStyleFor({
          organization,
          personal,
          practiceJurisdictions: practice(code),
        }),
      ),
    ).toEqual([...styles]);
  },
);
