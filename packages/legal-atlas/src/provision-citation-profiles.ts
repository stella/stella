import type { PublicCountry } from "@stll/api-contract/public-country-capability";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import {
  PROVISION_CITATION_JURISDICTIONS,
  type ProvisionCitationJurisdiction,
  type ReadableProfile,
  readableProfile,
} from "./provision-citation-profile";
import { SK_PROFILE } from "./sk-provision-citation-profile";

/**
 * Every shipped profile, checked when this module loads: an unreadable one
 * fails the process at start (and every test importing it), never a
 * reader's request.
 */
export const PROVISION_CITATION_PROFILES = {
  CZE: readableProfile(CZ_PROFILE),
  SVK: readableProfile(SK_PROFILE),
} as const satisfies Record<ProvisionCitationJurisdiction, ReadableProfile>;

/**
 * How far a country's provision citations are read.
 *
 * - `no-profile`: no profile; nothing reads its provision citations.
 * - `parses`: a profile exists and the extractor reads chains with it, but
 *   no live reader (the case-law provision filter, corpus query mentions,
 *   legislation names) and no writer consults it yet; `reason` says what
 *   it waits for.
 * - `admitted`: the live readers and the writers use the profile.
 *
 * Moving a country to `admitted` is the launch decision for its provision
 * citations, taken here and nowhere else.
 */
export type ProvisionCitationAdmission =
  | { state: "no-profile"; reason: string }
  | { state: "parses"; reason: string }
  | { state: "admitted" };

type ProfiledAdmission = Exclude<
  ProvisionCitationAdmission,
  { state: "no-profile" }
>;
type UnprofiledAdmission = Extract<
  ProvisionCitationAdmission,
  { state: "no-profile" }
>;

/**
 * Total over the public countries, and typed by whether the country has a
 * profile: a country with one is `parses` or `admitted`, a country without
 * one is `no-profile`. Adding a profile, or a public country, does not
 * compile until its state here is decided.
 */
type AdmissionMap = {
  readonly [
    Country in PublicCountry
  ]: Country extends ProvisionCitationJurisdiction
    ? ProfiledAdmission
    : UnprofiledAdmission;
};

const NO_PROFILE = {
  state: "no-profile",
  reason: "No provision citation profile for this country yet.",
} as const satisfies UnprofiledAdmission;

export const PROVISION_CITATION_ADMISSION = {
  AUT: NO_PROFILE,
  BRA: NO_PROFILE,
  CZE: { state: "admitted" },
  EU: {
    state: "no-profile",
    reason:
      "EU instruments are read by their own grammar (eu-provision-citations), not a national profile.",
  },
  GBR: NO_PROFILE,
  HUN: NO_PROFILE,
  POL: NO_PROFILE,
  SVK: { state: "admitted" },
  USA: NO_PROFILE,
} as const satisfies AdmissionMap;

const profiledJurisdiction = (
  jurisdiction: string,
): ProvisionCitationJurisdiction | null =>
  PROVISION_CITATION_JURISDICTIONS.find(
    (candidate) => candidate === jurisdiction,
  ) ?? null;

type ProfileLookup = {
  admission: Readonly<Record<ProvisionCitationJurisdiction, ProfiledAdmission>>;
  profiles: Readonly<Record<ProvisionCitationJurisdiction, ReadableProfile>>;
};

// Typed against every profiled jurisdiction: a profile whose country is not
// public, or has no state above, does not compile here.
const REGISTRY: ProfileLookup = {
  admission: PROVISION_CITATION_ADMISSION,
  profiles: PROVISION_CITATION_PROFILES,
};

/**
 * The profile of an admitted jurisdiction, or null. Exported for tests,
 * which pass a registry with states the shipped one does not have yet.
 */
export const admittedProfileIn = (
  { admission, profiles }: ProfileLookup,
  jurisdiction: string,
): ReadableProfile | null => {
  const known = profiledJurisdiction(jurisdiction);
  return known !== null && admission[known].state === "admitted"
    ? profiles[known]
    : null;
};

/** The profile of a jurisdiction that parses or is admitted, or null. */
export const extractionProfileIn = (
  { profiles }: ProfileLookup,
  jurisdiction: string,
): ReadableProfile | null => {
  const known = profiledJurisdiction(jurisdiction);
  return known === null ? null : profiles[known];
};

/**
 * The profile the live readers use for a jurisdiction: only an admitted one.
 * A country whose profile only parses is not consulted, so it changes no
 * filter, query or name until it is admitted.
 */
export const provisionCitationProfileFor = (
  jurisdiction: string,
): ReadableProfile | null => admittedProfileIn(REGISTRY, jurisdiction);

/**
 * The profile the extractor reads chains with: any shipped profile, admitted
 * or not, so a jurisdiction can be measured before it is admitted.
 */
export const extractionProfileFor = (
  jurisdiction: string,
): ReadableProfile | null => extractionProfileIn(REGISTRY, jurisdiction);
