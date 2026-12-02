export {
  isFdicCertificate,
  lookupFdicInstitution,
  normalizeFdicCertificate,
  searchFdicInstitutions,
} from "./client.js";
export { FdicUnavailableError, FdicValidationError } from "./errors.js";
export type { FdicInstitution } from "./types.js";
