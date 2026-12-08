import { stripUnicodeMarks } from "@stll/text-normalize";

import { documentMorphologyLanguage } from "./corpus-language";
import { stemLegalTerm } from "./stem";

/** A word without its accents and case: the last step of every comparison. */
export const foldTerm = (term: string): string =>
  stripUnicodeMarks(term, {
    form: "NFD",
    markClass: "combining",
  }).toLowerCase();

/**
 * How a word of a document is compared with a reader's word: by the stem
 * search indexes it under, in the document's own language, then folded, so
 * "nájemného" finds "nájemné" and "finanční asistenci" finds "finanční
 * asistence". A language without a stemmer compares folded surface words.
 *
 * One owner, so an in-document query over a decision and one over a statute
 * call the same words a match.
 */
export const documentTermMatcher = (
  language: string,
): ((token: string) => string) => {
  const morphology = documentMorphologyLanguage(language);
  return (token) =>
    foldTerm(morphology === null ? token : stemLegalTerm(token, morphology));
};
