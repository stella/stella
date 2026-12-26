import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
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

/** A decision or an act in the citation form of its own country. */
export const NATIONAL_CITATION_STYLE = "national" as const;

/** What a citation can be written in, by the name shown beside it. */
export type CitationStyleName =
  ReleasedCitationStyleId | typeof NATIONAL_CITATION_STYLE;

/**
 * The ISO 3166-1 alpha-2 code of an organization's primary jurisdiction, which
 * is the first one where none is marked; null where it names none.
 */
const countryOfPractice = (
  jurisdictions: readonly PracticeCountry[],
): string | null => {
  const primary =
    jurisdictions.find(({ isPrimary }) => isPrimary) ?? jurisdictions.at(0);
  return primary?.countryCode.toUpperCase() ?? null;
};

/** The released style of that jurisdiction; null where the country has none. */
const styleOfPractice = (
  jurisdictions: readonly PracticeCountry[],
): ReleasedCitationStyleId | null =>
  STYLE_BY_COUNTRY.get(countryOfPractice(jurisdictions) ?? "") ?? null;

/** The style that practice implies for literature. */
export const citationStyleOfPractice = (
  jurisdictions: readonly PracticeCountry[],
): ReleasedCitationStyleId =>
  styleOfPractice(jurisdictions) ?? FALLBACK_CITATION_STYLE;

type CitationStyleSettings = {
  /** What the person picked for themselves; null when nothing. */
  personal: ReleasedCitationStyleId | null;
  /** What an administrator picked for the organization; null when nothing. */
  organization: ReleasedCitationStyleId | null;
  practiceJurisdictions: readonly PracticeCountry[];
};

/** The style in use and what can be picked instead. */
export type ActiveCitationStyle<TName extends CitationStyleName> = {
  style: TName;
  choices: readonly TName[];
};

export type ActiveCitationStyles = {
  literature: ActiveCitationStyle<ReleasedCitationStyleId>;
  /** Decisions and acts. */
  primary: ActiveCitationStyle<CitationStyleName>;
};

/**
 * The styles a person cites in: their own pick, else the organization's, else
 * that of its country, for every kind of source. In a country without a style
 * of its own, literature takes the fallback and decisions and acts keep their
 * national form, which can then be picked again: it is the absence of a pick.
 */
export const citationStylesFor = ({
  organization,
  personal,
  practiceJurisdictions,
}: CitationStyleSettings): ActiveCitationStyles => {
  const shared = organization ?? styleOfPractice(practiceJurisdictions);
  return {
    literature: {
      style: personal ?? shared ?? FALLBACK_CITATION_STYLE,
      choices: RELEASED_CITATION_STYLE_IDS,
    },
    primary: {
      style: personal ?? shared ?? NATIONAL_CITATION_STYLE,
      choices:
        shared === null
          ? [NATIONAL_CITATION_STYLE, ...RELEASED_CITATION_STYLE_IDS]
          : RELEASED_CITATION_STYLE_IDS,
    },
  };
};

/** A style an administrator can pick, and what is stored for it. */
export type OrganizationStyleChoice = {
  style: CitationStyleName;
  /** Null for what the country implies: the organization then follows it. */
  stored: ReleasedCitationStyleId | null;
};

/**
 * What an administrator sees and picks. The country's own style, or the
 * national form where it has none, is the absence of a stored pick.
 */
export const organizationStyleChoices = ({
  organization,
  practiceJurisdictions,
}: Omit<CitationStyleSettings, "personal">): {
  /** The country whose national form is meant; null when none is named. */
  country: string | null;
  style: CitationStyleName;
  choices: readonly OrganizationStyleChoice[];
} => {
  const own = styleOfPractice(practiceJurisdictions);
  const released = RELEASED_CITATION_STYLE_IDS.map((style) => ({
    style,
    stored: style === own ? null : style,
  }));
  return {
    country: countryOfPractice(practiceJurisdictions),
    style: organization ?? own ?? NATIONAL_CITATION_STYLE,
    choices:
      own === null
        ? [{ style: NATIONAL_CITATION_STYLE, stored: null }, ...released]
        : released,
  };
};
