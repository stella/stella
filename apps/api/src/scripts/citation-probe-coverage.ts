import { stripCitationPrefix } from "@stll/legal-ast/citation-prefix";

import {
  bareCitationKey,
  extractCitations,
} from "@/api/handlers/case-law/ingestion/citation-extractor";

/**
 * The bare case number, also when the prefix doubles its abbreviation dot
 * (`sygn.. I Ca 1/11`).
 */
const stripCitePrefix = (text: string): string =>
  stripCitationPrefix(text.replace(/^(\s*sygn)\.{2,3}/iu, "$1."));

/** Whether an extracted citation already accounts for a probe candidate. */
export const citationCoverage = (
  extractedCitationTexts: readonly string[],
): ((candidate: string) => boolean) => {
  const extractedKeys = new Set(extractedCitationTexts.map(bareCitationKey));
  return (candidate) => {
    if (extractedCitationTexts.some((text) => candidate.startsWith(text))) {
      return true;
    }
    // The extractor may store a case number without the prefix the candidate
    // carries, so both sides are compared bare.
    const bareCandidate = stripCitePrefix(candidate);
    return extractCitations([{ index: 0, text: candidate }]).some(
      (citation) =>
        bareCandidate.startsWith(stripCitePrefix(citation.citationText)) &&
        extractedKeys.has(bareCitationKey(citation.citationText)),
    );
  };
};
