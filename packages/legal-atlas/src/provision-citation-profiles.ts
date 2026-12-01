import { CZ_PROFILE } from "./cz-provision-citation-profile";
import {
  ADMITTED_PROVISION_JURISDICTIONS,
  PROVISION_CITATION_JURISDICTIONS,
  type ProvisionCitationJurisdiction,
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
export const PROVISION_CITATION_PROFILES = {
  CZE: readableProfile(CZ_PROFILE),
  SVK: readableProfile(SK_PROFILE),
} as const satisfies Record<ProvisionCitationJurisdiction, ReadableProfile>;

type ProfileLookup = {
  profiled: readonly string[];
  admitted: readonly string[];
  profiles: Readonly<Record<string, ReadableProfile>>;
};

const REGISTRY = {
  profiled: PROVISION_CITATION_JURISDICTIONS,
  admitted: ADMITTED_PROVISION_JURISDICTIONS,
  profiles: PROVISION_CITATION_PROFILES,
} as const satisfies ProfileLookup;

/**
 * The profile of an admitted jurisdiction, or null. Exported for tests,
 * which pass a registry with states the shipped one does not have yet.
 */
export const admittedProfileIn = (
  { admitted, profiles }: ProfileLookup,
  jurisdiction: string,
): ReadableProfile | null =>
  admitted.includes(jurisdiction) ? (profiles[jurisdiction] ?? null) : null;

/** The profile of a jurisdiction that parses or is admitted, or null. */
export const extractionProfileIn = (
  { profiled, profiles }: ProfileLookup,
  jurisdiction: string,
): ReadableProfile | null =>
  profiled.includes(jurisdiction) ? (profiles[jurisdiction] ?? null) : null;

/**
 * The profile the live readers use for a jurisdiction (the case-law
 * provision filter, corpus query mentions, legislation names): only an
 * admitted one. A jurisdiction whose profile only parses is not consulted,
 * so it changes no filter, query or name until it is admitted.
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
