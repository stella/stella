import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import {
  citationTracking,
  trackedCitationCount,
} from "@stll/api-contract/citation-tracking";
import type { CitationTracking } from "@stll/api-contract/citation-tracking";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  citingJurisdictionsReaching,
  jurisdictionsCitedUnresolved,
  jurisdictionsCitingUnresolved,
} from "@/api/lib/case-law/citation-jurisdiction-policy";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";

export type DecisionCitationTracking = {
  /** The decisions that could cite one decided in this country. */
  incoming: CitationTracking;
  /** What a decision of this country cites. */
  outgoing: CitationTracking;
};

/**
 * How far the citations to and from a country's decisions are kept in the
 * citation graph, which every count, list and summary of them reads.
 */
export const decisionCitationTracking = (
  country: string,
): DecisionCitationTracking => {
  if (!isCaseLawJurisdiction(country)) {
    return { incoming: "not_tracked", outgoing: "not_tracked" };
  }
  // An ECLI reaches every jurisdiction a docket does and more: a country it
  // alone reaches may cite this one, but its citations by number stay unread.
  // A court named beside a docket is a number too, so a country reaching this
  // one only with the court named still counts as read.
  const reachingByEcli = citingJurisdictionsReaching(
    country,
    DECISION_IDENTIFIER_TYPES.ECLI,
  );
  const reachingByAny = citingJurisdictionsReaching(country, null);
  return {
    incoming: citationTracking(
      reachingByEcli,
      (citing) =>
        reachingByAny.includes(citing) &&
        citationModeOf(citing) === CITATION_MODE.GRAPH,
    ),
    outgoing: citationTracking(
      [country],
      (citing) => citationModeOf(citing) === CITATION_MODE.GRAPH,
    ),
  };
};

/**
 * Jurisdictions whose citations in this direction link to a decision only
 * where they print an ECLI; one by number is kept as text. Such a citation
 * naming no decision does not show that the decision is missing.
 */
export const ecliOnlyCitationJurisdictions = (
  country: string,
  direction: "incoming" | "outgoing",
): readonly CaseLawJurisdiction[] => {
  if (!isCaseLawJurisdiction(country)) {
    return [];
  }
  return direction === "incoming"
    ? jurisdictionsCitingUnresolved(country)
    : jurisdictionsCitedUnresolved(country);
};

type ServedCitationCountOptions = { country: string; count: number };

/** How many decisions cite one, as any answer states it. */
export const servedCitationCount = ({
  country,
  count,
}: ServedCitationCountOptions): number | null =>
  trackedCitationCount(count, decisionCitationTracking(country).incoming);
