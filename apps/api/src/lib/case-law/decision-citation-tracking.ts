import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import {
  citationTracking,
  trackedCitationCount,
} from "@stll/api-contract/citation-tracking";
import type { CitationTracking } from "@stll/api-contract/citation-tracking";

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
  const reaching = citingJurisdictionsReaching(country);
  return {
    incoming: citationTracking(
      [...reaching, ...jurisdictionsCitingUnresolved(country)],
      (citing) =>
        reaching.includes(citing) &&
        citationModeOf(citing) === CITATION_MODE.GRAPH,
    ),
    outgoing: citationTracking(
      [country],
      (citing) => citationModeOf(citing) === CITATION_MODE.GRAPH,
    ),
  };
};

/**
 * Jurisdictions whose citations in this direction are kept as text and never
 * linked to a decision. A citation to one of them that names no decision does
 * not show that the decision is missing.
 */
export const unlinkedCitationJurisdictions = (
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
