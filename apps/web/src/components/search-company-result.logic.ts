import {
  type BusinessRegistrySlug,
  isBusinessRegistryExplicitOnly,
} from "@stll/api-contract";
import { validateKrsNumber } from "@stll/business-registries/krs/number";
import { validateVatFormat } from "@stll/business-registries/vies/validation";

import type { RegistryHit } from "@/components/templates/registry-autofill";
import { LOOKUP_REGISTRY_OPTIONS } from "@/components/templates/registry-options";
import type { TranslationKey } from "@/i18n/types";

/**
 * True for a licence whose holder the register withholds. Its hit name only
 * stands in for the holder, so the UI shows a translated label instead.
 */
export const isWithheldRegistryHolder = (hit: RegistryHit): boolean =>
  hit.details?.registry === "eru" &&
  hit.details.licence.holder.status === "withheld";

export const getRegistryQueryHint = (
  registry: BusinessRegistrySlug,
  query: string | null,
) => {
  if (query === null) {
    return null;
  }
  if (registry === "krs" && !validateKrsNumber(query)) {
    return "search.registryKrsHint" as const satisfies TranslationKey;
  }
  if (registry === "vies" && !validateVatFormat(query)) {
    return "search.registryVatHint" as const satisfies TranslationKey;
  }
  return null;
};

export const AUTOMATIC_REGISTRY_OPTIONS = LOOKUP_REGISTRY_OPTIONS.filter(
  ({ slug }) => !isBusinessRegistryExplicitOnly(slug),
);

export const REGISTRY_COUNTRY_GROUPS = Array.from(
  new Set(AUTOMATIC_REGISTRY_OPTIONS.map((registry) => registry.country)),
  (country) => ({
    country,
    registries: AUTOMATIC_REGISTRY_OPTIONS.filter(
      (registry) => registry.country === country,
    ),
  }),
);

type ExpandedRegistryCountriesOptions = {
  preferredCountry: string | null;
  override: {
    organizationId: string;
    countries: readonly string[];
  } | null;
  organizationId: string;
};

export const resolveExpandedRegistryCountries = ({
  preferredCountry,
  override,
  organizationId,
}: ExpandedRegistryCountriesOptions): readonly string[] => {
  if (override?.organizationId === organizationId) {
    return override.countries;
  }
  if (
    preferredCountry !== null &&
    REGISTRY_COUNTRY_GROUPS.some((group) => group.country === preferredCountry)
  ) {
    return [preferredCountry];
  }
  return [];
};
