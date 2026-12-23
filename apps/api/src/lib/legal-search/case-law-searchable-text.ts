type CaseLawSearchTitleParts = { caseNumber: string; court: string };

type CaseLawSearchableTextParts = CaseLawSearchTitleParts & {
  ecli: string | null;
  identifiers: readonly string[];
  text: string;
};

/** The heading a decision is searched and previewed under. */
export const caseLawSearchTitle = ({
  caseNumber,
  court,
}: CaseLawSearchTitleParts): string => `${caseNumber} — ${court}`;

/**
 * The text a decision is searched and previewed by: its identifiers ahead of
 * its own words, so a hit found by reference shows the reference.
 */
export const caseLawSearchableText = ({
  caseNumber,
  court,
  ecli,
  identifiers,
  text,
}: CaseLawSearchableTextParts): string =>
  [caseNumber, ecli, ...identifiers, court, text].filter(Boolean).join(" ");
