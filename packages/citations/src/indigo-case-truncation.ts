import { STATES } from "./indigo-court";
import { PLACES } from "./indigo-places";

/*
 * The Indigo Book, 2nd edition, R11.5: what a case name leaves out in every
 * context. Only what the words themselves settle is here. Whether a party is
 * a person cited by surname (R11.5.1), a union whose name runs on (R11.5.14)
 * or a ship sued under its own name (R11.5.12) is not in the name, so those
 * names stay as stored.
 */

const PLACE_NAMES: ReadonlySet<string> = new Set([
  "United States",
  ...Object.keys(STATES),
  ...Object.keys(PLACES),
]);

const isPlaceName = (name: string): boolean => PLACE_NAMES.has(name);

/** A state as a party, once `truncatedCaseName` left "State of" out. */
export const isStateName = (name: string): boolean =>
  Object.hasOwn(STATES, name);

/** R11.5.3: the agencies and organizations the rule itself names. */
const INITIALISMS = new Map([
  ["American Civil Liberties Union", "ACLU"],
  ["Federal Bureau of Investigation", "FBI"],
  ["Federal Communications Commission", "FCC"],
  ["National Aeronautics and Space Administration", "NASA"],
  ["Securities and Exchange Commission", "SEC"],
]);

const ALIAS_RE = /,? (?:a|d|f|n|p)\/(?:b|k)\/a .*$/u;
const OTHER_PARTIES_RE = /,? et al\.?$/u;
/** R11.5.6: a second mark of a business after "Co." or "Inc." */
const SECOND_BUSINESS_MARK_RE =
  /(?<=\b(?:Company|Co\.|Corporation|Corp\.|Incorporated|Inc\.)),? (?:Inc\.|Incorporated|L\.?L\.?C\.?|L\.?L\.?P\.?|Limited|Ltd\.)$/u;
const RELATOR_RE = / on (?:behalf|(?:the )?relation) of /gu;
/** R11.5.10: a municipal phrase goes unless it opens the party. */
const INNER_MUNICIPALITY_RE =
  /(?<=[^ ] )(?<! ex rel\. )(?:the )?(?:City|Borough|Town|Township|Village) of (?=\p{Lu})/gu;
const TRAILING_PLACE_RE = /, (?<place>[^,]+)$/u;
const LEADING_ARTICLE_RE = /^The (?!King$|Queen$)/u;
/** R11.5.8. */
const UNITED_STATES_RE = /^(?:U\. ?S\.|United States)(?: of America)?$/u;
const REVENUE_COMMISSIONER_RE =
  /^Commissioner of (?:the )?Internal Revenue(?: Service)?$/u;

const STATE_NAMES = new Map(
  Object.entries(STATES).flatMap(([name, abbreviation]) => [
    [name, { abbreviation, name }],
    [abbreviation, { abbreviation, name }],
  ]),
);
const GOVERNMENT_RE =
  /^(?<body>State|Commonwealth|People)(?: of the (?:State|Commonwealth))? of (?:the )?(?<rest>.+)$/u;

/**
 * R11.5.9: "State of Washington" is "Washington" outside that state's courts
 * and "State" in them. A body of the state keeps the state's name.
 */
const truncatedGovernment = (party: string, courtOf: string | null): string => {
  const { body, rest } = GOVERNMENT_RE.exec(party)?.groups ?? {};
  if (body === undefined || rest === undefined) {
    return party;
  }
  for (const [written, { abbreviation, name }] of STATE_NAMES) {
    if (rest === written) {
      return abbreviation === courtOf ? body : name;
    }
    if (rest.startsWith(`${written} ex rel. `) && abbreviation === courtOf) {
      return `${body}${rest.slice(written.length)}`;
    }
    if (rest.startsWith(`${written} `)) {
      return `${name}${rest.slice(written.length)}`;
    }
  }
  return party;
};

const withoutTrailingPlace = (party: string): string => {
  const place = TRAILING_PLACE_RE.exec(party)?.groups?.["place"];
  return place !== undefined && (isPlaceName(place) || STATE_NAMES.has(place))
    ? party.replace(TRAILING_PLACE_RE, "")
    : party;
};

const truncatedParty = (party: string, courtOf: string | null): string => {
  const named = withoutTrailingPlace(
    party
      .replace(ALIAS_RE, "")
      .replace(OTHER_PARTIES_RE, "")
      .replace(SECOND_BUSINESS_MARK_RE, "")
      .replaceAll(RELATOR_RE, " ex rel. "),
  )
    .replace(LEADING_ARTICLE_RE, "")
    .replaceAll(INNER_MUNICIPALITY_RE, "");
  if (UNITED_STATES_RE.test(named)) {
    return "United States";
  }
  if (REVENUE_COMMISSIONER_RE.test(named)) {
    return "Commissioner";
  }
  return INITIALISMS.get(named) ?? truncatedGovernment(named, courtOf);
};

const PARTIES_SEPARATOR_RE = / vs?\.? /u;
const PROCEDURAL_RE =
  /^(?:In the matter of|In re:?|Matter of|(?:In the )?Petition of) /iu;

/**
 * A case name as R11.5 shortens it. A name without two sides keeps its "The":
 * it is a name the case is known by ("The Railroad Commission Cases").
 */
export const truncatedCaseName = (
  name: string,
  courtOf: string | null,
): string => {
  const sides = name.split(PARTIES_SEPARATOR_RE);
  return sides.length === 1
    ? name.replace(PROCEDURAL_RE, "In re ").replace(OTHER_PARTIES_RE, "")
    : sides.map((side) => truncatedParty(side, courtOf)).join(" v. ");
};
