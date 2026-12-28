import {
  PUBLIC_COUNTRIES,
  publicCountriesFor,
  type PublicCountry,
} from "./public-country-capability";

/** Publisher evidence is independent of public search admission. */
const CLAIM_CUTOFF_ALLOWED = {
  AUT: false,
  BRA: false,
  ESP: false,
  COE: false,
  CZE: false,
  EU: false,
  GBR: false,
  HUN: false,
  ITA: true,
  POL: false,
  SVK: false,
  USA: false,
} satisfies Record<PublicCountry, boolean>;

export const CLAIM_CUTOFF_COUNTRIES = PUBLIC_COUNTRIES.filter(
  (country) => CLAIM_CUTOFF_ALLOWED[country],
);

export const allowsClaimCutoff = (country: string) =>
  CLAIM_CUTOFF_COUNTRIES.some((code) => code === country);

/** Statute jurisdictions admitted to search, the API search surfaces and MCP. */
export const PUBLIC_LEGISLATION_COUNTRIES = publicCountriesFor(
  "legislation",
  "search",
);

export type PublicLegislationCountry =
  (typeof PUBLIC_LEGISLATION_COUNTRIES)[number];

export const isPublicLegislationCountry = (country: string): boolean =>
  PUBLIC_LEGISLATION_COUNTRIES.some((candidate) => candidate === country);

/**
 * The admitted jurisdiction a caller's country code names, or null.
 *
 * Case folding happens here rather than at each call site: the codes are
 * canonically uppercase, and a model writing `cze` means the same
 * jurisdiction. The twin for case law is `publicCaseLawCountry`.
 */
export const publicLegislationCountry = (
  country: string,
): PublicLegislationCountry | null => {
  const canonical = country.trim().toUpperCase();
  return (
    PUBLIC_LEGISLATION_COUNTRIES.find((candidate) => candidate === canonical) ??
    null
  );
};

/** Statute jurisdictions whose pages are served, listed in sitemaps and crawlable. */
export const PUBLIC_LEGISLATION_PAGE_COUNTRIES = publicCountriesFor(
  "legislation",
  "pages",
);

export const isPublicLegislationPageCountry = (country: string): boolean =>
  PUBLIC_LEGISLATION_PAGE_COUNTRIES.some((candidate) => candidate === country);
