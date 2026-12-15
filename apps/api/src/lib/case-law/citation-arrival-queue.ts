/**
 * The citation arrival queue's write side: a decision write records the
 * identifiers it moved, in its own transaction, for the next drain
 * (`handlers/case-law/citation-arrivals.ts`) to reopen what they can answer.
 */
import { sql } from "drizzle-orm";

import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import { caseLawCitationArrivals } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { caseNumberMatchKey } from "@/api/lib/case-law/case-number-match-key";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { graphCitationReachFor } from "@/api/lib/case-law/citation-jurisdiction-policy";
import type { CitationArrival } from "@/api/lib/case-law/citation-resolution";

export type DecisionIdentifiersArrival = {
  /** The holder now; null for identifiers no decision holds any more. */
  decisionId: SafeId<"caseLawDecision"> | null;
  jurisdiction: CaseLawJurisdiction;
  decisionDate: string | null;
  identifiers: readonly {
    type: DecisionIdentifierType;
    normalizedValue: string;
  }[];
};

/** A decision's identifiers as arrivals, one per identity. */
export const citationArrivalsOf = ({
  decisionId,
  jurisdiction,
  decisionDate,
  identifiers,
}: DecisionIdentifiersArrival): CitationArrival[] => {
  const arrivals = new Map<string, CitationArrival>();
  for (const { type, normalizedValue } of identifiers) {
    const matchKey = caseNumberMatchKey(normalizedValue);
    arrivals.set(JSON.stringify([type, matchKey]), {
      decisionId,
      type,
      matchKey,
      jurisdiction,
      decisionDate,
    });
  }
  return [...arrivals.values()];
};

/**
 * Record a decision write's arrivals, in the write's own transaction, for the
 * next drain; one statement for every decision the write moved. Nothing is
 * reopened here: the write commits without touching a citation it does not
 * own.
 */
export const enqueueCitationArrivals = async (
  tx: CitationGraphTransaction,
  decisions: readonly DecisionIdentifiersArrival[],
): Promise<number> => {
  const arrivals = decisions.flatMap(citationArrivalsOf).filter(
    ({ type, jurisdiction, decisionDate }) =>
      graphCitationReachFor({
        jurisdiction,
        decisionDate,
        identifierType: type,
      }) !== null,
  );
  if (arrivals.length === 0) {
    return 0;
  }
  // audit: skip — derived public case-law citation queue, not a user action
  await tx.execute(sql`
    INSERT INTO ${caseLawCitationArrivals} (
      decision_id, identifier_type, match_key, jurisdiction, decision_date
    )
    SELECT a.decision_id, a.identifier_type, a.match_key, a.jurisdiction,
           a.decision_date
      FROM jsonb_to_recordset(${JSON.stringify(
        arrivals.map(
          ({ decisionId, type, matchKey, jurisdiction, decisionDate }) => ({
            decision_id: decisionId,
            identifier_type: type,
            match_key: matchKey,
            jurisdiction,
            decision_date: decisionDate,
          }),
        ),
      )}::text::jsonb) AS a(
        decision_id uuid,
        identifier_type varchar,
        match_key varchar,
        jurisdiction varchar,
        decision_date date
      )
  `);
  return arrivals.length;
};
