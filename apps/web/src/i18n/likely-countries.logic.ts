import { isCountryCode } from "@stll/country-codes";
import type { CountryCode } from "@stll/country-codes";

import { NEARBY_COUNTRIES } from "@/i18n/generated/nearby-countries";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";

/** The country most of a language's readers live in, and always some country. */
const countryOfLanguage = (locale: string): CountryCode => {
  const { region } = new Intl.Locale(locale).maximize();
  return isCountryCode(region) ? region : "US";
};

type LikelyCountriesOptions = {
  selected: readonly PracticeJurisdiction[];
  /** Where the person seems to be, best guess first. */
  suggested: readonly CountryCode[];
  /** The language the app is read in, for when nothing else is known. */
  locale: string;
};

/**
 * The countries a person is likely to pick: those chosen already, the primary
 * one first, then its neighbours. Before the first choice, where the person
 * seems to be stands in for the primary country.
 */
export const likelyCountries = ({
  locale,
  selected,
  suggested,
}: LikelyCountriesOptions): CountryCode[] => {
  const chosen = [
    ...selected.filter(({ isPrimary }) => isPrimary),
    ...selected.filter(({ isPrimary }) => !isPrimary),
  ].map(({ countryCode }) => countryCode);
  const guessed =
    suggested.length === 0 ? [countryOfLanguage(locale)] : suggested;
  const own = chosen.length === 0 ? guessed : chosen;
  const [home = countryOfLanguage(locale)] = own;
  return [...new Set([...own, ...NEARBY_COUNTRIES[home]])];
};
