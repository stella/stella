import { sql } from "drizzle-orm";

import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";

import { caseLawCitationKeyReopens } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { caseNumberMatchKey } from "@/api/lib/case-law/case-number-match-key";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { graphCitationReachFor } from "@/api/lib/case-law/citation-jurisdiction-policy";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";

type CitationKeyReopen = {
  decisionId: SafeId<"caseLawDecision">;
  citationKey: string;
  jurisdiction: CaseLawJurisdiction;
  decisionDate: string | null;
};

/** The graph gate orders enqueue against activation and completion. A successor
 * stays off the due index's runnable range until the active scan releases it.
 * A null date opens the time bound, but only a known date can admit a historical cue.
 * A write decides its own holder's links, so the scan contests them only once another
 * holder's change joins the event and clears the sole holder. */
export const enqueueCitationKeyReopens = async (
  tx: CitationGraphTransaction,
  holders: readonly CitationKeyReopen[],
): Promise<void> => {
  const keys = holders.flatMap((holder) =>
    graphCitationReachFor({ ...holder, identifierType: null }) === null
      ? []
      : [
          {
            match_key: caseNumberMatchKey(holder.citationKey),
            jurisdiction: holder.jurisdiction,
            decision_id: holder.decisionId,
            decision_date: holder.decisionDate,
          },
        ],
  );
  if (keys.length === 0) {
    return;
  }
  // audit: skip — derived citation queue committed with the resolution write
  await replayRawWrite({
    table: caseLawCitationKeyReopens,
    alias: "waiting",
    predicate: sql`true`,
    values: {
      decisionDate: sql`CASE
        WHEN waiting.decision_date IS NOT NULL AND excluded.decision_date IS NOT NULL
        THEN least(waiting.decision_date, excluded.decision_date) END`,
      earliestKnownDate: sql`least(waiting.earliest_known_date, excluded.earliest_known_date)`,
      soleHolderId: sql`CASE
        WHEN waiting.sole_holder_id = excluded.sole_holder_id
        THEN waiting.sole_holder_id END`,
    },
    operation: {
      kind: "upsert",
      columns: [
        caseLawCitationKeyReopens.matchKey,
        caseLawCitationKeyReopens.jurisdiction,
        caseLawCitationKeyReopens.decisionDate,
        caseLawCitationKeyReopens.earliestKnownDate,
        caseLawCitationKeyReopens.soleHolderId,
        caseLawCitationKeyReopens.nextAttemptAt,
      ],
      target: [
        caseLawCitationKeyReopens.matchKey,
        caseLawCitationKeyReopens.jurisdiction,
      ],
      targetWhere: sql`phase = 'queued'`,
      source: sql`
    SELECT k.match_key, k.jurisdiction,
           CASE WHEN bool_and(k.decision_date IS NOT NULL) THEN min(k.decision_date) END,
           min(k.decision_date),
           CASE WHEN count(DISTINCT k.decision_id) = 1 THEN (array_agg(k.decision_id))[1] END,
           CASE WHEN EXISTS (
             SELECT 1 FROM ${caseLawCitationKeyReopens} active
              WHERE active.match_key = k.match_key AND active.jurisdiction = k.jurisdiction
                AND active.phase <> 'queued'
           ) THEN 'infinity'::timestamptz ELSE now() END
      FROM jsonb_to_recordset(${JSON.stringify(keys)}::text::jsonb)
        AS k(match_key varchar, jurisdiction varchar, decision_id uuid, decision_date date)
     GROUP BY k.match_key, k.jurisdiction
     ORDER BY k.match_key, k.jurisdiction
      `,
    },
  }).execute({
    kind: "drizzle",
    connection: {
      execute: async (query) => await tx.execute(query.getSQL()),
    },
  });
};
