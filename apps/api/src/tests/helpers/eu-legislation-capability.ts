import {
  PUBLIC_LEGISLATION_COUNTRIES,
  PUBLIC_LEGISLATION_PAGE_COUNTRIES,
} from "@stll/api-contract/legislation-publication";
import {
  PUBLIC_COUNTRY_CAPABILITIES,
  publicCountriesFor,
  type PublicCountryCapability,
} from "@stll/api-contract/public-country-capability";
import { pushEach } from "@stll/collections";

import { legislationCountriesFor } from "@/api/lib/legal-search/legislation-redistribution";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const SURFACES = ["identity", "pages", "search"] as const;

/** Every list the readers derive from the capability table when they load. */
const derivedLists = () => [
  ...SURFACES.map((surface) => ({
    surface,
    list: legislationCountriesFor(surface),
  })),
  { surface: "pages" as const, list: PUBLIC_LEGISLATION_PAGE_COUNTRIES },
  { surface: "search" as const, list: PUBLIC_LEGISLATION_COUNTRIES },
];

const fill = (list: readonly string[], countries: readonly string[]) => {
  const live = asTestRaw<string[]>(list);
  live.length = 0;
  pushEach(live, countries);
};

const setEuLegislation = (capability: PublicCountryCapability) => {
  Reflect.set(PUBLIC_COUNTRY_CAPABILITIES.EU, "legislation", capability);
  for (const { list, surface } of derivedLists()) {
    fill(list, publicCountriesFor("legislation", surface));
  }
};

/**
 * Runs `read` with the EU's legislation in `capability`, whatever the table
 * ships, and puts back each list as it was found: a list that ships another
 * answer than the table keeps it, so the test of the shipped lists sees it.
 */
export const withEuLegislation = async <T>(
  capability: PublicCountryCapability,
  read: () => Promise<T>,
): Promise<T> => {
  const shipped = PUBLIC_COUNTRY_CAPABILITIES.EU.legislation;
  const found = derivedLists().map(({ list }) => ({ list, was: [...list] }));
  setEuLegislation(capability);
  try {
    return await read();
  } finally {
    Reflect.set(PUBLIC_COUNTRY_CAPABILITIES.EU, "legislation", shipped);
    for (const { list, was } of found) {
      fill(list, was);
    }
  }
};
