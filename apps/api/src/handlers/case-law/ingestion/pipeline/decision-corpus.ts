import { Result } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
  caseLawRereadItems as items,
  caseLawRereadRuns as runs,
} from "@/api/db/schema";
import {
  loadPendingMirrorPayload,
  settleCaseLawCorpusMirrorTx,
} from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { withSourceRawRetry } from "@/api/handlers/case-law/ingestion/pipeline/decision-raw";
import { recordParsedGenerationTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import type {
  DecisionRowWrite,
  StagedCorpusClaim,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  PROCESS_DECISION_STATUS,
  processResultForCorpusOutcome,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import type { ProcessResult } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { pgPayloadCarriesDocumentFor } from "@/api/lib/case-law/stored-payload";
import { shareUnredactedCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import {
  enqueueCaseLawCorpusUploadIntentCleanups,
  settleReservedCaseLawCorpusUpload,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { synchronizeLockedCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type { CorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import { payloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import { ownsPendingReread } from "../reread-proof";
import type { SupplementPlacement } from "./supplement-placement";

/**
 * Stage a new decision's payloads before its row, where the batch offers a
 * stage and the row would otherwise be written pending: a fresh observation
 * with a document, mirrored to the corpus. Undefined otherwise, or when the
 * stage could not make the payloads durable; the row is then written as
 * before.
 */
export const stageCorpusBeforeRow = async ({
  corpusBatch,
  corpus,
  decisionId,
  existing,
  inputProvenance,
  plan: { corpusPlan, corpusPayload, mirrorCarriesDocument },
}: Pick<
  DecisionRowWrite,
  "decisionId" | "existing" | "inputProvenance" | "plan"
> & {
  corpusBatch: CorpusPackBatch | undefined;
  corpus: CaseLawCorpusDependencies;
}): Promise<StagedCorpusClaim | undefined> => {
  const stage = corpusBatch?.stageBeforeRow;
  if (stage === undefined) {
    return undefined;
  }
  const stages =
    existing === undefined &&
    inputProvenance.type === "observation" &&
    mirrorCarriesDocument &&
    (corpusPlan.type === "object-storage" ||
      corpusPlan.type === "postgres-mirrored");
  // A decision with nothing to stage still tells the stage it passed, so
  // the pack its batch-mates are waiting in does not wait for it.
  const staged = await stage(
    stages
      ? {
          decisionId,
          jurisdiction: corpusPayload.jurisdiction,
          payload: corpusPayload,
        }
      : null,
  );
  return staged === null
    ? undefined
    : {
        staged,
        mode: corpus.mode,
        settledAtInsert: false,
        projectedAtInsert: false,
      };
};

/**
 * Hand a staged reservation the row did not claim to cleanup: its pack
 * landed, and nothing will point at this decision's share of it. A failure
 * here is left to the lease, whose expiry makes the cleanup worker take it.
 */
export const releaseUnclaimedCorpusStage = async (
  scopedDb: ScopedDb,
  claim: StagedCorpusClaim | undefined,
): Promise<void> => {
  if (claim === undefined || claim.settledAtInsert) {
    return;
  }
  const released = await Result.tryPromise({
    try: async () =>
      await enqueueCaseLawCorpusUploadIntentCleanups({
        intentIds: [claim.staged.intentId],
        scopedDb,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(released)) {
    // Not lost: the lease expires and the cleanup worker takes it then.
    observeFailure(released.error, {
      sink: stagedReservationNotReleased,
      ctx: { step: "releaseUnclaimedCorpusStage" },
    });
  }
};

/** An unclaimed staged reservation left to its lease instead of released. */
const stagedReservationNotReleased = failureSink({
  event: "case_law.ingestion.staged_reservation_not_released",
  expected: [],
});

// A newly sealed item has no prior snapshot. Probe the full run/decision index.
const hasReread = ({
  sourceId,
  decisionId,
}: Pick<DecisionRowWrite, "sourceId" | "decisionId">) =>
  sql<boolean>`exists (select 1 from ${runs} join ${items} on ${items.runId} = ${runs.id}
    where ${runs.sourceId} = ${sourceId} and ${items.decisionId} = ${decisionId})`;

type PendingHolder = Pick<DecisionRowWrite, "decisionId" | "sourceId"> & {
  observationOrder: bigint;
  persistedSourceHash: string | null;
  plan: Pick<
    DecisionRowWrite["plan"],
    "corpusPayload" | "mirrorCarriesDocument"
  >;
};

type EnqueueCorpusMirrorOptions = {
  scopedDb: ScopedDb;
  /** Where a batch of this decision's own runs (`ProcessDecisionAttemptOptions`). */
  corpusDb: ScopedDb;
  corpus: CaseLawCorpusDependencies;
} & (
  | {
      write: DecisionRowWrite;
      resume?: never;
      corpusBatch: CorpusPackBatch | undefined;
    }
  | { resume: PendingHolder; write?: never; corpusBatch?: never }
);

/**
 * Queue the decision's payload for the corpus pack, when the plan mirrors
 * it there. A decision with no batch of its own is flushed here, and its
 * outcome answered; a caller's batch settles queued payloads when it flushes.
 */
export const enqueueCorpusMirror = async ({
  scopedDb,
  corpusDb,
  write,
  resume,
  corpus,
  corpusBatch,
}: EnqueueCorpusMirrorOptions): Promise<
  Result<ProcessResult, StoredCorpusValidationError>
> => {
  const {
    decisionId,
    sourceId,
    observationOrder,
    plan: { corpusPayload, mirrorCarriesDocument },
  } = write ?? resume;
  const signal = write?.signal;
  const s3Policy = write?.s3Policy;
  signal?.throwIfAborted();
  if (
    resume ||
    (write.stagedCorpus?.settledAtInsert !== true &&
      (write.plan.corpusPlan.type === "postgres-mirrored" ||
        write.plan.corpusPlan.type === "object-storage"))
  ) {
    let persistedSourceHash: string | null;
    if (resume) {
      persistedSourceHash = resume.persistedSourceHash;
    } else {
      persistedSourceHash =
        write.shape.preservesExistingDetail || write.rawArtifact.s3UploadFailed
          ? (write.existing?.sourceHash ?? null)
          : write.result.rawHash;
    }
    {
      const origin = write?.inputProvenance;
      const ownerPredicate = and(
        resume ? sql`not ${hasReread({ sourceId, decisionId })}` : undefined,
        origin?.type === "stored" && origin.replacement
          ? ownsPendingReread({
              decisionId,
              runId: origin.replacement.item.runId,
            })
          : undefined,
        eq(caseLawDecisions.id, decisionId),
        sql`${caseLawDecisions.sourceHash} IS NOT DISTINCT FROM ${persistedSourceHash}`,
        eq(caseLawDecisions.sourceObservationOrder, observationOrder),
        eq(
          caseLawDecisions.corpusMirrorStatus,
          CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
        ),
        isNull(caseLawDecisions.redactedAt),
        // A withdrawal marked since this write leaves the row holding no
        // document: its emptying settles it, never this payload.
        isNull(caseLawDecisions.textWithdrawnAt),
        mirrorCarriesDocument
          ? undefined
          : sql`NOT ${pgPayloadCarriesDocumentFor(caseLawDecisions)}`,
      );
      // The payloads join the batch's pack rather than being PUT here. The
      // settlement below runs once that pack is durable, under the same row
      // fence redaction takes.
      const batch =
        corpusBatch ??
        openCorpusPackBatch({
          scopedDb: corpusDb,
          transfer: corpus.transfer,
          ...(signal === undefined ? {} : { signal }),
          ...(s3Policy === undefined ? {} : { s3Policy }),
        });
      const enqueued = batch.enqueue({
        decisionId,
        jurisdiction: corpusPayload.jurisdiction,
        payload: corpusPayload,
        // From the pre-write snapshot: the row update above moved the mirror
        // to pending, but a settled record in that snapshot still proves
        // those payloads were confirmed, so an identical one need not be
        // written again.
        stored: write?.plan.confirmedWrite ?? null,
        settle: async ({ intentId, written }) => {
          const upload = await settleReservedCaseLawCorpusUpload({
            apply: async ({ projectionLock, tx, written: settled }) => {
              const applied = await settleCaseLawCorpusMirrorTx({
                decisionId,
                sourceId,
                persistedSourceHash,
                observationOrder,
                mirrorCarriesDocument,
                mode: corpus.mode,
                tx,
                written: settled,
                fulltextBytes: fulltextBytesOf(corpusPayload.text),
              });
              if (!applied) {
                return { type: "superseded" };
              }
              if (projectionLock !== null) {
                await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
                  lock: projectionLock,
                  subject: { family: "case_law", entityId: decisionId },
                });
              }
              if (write) {
                await recordParsedGenerationTx(tx, { write, phase: "mirror" });
              }
              return { type: "applied" };
            },
            decisionId,
            intentId,
            preflight: async (tx) =>
              Boolean(
                (
                  await tx
                    .select({ id: caseLawDecisions.id })
                    .from(caseLawDecisions)
                    .where(ownerPredicate)
                    .limit(1)
                ).at(0),
              ),
            scopedDb,
            written,
          });
          if (upload.type === "redacted-or-missing") {
            return { type: "redacted-or-missing" };
          }
          if (
            upload.type === "refused" ||
            upload.type === "intent-reclaimed" ||
            upload.type === "superseded"
          ) {
            const winner = await scopedDb((tx) =>
              tx.query.caseLawDecisions.findFirst({
                where: { id: { eq: decisionId } },
                columns: {
                  corpusMirrorStatus: true,
                  redactedAt: true,
                  textWithdrawnAt: true,
                },
              }),
            );
            // A withdrawn row holds no payload until its owner's end
            // (`OwnWithdrawalEnd`); that end's own write settles it then.
            if (
              !winner ||
              winner.redactedAt !== null ||
              (write && winner.textWithdrawnAt !== null)
            ) {
              return { type: "redacted-or-missing" };
            }
            if (
              winner.textWithdrawnAt === null &&
              winner.corpusMirrorStatus ===
                CASE_LAW_CORPUS_MIRROR_STATUS.PENDING
            ) {
              return { type: "retry" };
            }
          }
          return { type: "settled" };
        },
      });
      if (enqueued.isErr()) {
        return enqueued;
      }
      if (corpusBatch === undefined) {
        // Nobody else will flush this batch, so this decision is its own:
        // one transfer, one member set, the same path a page takes.
        return await flushMirror(batch, { decisionId, sourceId }, write);
      }
    }
  }
  return Result.ok(
    withSourceRawRetry(write.rawArtifact, {
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: true,
      searchVectorFailed: false,
    }),
  );
};

const flushMirror = async (
  batch: CorpusPackBatch,
  { decisionId, sourceId }: Pick<PendingHolder, "sourceId" | "decisionId">,
  write: DecisionRowWrite | undefined,
) => {
  const flushed = await batch.flush();
  const member = Result.isError(flushed)
    ? ({ type: "failed", error: flushed.error } as const)
    : flushed.value.get(decisionId);
  if (!write && (member?.type === "busy" || member?.type === "retry")) {
    logger.info(
      member.type === "busy"
        ? "case_law.ingestion.merged_mirror_busy"
        : "case_law.ingestion.merged_mirror_retry",
      { sourceId, decisionId },
    );
  }
  const outcome = processResultForCorpusOutcome(member, {
    decisionId,
    ...(write && {
      caseNumber: write.result.caseNumber,
      country: write.result.country,
    }),
  });
  return Result.ok(
    write ? withSourceRawRetry(write.rawArtifact, outcome) : outcome,
  );
};

// A merge commits before its pack is queued. Replay only the payload still
// owned by that observation. A replacement needs its own settlement receipt.
export const finishMergedMirror = async (
  { sourceId, scopedDb, corpus }: SupplementPlacement,
  decisionId: PendingHolder["decisionId"],
) => {
  if (corpus.mode === "off") {
    return null;
  }
  const d = caseLawDecisions;
  const snapshot = await scopedDb(async (tx) => {
    const live = await shareUnredactedCaseLawDecisionRows({
      tx,
      decisionIds: [decisionId],
    });
    const [row] = await tx
      .select({
        hash: d.sourceHash,
        order: d.sourceObservationOrder,
        country: d.country,
        eligible: sql<boolean>`case when ${d.corpusMirrorStatus} = ${CASE_LAW_CORPUS_MIRROR_STATUS.PENDING}
          and ${d.textWithdrawnAt} is null then not ${hasReread({ sourceId, decisionId })} else false end`,
      })
      .from(d)
      .where(eq(d.id, decisionId));
    if (!row || !live.has(decisionId)) {
      return "removed" as const;
    }
    if (!row.eligible || row.order === null) {
      return "skip" as const;
    }
    const read: ScopedDb = async (fn) => await fn(tx);
    const pending = await loadPendingMirrorPayload(decisionId, read);
    return { pending, row, observationOrder: row.order };
  });
  const removed = {
    status: PROCESS_DECISION_STATUS.COMPLETE,
    disposition: { type: "removed", formerJudgmentId: decisionId },
  } as const;
  if (typeof snapshot === "string") {
    return snapshot === "skip" ? null : Result.ok(removed);
  }
  const { pending, observationOrder, row } = snapshot;
  if (pending.isErr()) {
    return pending;
  }
  const corpusPayload = {
    ...pending.value,
    documentId: decisionId,
    jurisdiction: row.country,
  };
  const result = await enqueueCorpusMirror({
    scopedDb,
    corpusDb: scopedDb,
    corpus,
    resume: {
      sourceId,
      decisionId,
      observationOrder,
      persistedSourceHash: row.hash,
      plan: {
        corpusPayload,
        mirrorCarriesDocument: payloadCarriesDocument(corpusPayload),
      },
    },
  });
  if (result.isErr()) {
    return result;
  }
  if (result.value.status === PROCESS_DECISION_STATUS.RETRYABLE) {
    return Result.ok(result.value);
  }
  return result.value.inserted ? null : Result.ok(removed);
};
