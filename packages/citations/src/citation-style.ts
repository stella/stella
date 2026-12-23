import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";

/**
 * The styles, by the guide each follows:
 * - `cz`: ISO 690 as Czech law faculties and journals print it.
 * - `eu`: the EU Interinstitutional Style Guide, sections 5.9.3 and 5.9.4.
 * - `oscola`: OSCOLA, 5th edition.
 * - `us-indigo`: The Indigo Book, 2nd edition, standard legal documents.
 */
export const CITATION_STYLE_IDS = ["cz", "eu", "oscola", "us-indigo"] as const;

export type CitationStyleId = (typeof CITATION_STYLE_IDS)[number];

/**
 * The style for a country without a released one of its own, and for an
 * organization that names no country: the EU guide is published for every
 * official language of the Union, so it presumes no national convention.
 */
export const FALLBACK_CITATION_STYLE = "eu" satisfies ReleasedCitationStyleId &
  CitationStyleId;

/** By ISO 3166-1 alpha-2 code; a country not here takes the fallback. */
const STYLE_BY_COUNTRY: ReadonlyMap<string, ReleasedCitationStyleId> = new Map([
  ["CZ", "cz"],
  ["GB", "oscola"],
  ["IE", "oscola"],
  // Slovak publishers follow the same ISO 690 as Czech ones: the closest
  // released style until Slovakia has its own.
  ["SK", "cz"],
]);

type PracticeCountry = { countryCode: string; isPrimary: boolean };

/**
 * The style an organization's practice implies: that of its primary
 * jurisdiction, which is the first one where none is marked.
 */
export const citationStyleOfPractice = (
  jurisdictions: readonly PracticeCountry[],
): ReleasedCitationStyleId => {
  const primary =
    jurisdictions.find(({ isPrimary }) => isPrimary) ?? jurisdictions.at(0);
  return (
    STYLE_BY_COUNTRY.get(primary?.countryCode.toUpperCase() ?? "") ??
    FALLBACK_CITATION_STYLE
  );
};

/**
 * The style an organization cites in: the one it stored, else that of its
 * practice, so that an organization that never chose follows its country.
 */
export const citationStyleInUse = ({
  citationStyle,
  practiceJurisdictions,
}: {
  citationStyle: ReleasedCitationStyleId | null;
  practiceJurisdictions: Parameters<typeof citationStyleOfPractice>[0];
}): ReleasedCitationStyleId =>
  citationStyle ?? citationStyleOfPractice(practiceJurisdictions);
