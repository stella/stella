import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import type { CheckPublisherProceedings } from "@stll/case-law-ingestion-core/ingestion-types";
import { mapWithConcurrency } from "@stll/concurrency";
import { ConcurrentModificationError } from "@stll/errors/concurrent-modification-error";
import { CZ_ISIR_METADATA_KEY } from "@stll/legal-ast/cz-isir-decision";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
} from "@/api/db/schema";
import { removeHeldAttachmentAtPublisher } from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import { removePublisherDecision } from "@/api/handlers/case-law/publisher-removal";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { rawSweepSettleAfter } from "@/api/lib/legal-search/case-law-raw-sweeps";
import { recordIsirAttachmentRawTx } from "@/api/lib/legal-search/cz-isir-attachment-raw-store";
import {
  czIsirProceedingFromMetadata,
  isKeyedIsirStrikeOff,
  type KeyedIsirStrikeOff,
  readIsirStruckOffProceedings,
  rememberIsirStrikeOffs,
} from "@/api/lib/legal-search/cz-isir-proceeding-store";
import {
  isRawDocumentPayloadKey,
  RAW_SOURCE_FAMILY,
} from "@/api/lib/legal-search/raw-source-storage";
import { eraseDecisionReconciliationPayloadsTx } from "@/api/lib/legal-search/reconciliation-store";
import { logger } from "@/api/lib/observability/logger";
import { deleteS3ObjectWithSignal } from "@/api/lib/s3";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

const REMOVAL_PAGE_LIMIT = 32;

const proceedingMatches = (
  metadata: SQLWrapper,
  proceedings: readonly KeyedIsirStrikeOff[],
) => sql`
  (${metadata}->>'courtCode', ${metadata}->>'fileMark') IN (
    SELECT event."courtCode", event."fileMark"
    FROM jsonb_to_recordset(${JSON.stringify(proceedings)}::text::jsonb) AS event("courtCode" text, "fileMark" text)
  )
`;

type StrikeOffRemovals = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
  beforeRemoval: () => Promise<void>;
  removeDecision?: typeof removePublisherDecision;
  deleteRaw?: typeof deleteS3ObjectWithSignal;
};

/** Use the publisher's proceeding-level absence evidence without a document request. */
export const czIsirProceedingRemoval =
  ({
    scopedDb,
    sourceId,
    leaseToken,
    beforeRemoval,
    removeDecision = removePublisherDecision,
    deleteRaw = deleteS3ObjectWithSignal,
  }: StrikeOffRemovals): CheckPublisherProceedings =>
  async ({ strikeOffs, proceedings }, signal) => {
    const keyed = strikeOffs.filter(isKeyedIsirStrikeOff);
    if (keyed.length < strikeOffs.length) {
      logger.warn("case_law.ingestion.cz_isir_strike_off_unkeyable", {
        sourceId,
        count: strikeOffs.length - keyed.length,
      });
    }
    if (keyed.length > 0) {
      signal?.throwIfAborted();
      await beforeRemoval();
      await rememberIsirStrikeOffs({
        scopedDb,
        sourceId,
        leaseToken,
        strikeOffs: keyed,
      });
      await scopedDb(async (tx) => {
        const removed = await tx
          .delete(caseLawIngestionFailureEvidence)
          .where(
            and(
              eq(caseLawIngestionFailureEvidence.sourceId, sourceId),
              proceedingMatches(
                sql`(${caseLawIngestionFailureEvidence.payload}::json->'record'->'decision'->'metadata'->${CZ_ISIR_METADATA_KEY}::text)`,
                keyed,
              ),
            ),
          )
          .returning({
            identity: caseLawIngestionFailureEvidence.recordIdentity,
          });
        await recordSystemAudit(tx, "system:case-law-isir-strike-off", {
          subject: createSafeId<"systemScriptRun">(),
          counts: {
            fencedProceedings: 0,
            removedEvidence: removed.length,
            withdrawnAliases: 0,
            withdrawnIdentities: 0,
          },
        });
      });
      await removeStruckOffRecords({
        scopedDb,
        sourceId,
        beforeRemoval,
        removeDecision,
        deleteRaw,
        keyed,
        signal,
      });
    }
    return await readIsirStruckOffProceedings({
      scopedDb,
      sourceId,
      proceedings,
    });
  };

const removeStruckOffRecords = async ({
  scopedDb,
  sourceId,
  beforeRemoval,
  removeDecision,
  deleteRaw,
  keyed,
  signal,
}: Omit<Required<StrikeOffRemovals>, "leaseToken"> & {
  keyed: readonly KeyedIsirStrikeOff[];
  signal: AbortSignal | undefined;
}): Promise<void> => {
  const { decisions, attachments } = await scopedDb(async (tx) => ({
    decisions: await readCursorPage(
      tx
        .select({
          id: caseLawDecisions.id,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
          sourceObservedAt: caseLawDecisions.sourceObservedAt,
        })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            isNotNull(caseLawDecisions.sourceDocumentId),
            proceedingMatches(
              sql`(${caseLawDecisions.metadata}->${CZ_ISIR_METADATA_KEY}::text)`,
              keyed,
            ),
          ),
        )
        .orderBy(caseLawDecisions.id),
      { limit: REMOVAL_PAGE_LIMIT, cursorForItem: ({ id }) => id },
    ),
    attachments: await readCursorPage(
      tx
        .select({
          sourceDocumentId: caseLawHeldDecisionAttachments.sourceDocumentId,
          sourceRawS3Key: caseLawHeldDecisionAttachments.sourceRawS3Key,
          documentBodyS3Key: caseLawHeldDecisionAttachments.documentBodyS3Key,
          hostDecisionId: caseLawHeldDecisionAttachments.hostDecisionId,
          hostSourceId: caseLawDecisions.sourceId,
          metadata: caseLawHeldDecisionAttachments.metadata,
        })
        .from(caseLawHeldDecisionAttachments)
        .leftJoin(
          caseLawDecisions,
          eq(
            caseLawDecisions.id,
            caseLawHeldDecisionAttachments.hostDecisionId,
          ),
        )
        .where(
          and(
            eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
            proceedingMatches(caseLawHeldDecisionAttachments.metadata, keyed),
          ),
        )
        .orderBy(caseLawHeldDecisionAttachments.sourceDocumentId),
      {
        limit: REMOVAL_PAGE_LIMIT,
        cursorForItem: ({ sourceDocumentId }) => sourceDocumentId,
      },
    ),
  }));
  const observedAt = Temporal.Now.instant().toString({
    fractionalSecondDigits: 3,
  });
  const rawSignal = signal ?? new AbortController().signal;
  await mapWithConcurrency({
    items: decisions.items,
    limit: 1,
    operation: async (decision): Promise<void> => {
      signal?.throwIfAborted();
      if (decision.sourceDocumentId === null) {
        return;
      }
      await beforeRemoval();
      const outcome = await removeDecision({
        scopedDb,
        decisionId: decision.id,
        evidence: {
          type: "publisher-absence",
          absence: "isir-proceeding-strike-off",
          decisionId: decision.id,
          sourceId,
          sourceDocumentId: decision.sourceDocumentId,
          sourceObservationOrder:
            decision.sourceObservationOrder?.toString() ?? null,
          sourceObservedAt: decision.sourceObservedAt?.toISOString() ?? null,
          observedAt,
        },
      });
      if (outcome.isErr()) {
        await Promise.reject(outcome.error);
        return;
      }
      if (outcome.value.type === "superseded") {
        await Promise.reject(
          new ConcurrentModificationError({
            message: "ISIR removal candidate changed before erasure",
          }),
        );
        return;
      }
      // A pending erasure has a durable accepted claim independent of feed replay.
    },
  });
  await mapWithConcurrency({
    items: attachments.items,
    limit: 1,
    operation: async ({
      sourceDocumentId,
      sourceRawS3Key,
      documentBodyS3Key,
      hostDecisionId,
      hostSourceId,
      metadata,
    }) => {
      signal?.throwIfAborted();
      await beforeRemoval();
      const current =
        sourceRawS3Key !== null &&
        hostDecisionId !== null &&
        hostSourceId !== null &&
        isRawDocumentPayloadKey(sourceRawS3Key, {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId: hostSourceId,
          documentId: hostDecisionId,
        }) &&
        metadata !== null
          ? czIsirProceedingFromMetadata({ [CZ_ISIR_METADATA_KEY]: metadata })
          : null;
      if (
        current !== null &&
        sourceRawS3Key !== null &&
        hostDecisionId !== null
      ) {
        await scopedDb(
          async (tx) =>
            await recordIsirAttachmentRawTx(
              tx,
              {
                ...current,
                sourceId,
                sourceDocumentId,
                hostDecisionId,
                rawKey: sourceRawS3Key,
              },
              rawSweepSettleAfter(),
            ),
        );
      }
      for (const key of new Set([
        current === null ? sourceRawS3Key : null,
        documentBodyS3Key,
      ])) {
        if (key !== null) {
          await deleteRaw(key, rawSignal);
        }
      }
      // The retained listing is erased before the attachment key is removed.
      await scopedDb(
        async (tx) =>
          await eraseDecisionReconciliationPayloadsTx(tx, [
            { sourceId, sourceDocumentId },
          ]),
      );
      await removeHeldAttachmentAtPublisher({
        scopedDb,
        sourceId,
        sourceDocumentId,
      });
    },
  });
  if (decisions.nextCursor !== null || attachments.nextCursor !== null) {
    await Promise.reject(
      new ConcurrentModificationError({
        message:
          "ISIR strike-off has more stored records to remove on this page",
      }),
    );
  }
};
