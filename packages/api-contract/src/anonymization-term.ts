import { normalizeUnicode } from "@stll/text-normalize";

/** The form an anonymization term is stored in: trimmed and composed. */
export const normalizeAnonymizationTerm = (term: string): string =>
  normalizeUnicode(term.trim(), "NFC");

/**
 * Terms with one key are one term. Independent of the host's locale, so the
 * browser and the server always agree; the database's own lower case can
 * still differ, and its unique index has the last word.
 */
export const anonymizationTermKey = (term: string): string =>
  normalizeAnonymizationTerm(term).toLowerCase();
