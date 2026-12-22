export const BUSINESS_REGISTRY_SLUGS = [
  "ares",
  "brreg",
  "companies-house",
  "denue",
  "edgar",
  "eru",
  "gcis",
  "gleif",
  "krs",
  "orsr",
  "prh",
  "recherche-entreprises",
  "rpo",
  "us-fdic",
  "vies",
] as const;

/** Cross-registry fields accepted by the lookup template renderer. */
export const REGISTRY_BASE_RETURN_FIELDS = [
  "company name",
  "legal form",
  "seat",
  "address",
  "registry number",
  "postal code",
  "country",
] as const;

export type BusinessRegistrySlug = (typeof BUSINESS_REGISTRY_SLUGS)[number];

/**
 * Registers reached only when named, never as a jurisdiction's default: ORSR
 * for Slovak commercial-register history and filings, ERÚ for Czech energy
 * licences.
 */
export const isBusinessRegistryExplicitOnly = (
  slug: BusinessRegistrySlug,
): slug is "eru" | "orsr" => slug === "eru" || slug === "orsr";

export type BusinessRegistrySearchCapabilities = {
  nameSearch: "native" | "verified-web" | "unsupported";
  identifierKinds: readonly string[];
};

/** Search modes exposed by each adapter, shared by API and clients. */
export const BUSINESS_REGISTRY_SEARCH_CAPABILITIES = {
  ares: { nameSearch: "native", identifierKinds: ["IČO"] },
  brreg: { nameSearch: "native", identifierKinds: ["organization number"] },
  "companies-house": {
    nameSearch: "native",
    identifierKinds: ["company number"],
  },
  denue: { nameSearch: "native", identifierKinds: ["establishment ID"] },
  edgar: { nameSearch: "unsupported", identifierKinds: ["CIK"] },
  eru: { nameSearch: "native", identifierKinds: ["licence number", "IČO"] },
  gcis: { nameSearch: "native", identifierKinds: ["tax ID"] },
  gleif: { nameSearch: "native", identifierKinds: ["LEI"] },
  krs: {
    nameSearch: "verified-web",
    identifierKinds: ["KRS number", "NIP", "REGON"],
  },
  orsr: { nameSearch: "unsupported", identifierKinds: ["IČO"] },
  prh: { nameSearch: "native", identifierKinds: ["business ID"] },
  "recherche-entreprises": {
    nameSearch: "native",
    identifierKinds: ["SIREN", "SIRET"],
  },
  rpo: { nameSearch: "native", identifierKinds: ["IČO"] },
  "us-fdic": {
    nameSearch: "native",
    identifierKinds: ["FDIC certificate number"],
  },
  vies: { nameSearch: "unsupported", identifierKinds: ["VAT number"] },
} as const satisfies Record<
  BusinessRegistrySlug,
  BusinessRegistrySearchCapabilities
>;

/**
 * How much of the record a canonical-ID lookup reads. `full` also reads what
 * a register keeps beyond the current record (ORSR history, filed documents,
 * and related persons; RPO superseded records; GLEIF accounting parents;
 * FDIC regulator and institution history) at the cost of more requests.
 */
export const BUSINESS_REGISTRY_LOOKUP_DETAILS = ["standard", "full"] as const;

export type BusinessRegistryLookupDetail =
  (typeof BUSINESS_REGISTRY_LOOKUP_DETAILS)[number];

/** What a lookup reads when the caller names no detail, on every surface. */
export const DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL =
  "standard" satisfies BusinessRegistryLookupDetail;

export const BUSINESS_REGISTRY_CONFIGURATION = {
  ares: "none",
  brreg: "none",
  "companies-house": "api-key",
  denue: "api-key",
  edgar: "user-agent",
  eru: "none",
  gcis: "none",
  gleif: "none",
  krs: "none",
  orsr: "none",
  prh: "none",
  "recherche-entreprises": "none",
  rpo: "none",
  "us-fdic": "none",
  vies: "none",
} as const satisfies Record<
  BusinessRegistrySlug,
  "none" | "api-key" | "user-agent"
>;

export type BusinessRegistryCredentialSlug = {
  [
    Slug in BusinessRegistrySlug
  ]: (typeof BUSINESS_REGISTRY_CONFIGURATION)[Slug] extends "none"
    ? never
    : Slug;
}[BusinessRegistrySlug];

export const isBusinessRegistryCredentialSlug = (
  slug: BusinessRegistrySlug,
): slug is BusinessRegistryCredentialSlug =>
  BUSINESS_REGISTRY_CONFIGURATION[slug] !== "none";

export const BUSINESS_REGISTRY_CREDENTIAL_SLUGS = [
  "companies-house",
  "denue",
  "edgar",
] as const satisfies readonly BusinessRegistryCredentialSlug[];

true satisfies Exclude<
  BusinessRegistryCredentialSlug,
  (typeof BUSINESS_REGISTRY_CREDENTIAL_SLUGS)[number]
> extends never
  ? true
  : never;

export const isBusinessRegistrySlug = (
  value: unknown,
): value is BusinessRegistrySlug =>
  typeof value === "string" &&
  BUSINESS_REGISTRY_SLUGS.some((slug) => slug === value);
