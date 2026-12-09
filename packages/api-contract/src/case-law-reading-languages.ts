/**
 * Which language version of a multilingual decision a reader is shown.
 *
 * One order, owned here, for every surface that picks a version: the rows of
 * a list (their keywords and headnote), the link a row or a search hit opens,
 * the newest decisions shelf, the version an AI analysis is offered in, the
 * decision an identity lookup answers with, and the version an agent's search
 * hit or resolved decision stands as. The caller's language comes first, then
 * the languages of the jurisdictions they practise in, then English. A
 * decision in none of them is read in its own language, the language of the
 * case, which is the only authentic version of a CJEU decision.
 */

import { normalizeCaseLawLanguageSegment } from "./case-law-decision-route";

/**
 * The version read when none of the caller's own languages is among a
 * decision's versions: the one most readers of a multilingual corpus share.
 */
export const CASE_LAW_FALLBACK_READING_LANGUAGE = "en";

/** The most reading languages a request carries; the order stops mattering. */
export const CASE_LAW_READING_LANGUAGES_MAX = 8;

/**
 * Reading languages as a query parameter states them: the comma-separated
 * primary language subtags every order is made of, at most
 * `CASE_LAW_READING_LANGUAGES_MAX` of them.
 */
export const CASE_LAW_READING_LANGUAGES_PARAM_MAX_CHARS =
  CASE_LAW_READING_LANGUAGES_MAX * ",xxx".length - 1;
export const CASE_LAW_READING_LANGUAGES_PARAM_PATTERN = new RegExp(
  `^[a-z]{2,3}(?:,[a-z]{2,3}){0,${String(CASE_LAW_READING_LANGUAGES_MAX - 1)}}$`,
  "u",
);

/**
 * The official languages of a jurisdiction, by ISO 3166-1 alpha-2 code, the
 * most widely used first. A country absent here contributes no language: the
 * caller's language and English still apply.
 */
const OFFICIAL_LANGUAGES_BY_COUNTRY: Readonly<
  Record<string, readonly string[]>
> = {
  AT: ["de"],
  AU: ["en"],
  BE: ["nl", "fr", "de"],
  BG: ["bg"],
  BR: ["pt"],
  CA: ["en", "fr"],
  CH: ["de", "fr", "it"],
  CY: ["el"],
  CZ: ["cs"],
  DE: ["de"],
  DK: ["da"],
  EE: ["et"],
  ES: ["es"],
  FI: ["fi", "sv"],
  FR: ["fr"],
  GB: ["en"],
  GR: ["el"],
  HR: ["hr"],
  HU: ["hu"],
  IE: ["en", "ga"],
  IS: ["is"],
  IT: ["it"],
  LI: ["de"],
  LT: ["lt"],
  LU: ["fr", "de"],
  LV: ["lv"],
  MT: ["mt", "en"],
  NL: ["nl"],
  NO: ["nb"],
  NZ: ["en"],
  PL: ["pl"],
  PT: ["pt"],
  RO: ["ro"],
  SE: ["sv"],
  SI: ["sl"],
  SK: ["sk"],
  UA: ["uk"],
  US: ["en"],
};

/** `pt-BR` as `pt`: versions are compared by language, never by region. */
const primaryLanguage = (language: string | null | undefined): string | null =>
  normalizeCaseLawLanguageSegment(language)?.split("-")[0] ?? null;

/** The official languages of one jurisdiction; empty when none is recorded. */
export const jurisdictionLanguages = (countryCode: string): readonly string[] =>
  OFFICIAL_LANGUAGES_BY_COUNTRY[countryCode.trim().toUpperCase()] ?? [];

/**
 * A caller's languages, each once, bounded, and ending in English unless
 * they already name it: the fallback is part of every order, so the bound
 * never cuts it.
 */
const withFallback = (languages: readonly string[]): readonly string[] => {
  const bounded = [...new Set(languages)].slice(
    0,
    CASE_LAW_READING_LANGUAGES_MAX,
  );
  return bounded.includes(CASE_LAW_FALLBACK_READING_LANGUAGE)
    ? bounded
    : [
        ...bounded.slice(0, CASE_LAW_READING_LANGUAGES_MAX - 1),
        CASE_LAW_FALLBACK_READING_LANGUAGE,
      ];
};

type CaseLawReadingLanguagesInput = {
  /**
   * The caller's own language: the language the UI runs in, or the language
   * an agent asked for. Absent when the caller states none.
   */
  callerLanguage?: string | null | undefined;
  /** The caller's practice jurisdictions, as their organization stores them. */
  practiceJurisdictions?:
    readonly { countryCode: string; isPrimary: boolean }[] | undefined;
};

/**
 * The caller's languages, most preferred first, each once: their own
 * language, the languages of their practice jurisdictions (the primary one
 * first, the others in the order stored), then English. The
 * language of the case is not in it; it is the fallback for a decision in
 * none of them, which only the decision itself knows.
 */
export const caseLawReadingLanguages = ({
  callerLanguage,
  practiceJurisdictions = [],
}: CaseLawReadingLanguagesInput): readonly string[] => {
  const practised = [
    ...practiceJurisdictions.filter(({ isPrimary }) => isPrimary),
    ...practiceJurisdictions.filter(({ isPrimary }) => !isPrimary),
  ];
  const ordered = [
    primaryLanguage(callerLanguage),
    ...practised.flatMap(({ countryCode }) =>
      jurisdictionLanguages(countryCode),
    ),
  ].filter((language): language is string => language !== null);
  return withFallback(ordered);
};

/**
 * Reading languages as a request states them, normalized, bounded and
 * ending in English like every order: an unreadable entry is dropped, never
 * an error, because the order only ranks versions that all exist.
 */
export const parseCaseLawReadingLanguages = (
  value: readonly string[] | string | undefined,
): readonly string[] => {
  const entries = typeof value === "string" ? value.split(",") : (value ?? []);
  return withFallback(
    entries
      .map(primaryLanguage)
      .filter((language): language is string => language !== null),
  );
};

/**
 * Where a version stands in the reader's order: its reading language's
 * position, then the language of the case, then every other version. Lower is
 * preferred; versions that tie keep the order they came in.
 */
export const caseLawLanguageVersionRank = (
  language: string,
  {
    readingLanguages,
    caseLanguage,
  }: { readingLanguages: readonly string[]; caseLanguage?: string | null },
): number => {
  const primary = primaryLanguage(language);
  const position = primary === null ? -1 : readingLanguages.indexOf(primary);
  if (position !== -1) {
    return position;
  }
  const authentic = primaryLanguage(caseLanguage);
  return authentic !== null && authentic === primary
    ? readingLanguages.length
    : readingLanguages.length + 1;
};

/**
 * The version of a multilingual decision to show the reader: the best by
 * `caseLawLanguageVersionRank`, the first listed among equals. The caller
 * that knows which version is in the language of the case says so; one that
 * does not (a list row's alternates) passes the version the server already
 * chose by the same order. Null only when there is nothing to choose from.
 */
export const pickCaseLawLanguageVersion = <
  TVersion extends { language: string },
>(
  versions: readonly TVersion[],
  options: {
    readingLanguages: readonly string[];
    caseLanguage?: string | null;
  },
): TVersion | null => {
  let best: TVersion | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const version of versions) {
    const rank = caseLawLanguageVersionRank(version.language, options);
    if (rank < bestRank) {
      best = version;
      bestRank = rank;
    }
  }
  return best;
};

type GroupedLanguageVersion = {
  language: string;
  languageGroupKey: string | null;
  /** The language of the case, where the version's source states it. */
  caseLanguage: string | null;
};

/**
 * The rows with the version to read first in each language group in the
 * position of the group's first row, every other row keeping its place: for
 * a caller that folds a group into its first member, so the member that
 * stands for a decision is the one this order picks, never merely the
 * translation that sorted first. A row with no group is its own decision.
 */
export const caseLawLanguageVersionsFirst = <
  TRow extends GroupedLanguageVersion,
>(
  rows: readonly TRow[],
  { readingLanguages }: { readingLanguages: readonly string[] },
): TRow[] => {
  const groups = Map.groupBy(
    rows.filter(
      (row): row is TRow & { languageGroupKey: string } =>
        row.languageGroupKey !== null,
    ),
    (row) => row.languageGroupKey,
  );
  const ordered = [...rows];
  for (const members of groups.values()) {
    const [first] = members;
    const caseLanguage =
      members.find((member) => member.caseLanguage !== null)?.caseLanguage ??
      null;
    const best = pickCaseLawLanguageVersion(members, {
      readingLanguages,
      caseLanguage,
    });
    if (first === undefined || best === null || best === first) {
      continue;
    }
    ordered[rows.indexOf(first)] = best;
    ordered[rows.indexOf(best)] = first;
  }
  return ordered;
};
