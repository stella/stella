/**
 * The owner's stored form of a national provision path: its schema, the
 * selection a citation adds to it (`sentence`, `openEnded`), and one
 * canonical encoding in a versioned envelope. Both directions check the
 * complete selection against an admitted profile with one checker: what
 * cannot be read back is never written, and stored bytes that are not the
 * canonical encoding of a selection the profile can spell are refused.
 */
import type { Result } from "better-result";

import {
  type AdmittedProfile,
  assertAdmittedProfile,
} from "./provision-citation-profiles";
import type { ProfileChecked } from "./provision-citation-resolve";
import {
  checkProvisionSelectionWithProfile,
  decodeProvisionSelectionWithProfile,
  encodeProvisionSelectionWithProfile,
  type ProvisionSelectionData,
  type ProvisionSelectionDecodeError,
  type ProvisionSelectionEncodeError,
  type ProvisionSelectionProblem,
} from "./provision-path-codec";

export { provisionDesignatorSchema } from "@stll/legal-ast/provision-reference";
export {
  checkEuSelection,
  EU_PATH_LEVELS,
  EU_PATH_ROOTS,
  type EuPathLevel,
  type EuPathProblem,
  type EuPathRoot,
  euPathAnchor,
  type EuSelectionData,
  euSelectionSchema,
  parseEuPathAnchor,
} from "./eu-provision-path";
export {
  decodeEuSelectionWire,
  decodeProvisionSelectionWire,
  encodeEuSelectionWire,
  encodeProvisionSelectionWire,
  EU_PATH_KIND,
  type EuSelectionDecodeError,
  type EuSelectionEncodeError,
  MAX_STORED_SELECTION_BYTES,
  PROVISION_SELECTION_VERSION,
  type ProvisionPathData,
  provisionPathSchema,
  type ProvisionSelectionData,
  type ProvisionSelectionDecodeError,
  type ProvisionSelectionEncodeError,
  type ProvisionSelectionProblem,
  provisionSelectionSchema,
  SECTION_PATH_KIND,
} from "./provision-path-codec";
export type { ProfileChecked } from "./provision-citation-resolve";
export { readCanonicalRoman } from "./roman-numeral";

/** The stored form of a selection an admitted profile can spell, or why not. */
export const encodeProvisionSelection = (
  profile: AdmittedProfile,
  selection: ProvisionSelectionData,
): Result<string, ProvisionSelectionEncodeError> => {
  assertAdmittedProfile(profile);
  return encodeProvisionSelectionWithProfile(profile, selection);
};

/**
 * A stored selection read for an admitted profile: ok, `unknown-variant`
 * (a newer version or kind: degrade that target), or `malformed`.
 */
export const decodeProvisionSelection = (
  profile: AdmittedProfile,
  raw: unknown,
): Result<
  ProfileChecked<ProvisionSelectionData>,
  ProvisionSelectionDecodeError
> => {
  assertAdmittedProfile(profile);
  return decodeProvisionSelectionWithProfile(profile, raw);
};

/**
 * Whether an admitted profile can spell a selection read from its stored
 * form (`decodeProvisionSelectionWire`): the same check its encoder and
 * decoder make. A refusal is typed; the caller degrades that one target.
 */
export const checkProvisionSelection = (
  profile: AdmittedProfile,
  selection: ProvisionSelectionData,
): Result<
  ProfileChecked<ProvisionSelectionData>,
  ProvisionSelectionProblem
> => {
  assertAdmittedProfile(profile);
  return checkProvisionSelectionWithProfile(profile, selection);
};
