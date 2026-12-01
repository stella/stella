/**
 * The provision citation readers request paths use. Every reader here that
 * takes a profile to resolve a citation takes an admitted one; the reader
 * over any profile lives in `provision-citation-resolve-tools`, for tests,
 * tools and offline measurement, and no shipped code imports it.
 */
export {
  anchorProvisionCitation,
  nominativeTitle,
  type ProvisionCitationResolution,
  readSectionSubdivisions,
  renderProvisionAnchor,
  renderSubdivisionCitation,
  resolveActCitation,
  type ResolvedProvisionCitation,
  resolveProvisionCitation,
  type SubdivisionPath,
} from "./provision-citation-resolve-core";
