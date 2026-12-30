import { and, inArray, or, sql } from "drizzle-orm";

import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawFailureEvidenceRetryRecords,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readDecisionIdsWithRetiredTx } from "@/api/lib/case-law/decision-alias";
import { decisionParkIdentityRanges } from "@/api/lib/case-law/ingestion-failure-identity";
import { replayRawWrite, replayWrite } from "@/api/lib/case-law/replay-write";
import { PACKED_LOCATION_PREFIX } from "@/api/lib/legal-search/corpus-location";
import { writeCaseLawRedactionTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";

/**
 * Park every record another source held as an attachment to a decision the
 * erasure fence is taking down: a takedown covers every publisher's copy of
 * the decision, so the record is never written as a decision of its own,
 * and its metadata and stored pointers are cleared. Packed addresses are
 * denied in this transaction. The erasure's raw sweep owns standalone keys.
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
  const erasedIds = await readDecisionIdsWithRetiredTx(tx, decisionId);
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
  const evidence = caseLawIngestionFailureEvidence;
  // Inputs parked for this decision, under whatever id they came with. The
  // sources drive the read, since the evidence is keyed by source first.
  const parkedForDecision = sql`
    ${evidence.sourceId} IN (SELECT ${caseLawSources.id} FROM ${caseLawSources})
    AND (${sql.join(
      erasedIds
        .flatMap(decisionParkIdentityRanges)
        .map(
          ({ bare, prefix, end }) =>
            sql`(${evidence.recordIdentity} >= ${bare} AND ${evidence.recordIdentity} < ${end} AND (${evidence.recordIdentity} = ${bare} OR starts_with(${evidence.recordIdentity}, ${prefix})))`,
        ),
      sql` OR `,
    )})
  `;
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
    UNION
    SELECT ${evidence.sourceId}, ${evidence.sourceDocumentId}
    FROM ${evidence}
    WHERE ${parkedForDecision}
      AND NOT EXISTS (
        SELECT 1 FROM ${caseLawDecisions}
        WHERE ${caseLawDecisions.sourceId} = ${evidence.sourceId}
          AND ${caseLawDecisions.sourceDocumentId} = ${evidence.sourceDocumentId}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${caseLawDecisionSourceIdentities}
        WHERE ${caseLawDecisionSourceIdentities.sourceId} = ${evidence.sourceId}
          AND ${caseLawDecisionSourceIdentities.sourceDocumentId} = ${evidence.sourceDocumentId}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${caseLawHeldDecisionAttachments}
        WHERE ${caseLawHeldDecisionAttachments.sourceId} = ${evidence.sourceId}
          AND ${caseLawHeldDecisionAttachments.sourceDocumentId} = ${evidence.sourceDocumentId}
          AND ${caseLawHeldDecisionAttachments.hostDecisionId} IS NOT NULL
      )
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
          UNION
          SELECT ${evidence.sourceId}, ${evidence.recordIdentity}
          FROM ${evidence} WHERE ${parkedForDecision}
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
      sql`(${evidence.sourceId}, ${evidence.sourceDocumentId}) IN (${sourceDocuments})`,
    );
  // What is left is parked under an id another decision holds by now.
  await tx.delete(evidence).where(parkedForDecision);
  const heldByErasedHost = inArray(
    caseLawHeldDecisionAttachments.hostDecisionId,
    erasedIds,
  );
  const packed = await tx
    .select({
      body: caseLawHeldDecisionAttachments.documentBodyS3Key,
      raw: caseLawHeldDecisionAttachments.sourceRawS3Key,
    })
    .from(caseLawHeldDecisionAttachments)
    .where(
      and(
        heldByErasedHost,
        or(
          sql`starts_with(${caseLawHeldDecisionAttachments.documentBodyS3Key}, ${PACKED_LOCATION_PREFIX})`,
          sql`starts_with(${caseLawHeldDecisionAttachments.sourceRawS3Key}, ${PACKED_LOCATION_PREFIX})`,
        ),
      ),
    );
  await writeCaseLawRedactionTombstonesTx(tx, {
    decisionId,
    addresses: packed.flatMap(({ body, raw }) => [body, raw]),
  });
  await tx
    .update(caseLawHeldDecisionAttachments)
    .set(park.set)
    .where(and(heldByErasedHost, park.setWhere));
};
