import { CZ_PROFILE } from "./cz-provision-citation-profile";
import {
  ADMITTED_PROVISION_JURISDICTIONS,
  type AdmittedProvisionJurisdiction,
  PROFILED_PROVISION_JURISDICTIONS,
  type ProfiledProvisionJurisdiction,
  type ReadableProfile,
  readableProfile,
} from "./provision-citation-profile";
import { SK_PROFILE } from "./sk-provision-citation-profile";

/**
 * Every shipped profile, checked when this module loads: an unreadable one
 * fails the process at start (and every test importing it), never a
 * reader's request. Keyed by the jurisdictions `PROVISION_CITATION_ADMISSION`
 * gives a profile: one stated `parses` or `admitted` without a profile here,
 * or a profile for one stated `no-profile`, does not compile.
 */
export const PROFILED_PROVISION_PROFILES = {
  CZE: readableProfile(CZ_PROFILE),
  SVK: readableProfile(SK_PROFILE),
} as const satisfies Record<ProfiledProvisionJurisdiction, ReadableProfile>;

declare const ADMITTED: unique symbol;

/**
 * A profile the admission map admits. Only this module makes one, from
 * `PROVISION_CITATION_ADMISSION`; every request-path entry point (the
 * provision citation resolver, the law resolver, the case-law provision
 * filter) and every writer takes this type, so a profile that only parses
 * cannot reach them, whatever list a caller picks it from.
 */
export type AdmittedProfile = ReadableProfile & { readonly [ADMITTED]: true };

const admitted = (profile: ReadableProfile): AdmittedProfile =>
  // The one place the brand is given: from the admitted list below.
  profile as AdmittedProfile;

/**
 * The profiles every live reader and every writer may use: exactly the
 * admitted jurisdictions. A profile that only parses is not in it.
 */
export const ADMITTED_PROVISION_PROFILES: Readonly<
  Record<AdmittedProvisionJurisdiction, AdmittedProfile>
> = Object.fromEntries(
  ADMITTED_PROVISION_JURISDICTIONS.map((jurisdiction) => [
    jurisdiction,
    admitted(PROFILED_PROVISION_PROFILES[jurisdiction]),
  ]),
) as Record<AdmittedProvisionJurisdiction, AdmittedProfile>;

const isAdmitted = (
  jurisdiction: string,
): jurisdiction is AdmittedProvisionJurisdiction =>
  ADMITTED_PROVISION_JURISDICTIONS.some((known) => known === jurisdiction);

const isProfiled = (
  jurisdiction: string,
): jurisdiction is ProfiledProvisionJurisdiction =>
  PROFILED_PROVISION_JURISDICTIONS.some((known) => known === jurisdiction);

/**
 * The profile the live readers use for a jurisdiction (the case-law
 * provision filter, corpus query mentions, legislation names): only an
 * admitted one. A jurisdiction whose profile only parses gets null, so it
 * changes no filter, query or name until it is admitted.
 */
export const provisionCitationProfileFor = (
  jurisdiction: string,
): AdmittedProfile | null =>
  isAdmitted(jurisdiction) ? ADMITTED_PROVISION_PROFILES[jurisdiction] : null;

/**
 * The profile the extractor reads chains with in tools, tests and offline
 * measurement: any shipped profile, admitted or not. It is not an
 * `AdmittedProfile`, so no request path or writer accepts it.
 */
export const extractionProfileFor = (
  jurisdiction: string,
): ReadableProfile | null =>
  isProfiled(jurisdiction) ? PROFILED_PROVISION_PROFILES[jurisdiction] : null;
