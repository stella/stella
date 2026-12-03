import { and, eq, isNull, ne, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import {
  DOCUMENT_SUPPLEMENTS_METADATA_KEY,
  lockSupplementTarget,
} from "@/api/handlers/case-law/ingestion/supplement-composition";
import type { SafeId } from "@/api/lib/branded-types";

export type SupplementHolder = {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
};

/** Live composed holders of one explicit root; snapshot mode takes no locks. */
export const discoverDecisionSupplementHolders = async ({
  decisionId,
  scopedDb,
  consistency,
  maxRows,
}: {
  decisionId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
} & (
  | { consistency: "snapshot"; maxRows?: number }
  | { consistency: "docket-fenced"; maxRows?: never }
)): Promise<SupplementHolder[]> =>
  await scopedDb(async (tx) => {
    const erased = (
      await tx
        .select({
          sourceId: caseLawDecisions.sourceId,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          caseNumber: caseLawDecisions.caseNumber,
          court: caseLawDecisions.court,
          language: caseLawDecisions.language,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
        .limit(1)
    ).at(0);
    if (erased === undefined) {
      return [];
    }
    if (erased.sourceDocumentId === null) {
      return [];
    }
    // Erasure drains preceding compositions under the docket fence.
    // A read-only plan observes a snapshot without acquiring that lock.
    if (consistency === "docket-fenced") {
      await lockSupplementTarget(tx, {
        sourceId: erased.sourceId,
        court: erased.court,
        caseNumber: erased.caseNumber,
        language: erased.language,
      });
    }
    const composed = JSON.stringify([
      { sourceDocumentId: erased.sourceDocumentId },
    ]);
    const holders = tx
      .select({
        id: caseLawDecisions.id,
        sourceId: caseLawDecisions.sourceId,
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, erased.sourceId),
          eq(caseLawDecisions.caseNumber, erased.caseNumber),
          ne(caseLawDecisions.id, decisionId),
          isNull(caseLawDecisions.redactedAt),
          sql`${caseLawDecisions.metadata} -> ${DOCUMENT_SUPPLEMENTS_METADATA_KEY} @> ${composed}::text::jsonb`,
        ),
      );
    return maxRows === undefined ? await holders : await holders.limit(maxRows);
  });
