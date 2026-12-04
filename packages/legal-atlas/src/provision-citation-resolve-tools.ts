/**
 * The provision citation readers over ANY profile, admitted or not: for
 * tests, tools and offline measurement. The ownership lint
 * (scripts/ownership/provision-citation-resolve-tools.ts) keeps every
 * shipped module off this entry. Request paths and writers use
 * `provision-citation-resolve`, which admits only the admitted registry's
 * own profiles.
 */
export {
  checkProvisionPathWithProfile,
  nominativeTitle,
  readAnchorCitation,
  readSectionSubdivisions,
  renderProvisionAnchor,
  renderSubdivisionCitation,
  resolveActCitation,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-core";
export {
  checkProvisionSelectionWithProfile,
  decodeProvisionSelectionWithProfile,
  encodeProvisionSelectionWithProfile,
} from "./provision-path-codec";
