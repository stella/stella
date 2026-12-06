import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import type { CheckPublisherProceedings } from "@stll/case-law-ingestion-core/ingestion-types";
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
import type { SafeId } from "@/api/lib/branded-types";
import {
  isKeyedIsirStrikeOff,
  type KeyedIsirStrikeOff,
  readIsirStruckOffProceedings,
  rememberIsirStrikeOffs,
} from "@/api/lib/legal-search/cz-isir-proceeding-store";
import { eraseDecisionReconciliationPayloadsTx } from "@/api/lib/legal-search/reconciliation-store";
import { logger } from "@/api/lib/observability/logger";
import { deleteS3ObjectWithSignal } from "@/api/lib/s3";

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
        // audit: skip — discard retained inputs for exactly the withdrawn proceeding.
        await tx
          .delete(caseLawIngestionFailureEvidence)
          .where(
            and(
              eq(caseLawIngestionFailureEvidence.sourceId, sourceId),
              proceedingMatches(
                sql`(${caseLawIngestionFailureEvidence.payload}::json->'record'->'decision'->'metadata'->${CZ_ISIR_METADATA_KEY}::text)`,
                keyed,
              ),
            ),
          );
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
    decisions: await tx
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
      .orderBy(caseLawDecisions.id)
      .limit(REMOVAL_PAGE_LIMIT + 1),
    attachments: await tx
      .select({
        sourceDocumentId: caseLawHeldDecisionAttachments.sourceDocumentId,
        sourceRawS3Key: caseLawHeldDecisionAttachments.sourceRawS3Key,
        documentBodyS3Key: caseLawHeldDecisionAttachments.documentBodyS3Key,
      })
      .from(caseLawHeldDecisionAttachments)
      .where(
        and(
          eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
          proceedingMatches(caseLawHeldDecisionAttachments.metadata, keyed),
        ),
      )
      .orderBy(caseLawHeldDecisionAttachments.sourceDocumentId)
      .limit(REMOVAL_PAGE_LIMIT + 1),
  }));
  const observedAt = Temporal.Now.instant().toString({
    fractionalSecondDigits: 3,
  });
  const rawSignal = signal ?? new AbortController().signal;
  for (const decision of decisions.slice(0, REMOVAL_PAGE_LIMIT)) {
    signal?.throwIfAborted();
    if (decision.sourceDocumentId === null) {
      continue;
    }
    // db-await-in-loop: each exact decision takes the removal owner's ordered locks.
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
  }
  for (const {
    sourceDocumentId,
    sourceRawS3Key,
    documentBodyS3Key,
  } of attachments.slice(0, REMOVAL_PAGE_LIMIT)) {
    signal?.throwIfAborted();
    // db-await-in-loop: each attachment's retained raw key remains recoverable until erasure succeeds.
    await beforeRemoval();
    for (const key of new Set([sourceRawS3Key, documentBodyS3Key])) {
      if (key !== null) {
        await deleteRaw(key, rawSignal);
      }
    }
    // db-await-in-loop: the retained listing is erased before the attachment key is removed.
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
  }
  if (
    decisions.length > REMOVAL_PAGE_LIMIT ||
    attachments.length > REMOVAL_PAGE_LIMIT
  ) {
    await Promise.reject(
      new ConcurrentModificationError({
        message:
          "ISIR strike-off has more stored records to remove on this page",
      }),
    );
  }
};
