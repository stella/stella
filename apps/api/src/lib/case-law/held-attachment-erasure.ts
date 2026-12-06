import { and, eq, inArray, sql } from "drizzle-orm";

import {
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawFailureEvidenceRetryRecords,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayRawWrite, replayWrite } from "@/api/lib/case-law/replay-write";

/**
 * Park every record another source held as an attachment to a decision the
 * erasure fence is taking down: a takedown covers every publisher's copy of
 * the decision, so the record is never written as a decision of its own,
 * and its metadata and raw pointer are dropped. Its raw payload sits under
 * the decision's own raw prefix, which the erasure's sweep deletes.
 *
 * Runs in the fence's transaction, which holds the decision's row; the
 * attach step locks the same row before it writes.
 */
export const parkAttachmentsOfErasedDecisionTx = async (
  tx: Transaction,
  decisionId: SafeId<"caseLawDecision">,
): Promise<void> => {
  // Its own id and every id retired into it, which an attachment made
  // before the merge still names.
  const retired = await tx
    .select({ id: caseLawDecisionAliases.retiredDecisionId })
    .from(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.canonicalDecisionId, decisionId));
  const park = replayWrite(
    caseLawHeldDecisionAttachments,
    {
      hostWithdrawnAt: sql`coalesce(${caseLawHeldDecisionAttachments.hostWithdrawnAt}, now())`,
      metadata: null,
      documentPart: null,
      documentBodyS3Key: null,
      documentBodySha256: null,
      matchEvidence: null,
      sourceRawS3Key: null,
      sourceRawContentType: null,
    },
    {
      modifiedAt: {
        column: caseLawHeldDecisionAttachments.updatedAt,
        value: new Date(),
      },
    },
  );
  const erasedIds = [decisionId, ...retired.map(({ id }) => id)];
  // Rejected observations of a known publisher identity belong to the same
  // takedown, including copies another source had already attached.
  const sourceDocuments = sql`
    SELECT ${caseLawDecisionSourceIdentities.sourceId} AS source_id,
           ${caseLawDecisionSourceIdentities.sourceDocumentId} AS source_document_id
    FROM ${caseLawDecisionSourceIdentities}
    WHERE ${inArray(caseLawDecisionSourceIdentities.decisionId, erasedIds)}
    UNION
    SELECT ${caseLawDecisions.sourceId}, ${caseLawDecisions.sourceDocumentId}
    FROM ${caseLawDecisions} WHERE ${inArray(caseLawDecisions.id, erasedIds)}
    UNION
    SELECT ${caseLawHeldDecisionAttachments.sourceId}, ${caseLawHeldDecisionAttachments.sourceDocumentId}
    FROM ${caseLawHeldDecisionAttachments} WHERE ${inArray(caseLawHeldDecisionAttachments.hostDecisionId, erasedIds)}
  `;
  // Reserve locks the ledger before the evidence row. Erasure takes the same
  // order and blanks the captured payload digest, keeping only a deny marker
  // for each stable record key and any explicit identities named by evidence.
  // audit: skip — GDPR redaction; the fence records it in case_law_index_jobs
  const records = caseLawFailureEvidenceRetryRecords;
  await replayRawWrite({
    table: records,
    values: { payloadHash: null, holdReason: "withdrawn" },
    predicate: sql`TRUE`,
    ctes: [
      { name: "publisher_documents", query: sourceDocuments },
      {
        name: "record_identities",
        query: sql`
          SELECT source_id, source_document_id AS identity
          FROM publisher_documents WHERE source_document_id IS NOT NULL
          UNION
          SELECT ${caseLawIngestionFailureEvidence.sourceId}, ${caseLawIngestionFailureEvidence.recordIdentity}
          FROM ${caseLawIngestionFailureEvidence}
          WHERE (${caseLawIngestionFailureEvidence.sourceId}, ${caseLawIngestionFailureEvidence.sourceDocumentId})
            IN (SELECT source_id, source_document_id FROM publisher_documents)
        `,
      },
    ],
    operation: {
      kind: "upsert",
      columns: [
        records.sourceId,
        records.recordKey,
        records.observationOrder,
        records.payloadHash,
        records.holdReason,
      ],
      source: sql`
        SELECT source_id, encode(sha256(convert_to(identity, 'UTF8')), 'hex'), 0, NULL, 'withdrawn'
        FROM record_identities
        ORDER BY source_id, 2
      `,
      target: [records.sourceId, records.recordKey],
    },
  }).execute({ kind: "drizzle", connection: tx });
  await tx
    .delete(caseLawIngestionFailureEvidence)
    .where(
      sql`(${caseLawIngestionFailureEvidence.sourceId}, ${caseLawIngestionFailureEvidence.sourceDocumentId}) IN (${sourceDocuments})`,
    );
  await tx
    .update(caseLawHeldDecisionAttachments)
    .set(park.set)
    .where(
      and(
        inArray(caseLawHeldDecisionAttachments.hostDecisionId, [
          decisionId,
          ...retired.map(({ id }) => id),
        ]),
        park.setWhere,
      ),
    );
};
