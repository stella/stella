/**
 * The queue columns of a decision whose document is fetched later: attempts,
 * a reader's request, and the captured raw pointers.
 *
 * Apart from `sk-document-backfill.ts` because a public read records demand
 * and must not reach the module that downloads the document.
 */

import type { SQL } from "drizzle-orm";
import { and, eq, isNull, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { citationTextRevisionFingerprintSql } from "@/api/lib/case-law/citation-text-revision";
import { decisionTextReadableSql } from "@/api/lib/case-law/decision-text-availability";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  movedPackDecisionIds,
  packPointerChange,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type { CapturedSkDocumentRaw } from "@/api/lib/legal-search/sk-document-raw";

type WriteDeferredDocumentStateOptions = {
  set: {
    documentFetchRequestedAt?: SQL;
    documentFetchAttempts?: number | SQL;
    raw?: CapturedSkDocumentRaw;
  };
  where: SQL | undefined;
};

/**
 * The deferred queue's writer of attempts, requests and captured raw pointers.
 * These observations preserve the decision's public freshness timestamp.
 * Returns the ids it changed; a row already holding the values is skipped.
 */
export const writeDeferredDocumentState = async (
  tx: Transaction,
  { set, where }: WriteDeferredDocumentStateOptions,
): Promise<{ id: SafeId<"caseLawDecision"> }[]> => {
  const write = replayWrite(caseLawDecisions, {
    documentFetchRequestedAt: set.documentFetchRequestedAt,
    documentFetchAttempts: set.documentFetchAttempts,
    sourceRawS3Key: set.raw?.sourceRawS3Key,
    sourceRawContentType: set.raw?.sourceRawContentType,
    updatedAt: sql`${caseLawDecisions.updatedAt}`,
  });
  // audit: skip — queue bookkeeping on public case-law rows; no user action
  const updated = await tx
    .update(caseLawDecisions)
    .set(write.set)
    .where(and(where, write.setWhere))
    .returning(packPointerChange);
  await recordCorpusPackRefsTx(tx, movedPackDecisionIds(updated));
  return updated;
};

/**
 * Record that a reader asked for this document. Only the first request
 * is kept: the queue orders by it, and refreshing the timestamp on every
 * view would send a popular decision to the back of its own tier.
 */
export type DocumentFetchRequest = {
  decisionId: SafeId<"caseLawDecision">;
  /** The document revision and URL observed by the reader. */
  textRevisionFingerprint: string;
  documentUrl: string | null;
};

type RecordDocumentFetchRequestOptions = DocumentFetchRequest & {
  scopedDb: ScopedDb;
};

export const recordDocumentFetchRequest = async ({
  decisionId,
  textRevisionFingerprint,
  documentUrl,
  scopedDb,
}: RecordDocumentFetchRequestOptions): Promise<void> => {
  await scopedDb(
    async (tx) =>
      await writeDeferredDocumentState(tx, {
        set: { documentFetchRequestedAt: sql`now()` },
        where: and(
          eq(caseLawDecisions.id, decisionId),
          sql`${citationTextRevisionFingerprintSql({
            contentHash: caseLawDecisions.contentHash,
            sections: caseLawDecisions.sections,
          })} = ${textRevisionFingerprint}`,
          sql`${caseLawDecisions.documentUrl} IS NOT DISTINCT FROM ${documentUrl}`,
          decisionTextReadableSql(caseLawDecisions),
          loadableDecisionSql(),
          isNull(caseLawDecisions.documentFetchRequestedAt),
        ),
      }),
  );
};
