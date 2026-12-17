// parser-output-unchanged: [case-law-citations] The new reach applies only to citations originating in Spain.
// parser-output-unchanged: [case-law-citations] The new ITA entry leaves existing jurisdictions and their outputs unchanged.
// parser-output-unchanged: [case-law-citations] adds the reach of a key change several decisions share, read by the reopen drain only; extracted citations are unchanged.
/**
 * Which decisions a citation written in one jurisdiction is allowed to reach.
 *
 * A case number is only unique inside its own court system, so the resolver
 * has to know whose corpus a citation may be matched against. That is not one
 * rule: a Czech judgment citing "C-106/89" means the Court of Justice, while
 * the same docket grammar in another national corpus means an unrelated case.
 * Encoding it as `cited.country = citing.country OR cited.country = 'EU'`
 * would bake one region's court hierarchy into the engine, and the next
 * jurisdiction with different supranational membership (or none) would have to
 * edit the resolver rather than declare a policy.
 *
 * So the engine knows only "join on the key, then filter candidates by the
 * citing jurisdiction's declared reach". Everything jurisdiction-flavoured
 * lives here, as a map that is total over `CaseLawJurisdiction`: adding a
 * jurisdiction to the adapter registry fails to compile until its reach is
 * declared, and a jurisdiction whose citations must not cross a border says so
 * by declaring an empty `alsoResolvesTo` rather than by being absent.
 *
 * What this file is deliberately NOT: a citation grammar. It says nothing
 * about how a docket, a neutral citation or a reporter reference is spelled;
 * that is `bareCitationKey`'s problem, and a jurisdiction whose citations are
 * not docket-shaped (UK `[2019] UKSC 15`, US `410 U.S. 113`) changes the key
 * function, not this policy.
 */

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import { CITATION_COURT_COUNTRIES } from "@/api/lib/case-law/citation-court-country";
import type { CitationCourtCountry } from "@/api/lib/case-law/citation-court-country";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";

export type CitationResolutionJurisdictionPolicy = {
  /**
   * Jurisdictions besides its own whose decisions a citation from here may
   * resolve to. Supranational courts a jurisdiction is subject to, so that
   * membership is a property of the member state rather than of the court.
   *
   * Empty means national-only: the common case, and the safe one, because a
   * key that matches across a border is a coincidence far more often than a
   * citation.
   */
  alsoResolvesTo: readonly CaseLawJurisdiction[];
  /**
   * Jurisdictions an unmarked citation from here may resolve to only where it
   * prints an ECLI. For a court whose own numbers are shaped like national
   * dockets: an application number of the European Court of Human Rights
   * ("40160/12") read as a bare key would meet unrelated files, while its
   * ECLI names the court itself.
   */
  alsoResolvesToByEcli: readonly CaseLawJurisdiction[];
  /**
   * Court countries outside its declared reach whose decisions a citation from
   * here may resolve to when its own text marks the cited court as that
   * state's (`cited_court_country`), read against
   * `CITATION_COURT_COUNTRY_HOLDINGS`.
   *
   * For neighbours whose courts share docket shapes: a bare key across that
   * border is a coincidence, the marker beside it is a citation.
   *
   * A marker is evidence of which court is cited, so it restricts as well as
   * opens: a marked citation reaches the named state's holding and nothing
   * else, whether that state is its own or a neighbour's. A docket no
   * decision of that state holds stays unmatched for a later arrival rather
   * than linking a same-numbered decision of another state. An unmarked
   * citation reaches the declared reach, as before markers were read.
   */
  alsoResolvesToWhenNamed: readonly CitationCourtCountry[];
};

type CourtCountryHolding = {
  /** The corpus that holds the state's courts' decisions. */
  jurisdiction: CaseLawJurisdiction;
  /** `YYYY-MM-DD`: the state's courts decided only before this day. */
  decidedBefore: string | null;
};

/**
 * Where the decisions of a court of each state a citation can name are held.
 *
 * Czechoslovak courts' decisions (the common state's supreme court and its
 * republics' before 1993) are held in the Czech corpus, which carries the
 * Supreme Court's collection with its predecessors; the Slovak corpus holds
 * none. So a Czechoslovak marker reaches the Czech corpus, and only decisions
 * dated before the common state ended: a later Czech decision under the same
 * number is another court's case, and one with no date is not known to be
 * Czechoslovak.
 */
export const CITATION_COURT_COUNTRY_HOLDINGS = {
  CZE: { jurisdiction: "CZE", decidedBefore: null },
  SVK: { jurisdiction: "SVK", decidedBefore: null },
  CSK: { jurisdiction: "CZE", decidedBefore: "1993-01-01" },
} as const satisfies Record<CitationCourtCountry, CourtCountryHolding>;

/**
 * EU membership is the member state's declaration, not the CJEU's. Austria,
 * Czechia, Hungary, Italy, Poland and Slovakia are all member states, so a citation
 * in any of their decisions can name a Court of Justice judgment; a CJEU
 * judgment citing a bare national docket is not a pattern this corpus can
 * honour, so by number `EU` reaches nothing but itself.
 *
 * Every European jurisdiction here, the Union's own courts included, cites
 * the European Court of Human Rights; each reaches it by ECLI alone.
 *
 * Czech and Slovak courts cite each other's decisions, and their dockets
 * share one grammar ("29 Cdo 3317/2007" can exist at both supreme courts),
 * so each reaches the other only where the text names the other's court.
 * Slovak courts also cite Czechoslovak decisions, which only the Czech
 * corpus holds; for a Czech citation those are home already.
 */
export const CITATION_RESOLUTION_JURISDICTION_POLICY = {
  AUT: {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: [],
  },
  BRA: {
    alsoResolvesTo: [],
    alsoResolvesToByEcli: [],
    alsoResolvesToWhenNamed: [],
  },
  ESP: {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: [],
  },
  COE: {
    alsoResolvesTo: [],
    alsoResolvesToByEcli: [],
    alsoResolvesToWhenNamed: [],
  },
  CZE: {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: ["SVK"],
  },
  EU: {
    alsoResolvesTo: [],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: [],
  },
  GBR: {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: [],
  },
  HUN: {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: [],
  },
  ITA: {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: [],
  },
  POL: {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: [],
  },
  SVK: {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: ["CZE", "CSK"],
  },
  USA: {
    alsoResolvesTo: [],
    alsoResolvesToByEcli: [],
    alsoResolvesToWhenNamed: [],
  },
} as const satisfies Record<
  CaseLawJurisdiction,
  CitationResolutionJurisdictionPolicy
>;

// parser-output-unchanged: [case-law-citations] CITES_UNRESOLVED only states how far incoming citations are read; no extraction or resolution reads it.
/**
 * Jurisdictions whose decisions cite the European Court of Human Rights while
 * the policy above resolves none of them by number: the convention states'
 * courts and the Court of Justice. An ECLI may still link one, so what cites a
 * decision of that court is known only in part.
 */
const CITES_UNRESOLVED = {
  AUT: ["COE"],
  BRA: [],
  COE: [],
  CZE: ["COE"],
  EU: ["COE"],
  GBR: ["COE"],
  HUN: ["COE"],
  POL: ["COE"],
  SVK: ["COE"],
  USA: [],
} as const satisfies Record<
  CaseLawJurisdiction,
  readonly CaseLawJurisdiction[]
>;

/** Jurisdictions that cite `cited` without their citations resolving to it. */
export const jurisdictionsCitingUnresolved = (
  cited: CaseLawJurisdiction,
): readonly CaseLawJurisdiction[] =>
  CASE_LAW_JURISDICTIONS.filter((citing) => {
    const unresolved: readonly CaseLawJurisdiction[] = CITES_UNRESOLVED[citing];
    return unresolved.includes(cited);
  });

/**
 * The jurisdictions a citation written in `jurisdiction` may resolve into,
 * own jurisdiction first. Derived rather than declared, so a policy cannot
 * accidentally omit the citing jurisdiction itself.
 */
export const resolvableJurisdictionsFrom = (
  jurisdiction: CaseLawJurisdiction,
): readonly CaseLawJurisdiction[] => [
  jurisdiction,
  ...CITATION_RESOLUTION_JURISDICTION_POLICY[jurisdiction].alsoResolvesTo,
];

/** The jurisdictions a citation of `identifierType` may resolve into. */
const jurisdictionsReachedBy = (
  jurisdiction: CaseLawJurisdiction,
  identifierType: DecisionIdentifierType | null,
): readonly CaseLawJurisdiction[] =>
  identifierType === DECISION_IDENTIFIER_TYPES.ECLI
    ? [
        ...resolvableJurisdictionsFrom(jurisdiction),
        ...CITATION_RESOLUTION_JURISDICTION_POLICY[jurisdiction]
          .alsoResolvesToByEcli,
      ]
    : resolvableJurisdictionsFrom(jurisdiction);

/**
 * The policy as `(citing jurisdiction, allowed cited jurisdictions)` rows, for
 * the resolver's SQL to join against.
 *
 * The whole map goes into the statement rather than the citing row's own entry
 * because a batch spans jurisdictions: each row picks up its own reach by
 * joining on the citing decision's country. A citing jurisdiction absent from
 * this list therefore drops out of the batch entirely instead of resolving
 * against a default, which is what makes an undeclared jurisdiction visible as
 * unexamined work rather than as silent misses.
 */
export const citationResolutionPolicyRows = (): readonly {
  jurisdiction: CaseLawJurisdiction;
  resolvesTo: readonly CaseLawJurisdiction[];
  /** The whole reach of a citation that prints an ECLI. */
  resolvesToByEcli: readonly CaseLawJurisdiction[];
}[] =>
  CASE_LAW_JURISDICTIONS.map((jurisdiction) => ({
    jurisdiction,
    resolvesTo: resolvableJurisdictionsFrom(jurisdiction),
    resolvesToByEcli: jurisdictionsReachedBy(
      jurisdiction,
      DECISION_IDENTIFIER_TYPES.ECLI,
    ),
  }));

/** One court country whose marker a citing jurisdiction reads, and where it reaches. */
export type CitationCourtCountryReach = {
  citing: CaseLawJurisdiction;
  courtCountry: CitationCourtCountry;
} & CourtCountryHolding;

/**
 * Every `(citing, court country)` pair whose marker reaches somewhere, with
 * the holding it reaches: the states whose holding lies in the citing
 * jurisdiction's declared reach, and those it reaches only when named. A
 * marker absent from these rows reaches nothing. The resolver's SQL joins a
 * citation to them on its citing country and its `cited_court_country`.
 */
export const citationCourtCountryReachRows =
  (): readonly CitationCourtCountryReach[] =>
    CASE_LAW_JURISDICTIONS.flatMap((citing) =>
      CITATION_COURT_COUNTRIES.flatMap((courtCountry) => {
        const holding = CITATION_COURT_COUNTRY_HOLDINGS[courtCountry];
        const named: readonly CitationCourtCountry[] =
          CITATION_RESOLUTION_JURISDICTION_POLICY[citing]
            .alsoResolvesToWhenNamed;
        return resolvableJurisdictionsFrom(citing).includes(
          holding.jurisdiction,
        ) || named.includes(courtCountry)
          ? [{ citing, courtCountry, ...holding }]
          : [];
      }),
    );

/**
 * The citing jurisdictions whose citations may resolve to a decision held in
 * `jurisdiction`: through the declared reach of `identifierType`, or through a
 * court country marker whose holding lies there.
 */
export const citingJurisdictionsReaching = (
  jurisdiction: CaseLawJurisdiction,
  identifierType: DecisionIdentifierType | null,
): readonly CaseLawJurisdiction[] => [
  ...new Set([
    ...CASE_LAW_JURISDICTIONS.filter((citing) =>
      jurisdictionsReachedBy(citing, identifierType).includes(jurisdiction),
    ),
    ...citationCourtCountryReachRows().flatMap(({ citing, ...holding }) =>
      holding.jurisdiction === jurisdiction ? [citing] : [],
    ),
  ]),
];

/** Whether a decision dated `decisionDate` falls inside a holding's dates. */
export const heldWithin = (
  { decidedBefore }: CourtCountryHolding,
  decisionDate: string | null,
): boolean =>
  decidedBefore === null ||
  (decisionDate !== null && decisionDate < decidedBefore);

/** Only graph citers can have stored rows to reopen. Named reach stays separate
 * so it never admits an unmarked citation across the same border. The reach is
 * that of citations printing `identifierType`; null reads as a case number. */
export const graphCitationReachFor = ({
  jurisdiction,
  decisionDate,
  identifierType,
}: {
  jurisdiction: CaseLawJurisdiction;
  decisionDate: string | null;
  identifierType: DecisionIdentifierType | null;
}) => {
  const citers = citingJurisdictionsReaching(
    jurisdiction,
    identifierType,
  ).filter((citing) => citationModeOf(citing) === CITATION_MODE.GRAPH);
  const citingCountries = citers.filter((citing) =>
    jurisdictionsReachedBy(citing, identifierType).includes(jurisdiction),
  );
  const courtCountryCues = citationCourtCountryReachRows().flatMap((reach) =>
    reach.jurisdiction === jurisdiction &&
    citers.includes(reach.citing) &&
    heldWithin(reach, decisionDate)
      ? [`${reach.citing}:${reach.courtCountry}`]
      : [],
  );
  return citingCountries.length === 0 && courtCountryCues.length === 0
    ? null
    : { citingCountries, courtCountryCues };
};

/**
 * The reach of several holders of one jurisdiction whose dates were kept only
 * as bounds. A cue every holder answers shares their common date bound. A
 * historical cue is answered only by a holder known to be dated inside it, so
 * its bound is the earliest known date, which an undated holder never opens.
 * The holders share a case number key, so the reach is a case number's.
 */
export const coalescedGraphCitationReachFor = ({
  jurisdiction,
  earliestKnownDate,
}: {
  jurisdiction: CaseLawJurisdiction;
  earliestKnownDate: string | null;
}) => {
  const reach = graphCitationReachFor({
    jurisdiction,
    decisionDate: earliestKnownDate,
    identifierType: null,
  });
  if (reach === null) {
    return null;
  }
  const undated = new Set(
    graphCitationReachFor({
      jurisdiction,
      decisionDate: null,
      identifierType: null,
    })?.courtCountryCues,
  );
  return {
    citingCountries: reach.citingCountries,
    courtCountryCues: reach.courtCountryCues.filter((cue) => undated.has(cue)),
    historicalCourtCountryCues: reach.courtCountryCues.filter(
      (cue) => !undated.has(cue),
    ),
  };
};

type CitationReachesOptions = {
  citing: CaseLawJurisdiction;
  /** The state the citation's text marked the cited court as belonging to. */
  courtCountry: CitationCourtCountry | null;
  /** What the citation prints; null reads as a case number. */
  identifierType: DecisionIdentifierType | null;
  holder: { jurisdiction: string; decisionDate: string | null };
};

/**
 * Whether a citation written in `citing` may resolve to `holder`: an
 * unmarked citation through the declared reach, a marked one through the
 * named state's holding only. The SQL resolver applies the same predicate
 * over `citationResolutionPolicyRows` and `citationCourtCountryReachRows`.
 */
export const citationReaches = ({
  citing,
  courtCountry,
  identifierType,
  holder,
}: CitationReachesOptions): boolean =>
  courtCountry === null
    ? jurisdictionsReachedBy(citing, identifierType).some(
        (jurisdiction) => jurisdiction === holder.jurisdiction,
      )
    : citationCourtCountryReachRows().some(
        (reach) =>
          reach.citing === citing &&
          reach.courtCountry === courtCountry &&
          reach.jurisdiction === holder.jurisdiction &&
          heldWithin(reach, holder.decisionDate),
      );
