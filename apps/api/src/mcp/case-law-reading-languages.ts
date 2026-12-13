import {
  caseLawReadingLanguages,
  pickCaseLawLanguageVersion,
} from "@stll/api-contract/case-law-reading-languages";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";

import { loadPracticeJurisdictions } from "@/api/lib/db/practice-jurisdictions";

/**
 * An agent's reading languages (`caseLawReadingLanguages`): the language it
 * asked for, then the languages of its organization's practice
 * jurisdictions, then English. An agent states no UI language; the
 * organization's jurisdictions are the locale the server knows of it.
 */
export const mcpCaseLawReadingLanguages = async (
  context: Parameters<typeof loadPracticeJurisdictions>[0],
  callerLanguage?: string | null,
): Promise<readonly string[]> =>
  caseLawReadingLanguages({
    callerLanguage,
    practiceJurisdictions: await loadPracticeJurisdictions(context),
  });

/** One language version of a hit's decision, as its alternates list it. */
type HitLanguageVersion = {
  id: string;
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  court: string;
  decisionDate: string | null;
  language: string;
  slug: string | null;
};

type ShowableHit = Omit<HitLanguageVersion, "id"> & {
  decisionId: string;
  sourceUrl: string | null;
  languageAlternates: readonly HitLanguageVersion[];
};

/**
 * A search hit as the version its caller reads first
 * (`pickCaseLawLanguageVersion` over the matched version and its alternates,
 * the matched one standing among equals). The decision is the same; the
 * snippet stays the one that matched. No reading languages leaves the hit as
 * matched.
 */
export const hitInReadingLanguage = <THit extends ShowableHit>(
  hit: THit,
  readingLanguages: readonly string[] | null,
): THit => {
  const picked =
    readingLanguages === null
      ? null
      : pickCaseLawLanguageVersion(
          [
            { id: hit.decisionId, language: hit.language },
            ...hit.languageAlternates,
          ],
          { readingLanguages },
        );
  const version =
    picked === null || picked.id === hit.decisionId
      ? undefined
      : hit.languageAlternates.find(({ id }) => id === picked.id);
  return version === undefined
    ? hit
    : {
        ...hit,
        decisionId: version.id,
        caseNumber: version.caseNumber,
        caseNumberType: version.caseNumberType,
        court: version.court,
        decisionDate: version.decisionDate,
        language: version.language,
        slug: version.slug,
        // The alternates read carries no publisher link; the reader URL and
        // the decision read give this version's own.
        sourceUrl: null,
      };
};
