import type { BusinessRegistrySlug } from "@stll/api-contract";

export const POLISH_SANCTIONS_COVERAGE_NOTE =
  "Screening excludes Poland’s MSWiA and GIIF national lists. Status applies to the lists shown.";

/**
 * Countries whose company IDs the sanctions check resolves to a company name
 * through their business register (ARES for CZ, RPO for SK, KRS for PL).
 */
export const SANCTIONS_COMPANY_ID_COUNTRIES = ["CZ", "SK", "PL"] as const;

export type SanctionsCompanyIdCountry =
  (typeof SANCTIONS_COMPANY_ID_COUNTRIES)[number];

/** The registers a company ID is resolved through, for output schemas. */
export const SANCTIONS_COMPANY_REGISTRIES = [
  "ares",
  "rpo",
  "krs",
] as const satisfies readonly BusinessRegistrySlug[];

export type SanctionsCompanyRegistry =
  (typeof SANCTIONS_COMPANY_REGISTRIES)[number];

/** Which register answers for each country's company IDs. */
export const SANCTIONS_COMPANY_REGISTRY_BY_COUNTRY = {
  CZ: "ares",
  SK: "rpo",
  PL: "krs",
} as const satisfies Record<
  SanctionsCompanyIdCountry,
  SanctionsCompanyRegistry
>;
