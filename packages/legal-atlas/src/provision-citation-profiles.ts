import { panic } from "better-result";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import { PL_PROFILE } from "./pl-provision-citation-profile";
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
  POL: readableProfile(PL_PROFILE),
  SVK: readableProfile(SK_PROFILE),
} as const satisfies Record<ProfiledProvisionJurisdiction, ReadableProfile>;

// Each registered profile names the jurisdiction it is registered under: a
// profile filed under another key would read one country's text with
// another's grammar.
for (const [key, profile] of Object.entries(PROFILED_PROVISION_PROFILES)) {
  if (profile.jurisdiction !== key) {
    panic(`provision profile registered as ${key} is ${profile.jurisdiction}`);
  }
}

declare const ADMITTED: unique symbol;

/**
 * A profile the admission map admits, of an admitted jurisdiction. The type
 * only says so; the runtime fact is the module-private set below, which holds
 * exactly the objects of `ADMITTED_PROVISION_PROFILES`. A spread or a copy is
 * a new object outside it, so `resolveProvisionCitation` refuses it whatever
 * its type says.
 */
export type AdmittedProfile = ReadableProfile & {
  readonly [ADMITTED]: true;
  readonly jurisdiction: AdmittedProvisionJurisdiction;
};

const ADMITTED_OBJECTS = new WeakSet<object>();

/** Whether `profile` is one of the admitted registry's own objects. */
const isRegistered = (profile: object): profile is AdmittedProfile =>
  ADMITTED_OBJECTS.has(profile);

/** Registers a profile of the admitted list; the one place the brand is earned. */
const admitted = (profile: ReadableProfile): AdmittedProfile => {
  ADMITTED_OBJECTS.add(profile);
  return isRegistered(profile)
    ? profile
    : panic(`provision profile ${profile.jurisdiction} did not register`);
};

type AdmittedRecord = Record<AdmittedProvisionJurisdiction, AdmittedProfile>;

const isComplete = (
  record: Partial<AdmittedRecord>,
): record is AdmittedRecord =>
  ADMITTED_PROVISION_JURISDICTIONS.every(
    (jurisdiction) => record[jurisdiction] !== undefined,
  );

const buildAdmittedProfiles = (): Readonly<AdmittedRecord> => {
  const record: Partial<AdmittedRecord> = Object.fromEntries(
    ADMITTED_PROVISION_JURISDICTIONS.map((jurisdiction) => [
      jurisdiction,
      admitted(PROFILED_PROVISION_PROFILES[jurisdiction]),
    ]),
  );
  return isComplete(record)
    ? Object.freeze(record)
    : panic("an admitted jurisdiction has no profile");
};

/**
 * The profiles every live reader and every writer may use: exactly the
 * admitted jurisdictions, built once from the admission map. The private
 * worker's writers (the legacy walk, the state writer, relinks) key their
 * scope by `ADMITTED_PROVISION_JURISDICTIONS` and read profiles from here,
 * never from `PROFILED_PROVISION_PROFILES`.
 */
export const ADMITTED_PROVISION_PROFILES: Readonly<AdmittedRecord> =
  buildAdmittedProfiles();

/** Whether `profile` is one of the admitted registry's own objects. */
export const isAdmittedProfile = (
  profile: unknown,
): profile is AdmittedProfile =>
  typeof profile === "object" &&
  profile !== null &&
  ADMITTED_OBJECTS.has(profile);

/**
 * Refuses, loudly, a profile that is not one of the admitted registry's own
 * objects: a request path or a writer handed anything else is a bug, never
 * a reading to attempt.
 */
export const assertAdmittedProfile = (profile: AdmittedProfile): void => {
  const { jurisdiction } = profile;
  if (!isAdmittedProfile(profile)) {
    panic(
      `provision profile ${jurisdiction} is not an admitted registry profile`,
    );
  }
};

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
