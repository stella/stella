import { and, eq, sql } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { removalFingerprint } from "@/api/lib/case-law/fallback-decision-identity";
import { replayWrite } from "@/api/lib/case-law/replay-write";

/** The caller holds the decision lock until the publication inputs are cleared. */
export const preserveRemovalFingerprintTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  row: typeof caseLawDecisions.$inferSelect,
) => {
  if (row.sourceDocumentId !== null || row.redactedAt !== null) {
    return 0;
  }
  const proof = removalFingerprint(row);
  // The graph gate excludes competing claims even before the unique index
  // is built. A duplicate keeps its document proof behind the existing owner.
  const claim = proof.fallbackContentHash;
  const fallbackContentHash =
    proof.type === "uncertain" ||
    claim === null ||
    row.fallbackContentHash !== null
      ? claim
      : sql`CASE WHEN NOT EXISTS (
          SELECT FROM ${caseLawDecisions}
          WHERE ${caseLawDecisions.sourceId} = ${row.sourceId}
            AND ${caseLawDecisions.sourceDocumentId} IS NULL
            AND ${caseLawDecisions.fallbackContentHash} = ${claim}
        ) THEN ${claim} END`;
  const write = replayWrite(caseLawDecisions, {
    fallbackDocumentHash: proof.fallbackDocumentHash,
    fallbackPublicationHash: proof.fallbackPublicationHash,
    fallbackContentHash,
  });
  // audit: skip — part of the owning removal's case_law_index_jobs entry.
  const changed = await tx
    .update(caseLawDecisions)
    .set(write.set)
    .where(and(eq(caseLawDecisions.id, row.id), write.setWhere))
    .returning({ id: caseLawDecisions.id });
  return changed.length;
};
