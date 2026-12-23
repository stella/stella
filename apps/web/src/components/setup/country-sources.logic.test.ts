import { expect, test } from "bun:test";

import { publicCountriesFor } from "@stll/api-contract/public-country-capability";
import {
  filterCatalogueByKind,
  recommendedSlugsForJurisdictions,
} from "@stll/catalogue";
import { COUNTRY_ALPHA3_BY_CODE, COUNTRY_CODES } from "@stll/country-codes";

import {
  hasSources,
  picturedCountries,
  sourcesOfCountry,
} from "./country-sources.logic";

const NOTHING_UNAVAILABLE: ReadonlySet<string> = new Set();

const coveredFor = (domain: "caseLaw" | "legislation"): ReadonlySet<string> =>
  new Set(publicCountriesFor(domain, "search"));

test("setup names case law and legislation exactly where stella searches them", () => {
  const caseLaw = coveredFor("caseLaw");
  const legislation = coveredFor("legislation");
  for (const code of COUNTRY_CODES) {
    const sources = sourcesOfCountry(code, NOTHING_UNAVAILABLE);
    const country = COUNTRY_ALPHA3_BY_CODE[code];
    expect(sources.caseLaw, code).toBe(caseLaw.has(country));
    expect(sources.legislation, code).toBe(legislation.has(country));
  }
});

test("a country's registers are its own, and switched on for a team that practises there", () => {
  const registers = COUNTRY_CODES.flatMap((code) =>
    sourcesOfCountry(code, NOTHING_UNAVAILABLE).registers.map((register) => ({
      code,
      register,
    })),
  );
  expect(registers.length).toBeGreaterThan(0);
  for (const { code, register } of registers) {
    expect(register.jurisdictions, register.slug).toContain(code);
    expect(
      recommendedSlugsForJurisdictions(new Set([code])).has(register.slug),
      register.slug,
    ).toBe(true);
  }
});

test("a register this deployment cannot reach is not promised", () => {
  const backends = new Set(
    filterCatalogueByKind("native-tool").map(({ backendSlug }) => backendSlug),
  );
  for (const code of COUNTRY_CODES) {
    expect(sourcesOfCountry(code, backends).registers, code).toEqual([]);
  }
});

test("the picture names only countries with something to search, the main one first", () => {
  for (const main of COUNTRY_CODES) {
    const pictured = picturedCountries(
      [
        ...COUNTRY_CODES.filter((code) => code !== main).map((countryCode) => ({
          countryCode,
          isPrimary: false,
        })),
        { countryCode: main, isPrimary: true },
      ],
      NOTHING_UNAVAILABLE,
    );
    expect(pictured.length, main).toBeGreaterThan(1);
    expect(pictured.every(hasSources), main).toBe(true);
    if (hasSources(sourcesOfCountry(main, NOTHING_UNAVAILABLE))) {
      expect(pictured.at(0)?.countryCode, main).toBe(main);
    }
  }
});
