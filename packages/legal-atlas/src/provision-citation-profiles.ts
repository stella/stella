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
 * The provision citation profile a jurisdiction has, or null when the
 * registry holds none for it. A new profile needs no change at the callers.
 */
export const provisionCitationProfileFor = (
  jurisdiction: string,
): ReadableProfile | null => {
  const known = PROVISION_CITATION_JURISDICTIONS.find(
    (candidate) => candidate === jurisdiction,
  );
  return known === undefined ? null : PROVISION_CITATION_PROFILES[known];
};
