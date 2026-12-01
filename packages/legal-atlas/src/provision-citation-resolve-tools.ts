/**
 * The provision citation reader over ANY profile, admitted or not: for
 * tests, tools and offline measurement. No shipped workspace may import this
 * entry; a test scans every workspace's sources for it. Request paths and
 * writers use `resolveProvisionCitation` from `provision-citation-resolve`,
 * which refuses a profile the admission map does not admit.
 */
export { resolveProvisionCitationWithProfile } from "./provision-citation-resolve-core";
