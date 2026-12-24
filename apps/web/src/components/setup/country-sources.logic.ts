import { publicCountriesFor } from "@stll/api-contract/public-country-capability";
import {
  filterCatalogueByKind,
  recommendedSlugsForJurisdictions,
} from "@stll/catalogue";
import type { LoadedEntryByKind } from "@stll/catalogue";
import { countryCodeFromAlpha3 } from "@stll/country-codes";
import type { CountryCode } from "@stll/country-codes";

import type { PracticeJurisdiction } from "@/lib/jurisdictions";

const codesOf = (countries: readonly string[]): ReadonlySet<CountryCode> =>
  new Set(
    countries.flatMap((country) => {
      const code = countryCodeFromAlpha3(country);
      return code === null ? [] : [code];
    }),
  );

const CASE_LAW_COUNTRIES = codesOf(publicCountriesFor("caseLaw", "search"));
const LEGISLATION_COUNTRIES = codesOf(
  publicCountriesFor("legislation", "search"),
);

export type CountrySources = {
  caseLaw: boolean;
  countryCode: CountryCode;
  legislation: boolean;
  /** The country's own registers, on for every organization that practises
   *  there, without the ones this deployment cannot reach. */
  registers: readonly LoadedEntryByKind<"native-tool">[];
};

/** Whether stella has any of the country's law, which is less than any
 *  source: a register alone holds none. */
export const hasLawOf = (countryCode: CountryCode): boolean =>
  CASE_LAW_COUNTRIES.has(countryCode) || LEGISLATION_COUNTRIES.has(countryCode);

/** Whether stella has anything of the country's own to search. */
export const hasSources = ({
  caseLaw,
  legislation,
  registers,
}: CountrySources): boolean => caseLaw || legislation || registers.length > 0;

/** Its own registers, not the ones every country of the EU shares. */
const registersOf = (countryCode: CountryCode) => {
  const recommended = recommendedSlugsForJurisdictions(new Set([countryCode]));
  return filterCatalogueByKind("native-tool").filter(
    ({ jurisdictions, slug }) =>
      recommended.has(slug) && jurisdictions.includes(countryCode),
  );
};

/**
 * What stella searches for a country, read from the coverage and the
 * catalogue, so setup never shows a source a person will not find.
 */
export const sourcesOfCountry = (
  countryCode: CountryCode,
  unavailableBackendSlugs: ReadonlySet<string>,
): CountrySources => ({
  caseLaw: CASE_LAW_COUNTRIES.has(countryCode),
  countryCode,
  legislation: LEGISLATION_COUNTRIES.has(countryCode),
  registers: registersOf(countryCode).filter(
    ({ backendSlug }) => !unavailableBackendSlugs.has(backendSlug),
  ),
});

/** Enough to show what a choice does, without a second list to read. */
const PICTURED_COUNTRIES = 3;

/** The countries the picture names: those that add something to search, the
 *  main one first. */
export const picturedCountries = (
  chosen: readonly PracticeJurisdiction[],
  unavailableBackendSlugs: ReadonlySet<string>,
): CountrySources[] =>
  [
    ...chosen.filter(({ isPrimary }) => isPrimary),
    ...chosen.filter(({ isPrimary }) => !isPrimary),
  ]
    .map(({ countryCode }) =>
      sourcesOfCountry(countryCode, unavailableBackendSlugs),
    )
    .filter(hasSources)
    .slice(0, PICTURED_COUNTRIES);
