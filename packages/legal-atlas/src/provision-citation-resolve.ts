/**
 * The provision citation readers request paths and writers use. Every
 * reader here that takes a profile admits it first, in one place
 * (`admitted`): a profile that is not one of the admitted registry's own
 * objects is refused before any reader is compiled for it. The readers over
 * any profile live in `provision-citation-resolve-tools`, for tests, tools
 * and offline measurement; the ownership lint keeps shipped modules off
 * that entry and off the core.
 */
import type { Result } from "better-result";

import type { SectionUnit } from "./provision-citation-profile";
import {
  type AdmittedProfile,
  assertAdmittedProfile,
} from "./provision-citation-profiles";
import {
  checkProvisionPathWithProfile,
  nominativeTitle as nominativeTitleWithProfile,
  type NotCheckedByProfile,
  type ProfileChecked,
  type ProvisionPath,
  readSectionSubdivisions as readSectionSubdivisionsWithProfile,
  renderProvisionAnchor as renderProvisionAnchorWithProfile,
  renderSubdivisionCitation as renderSubdivisionCitationWithProfile,
  resolveActCitation as resolveActCitationWithProfile,
  resolveProvisionCitationWithProfile,
  sectionOffsetsWithProfile,
  sharedActNameSince as sharedActNameSinceWithProfile,
  type SubdivisionPath,
} from "./provision-citation-resolve-core";

export {
  anchorProvisionCitation,
  type NotCheckedByProfile,
  type ProfileChecked,
  type ProvisionPath,
  type ProvisionPathPart,
  type ProvisionPathRefusal,
  type ProvisionCitationResolution,
  type ResolvedProvisionCitation,
  type SubdivisionPath,
} from "./provision-citation-resolve-core";

/** The one gate every profile-taking reader below passes through. */
const admitted = (profile: AdmittedProfile): AdmittedProfile => {
  assertAdmittedProfile(profile);
  return profile;
};

type ReadOptions = {
  text: string;
  profile: AdmittedProfile;
  /** The date the citation is read for (ISO). */
  citedOn: string;
  /** Where the text comes from; prose unless stated. */
  context?: "typed-citation" | "prose";
};

/** A prose reader must split on the same designators the resolver recognizes. */
export const provisionSectionOffsets = (
  text: string,
  profile: AdmittedProfile,
) => sectionOffsetsWithProfile(text, admitted(profile));

/** One provision citation, read with an admitted profile. */
export const resolveProvisionCitation = (options: ReadOptions) =>
  resolveProvisionCitationWithProfile({
    ...options,
    profile: admitted(options.profile),
  });

/** One act citation, read with an admitted profile. */
export const resolveActCitation = (options: ReadOptions) =>
  resolveActCitationWithProfile({
    ...options,
    profile: admitted(options.profile),
  });

/** When a name acts bore in turn passed to its bearer, null if it never did. */
export const sharedActNameSince = (options: Omit<ReadOptions, "context">) =>
  sharedActNameSinceWithProfile({
    ...options,
    profile: admitted(options.profile),
  });

/** The subdivisions after a section number, read with an admitted profile. */
export const readSectionSubdivisions = (
  text: string,
  profile: AdmittedProfile,
  unit: SectionUnit | null = null,
): ProfileChecked<SubdivisionPath> | null =>
  readSectionSubdivisionsWithProfile(text, admitted(profile), unit);

/**
 * A provision path as its publisher's anchor, by an admitted profile: a
 * path the profile's check, resolver or subdivision reader produced.
 */
export const renderProvisionAnchor = (
  profile: AdmittedProfile,
  path: ProfileChecked<ProvisionPath>,
): Result<string, NotCheckedByProfile> =>
  renderProvisionAnchorWithProfile(admitted(profile), path);

/** A subdivision path the profile produced, as printed, by an admitted profile. */
export const renderSubdivisionCitation = (
  profile: AdmittedProfile,
  path: ProfileChecked<SubdivisionPath>,
): Result<string, NotCheckedByProfile> =>
  renderSubdivisionCitationWithProfile(admitted(profile), path);

/** A declined title back in the nominative, by an admitted profile. */
export const nominativeTitle = (
  name: string,
  profile: AdmittedProfile,
): string | null => nominativeTitleWithProfile(name, admitted(profile));

/** The path, where an admitted profile can spell it, or why not. */
export const checkProvisionPath = (
  profile: AdmittedProfile,
  path: ProvisionPath,
) => checkProvisionPathWithProfile(admitted(profile), path);
