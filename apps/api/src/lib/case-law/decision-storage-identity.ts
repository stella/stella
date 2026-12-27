import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { caseLawDecisionJudges, caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { removalFingerprint } from "@/api/lib/case-law/fallback-decision-identity";
import { replayWrite } from "@/api/lib/case-law/replay-write";

/** The caller holds the decision lock until the publication inputs are cleared. */
export const preserveRemovalFingerprintTx = async (
  tx: Transaction,
  row: typeof caseLawDecisions.$inferSelect,
) => {
  if (row.sourceDocumentId !== null || row.redactedAt !== null) {
    return 0;
  }
  const judges = caseLawDecisionJudges;
  const [roster] = await tx
    .select({
      entries: sql<unknown[]>`coalesce(jsonb_agg(jsonb_build_object(
      'role', ${judges.role}, 'nameAsPrinted', ${judges.nameAsPrinted}
    ) ORDER BY ${judges.position}, ${judges.role}, ${judges.nameKey}), '[]'::jsonb)`,
    })
    .from(judges)
    .where(eq(judges.decisionId, row.id))
    .limit(1);
  const entries = roster?.entries ?? panic("Missing judge aggregate");
  const proof = removalFingerprint({ ...row, judges: entries });
  const write = replayWrite(caseLawDecisions, {
    fallbackDocumentHash: proof.fallbackDocumentHash,
    fallbackPublicationHash: proof.fallbackPublicationHash,
    fallbackContentHash: proof.fallbackContentHash,
  });
  // audit: skip — part of the owning removal's case_law_index_jobs entry.
  const changed = await tx
    .update(caseLawDecisions)
    .set(write.set)
    .where(and(eq(caseLawDecisions.id, row.id), write.setWhere))
    .returning({ id: caseLawDecisions.id });
  return changed.length;
};
