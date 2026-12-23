/**
 * The styles, by the guide each follows:
 * - `cz`: ISO 690 as Czech law faculties and journals print it.
 * - `eu`: the EU Interinstitutional Style Guide, sections 5.9.3 and 5.9.4.
 * - `oscola`: OSCOLA, 5th edition.
 * - `us-indigo`: The Indigo Book, 2nd edition, standard legal documents.
 */
export const CITATION_STYLE_IDS = ["cz", "eu", "oscola", "us-indigo"] as const;

export type CitationStyleId = (typeof CITATION_STYLE_IDS)[number];

const STYLE_BY_COUNTRY: ReadonlyMap<string, CitationStyleId> = new Map([
  ["CZ", "cz"],
  ["CZE", "cz"],
  ["EU", "eu"],
  ["GB", "oscola"],
  ["GBR", "oscola"],
  ["US", "us-indigo"],
  ["USA", "us-indigo"],
]);

/** The style of the source's own country; null where stella has none yet. */
export const citationStyleOfCountry = (
  country: string,
): CitationStyleId | null =>
  STYLE_BY_COUNTRY.get(country.toUpperCase()) ?? null;
