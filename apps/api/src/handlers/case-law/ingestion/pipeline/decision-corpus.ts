import { Result } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import { settleCaseLawCorpusMirrorTx } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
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
import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import {
  enqueueCaseLawCorpusUploadIntentCleanups,
  settleReservedCaseLawCorpusUpload,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { synchronizeLockedCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type { CorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import { ownsPendingReread } from "../reread-restore";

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

type EnqueueCorpusMirrorOptions = {
  scopedDb: ScopedDb;
  /** Where a batch of this decision's own runs (`ProcessDecisionAttemptOptions`). */
  corpusDb: ScopedDb;
  write: DecisionRowWrite;
  corpus: CaseLawCorpusDependencies;
  corpusBatch: CorpusPackBatch | undefined;
};

/**
 * Queue the decision's payload for the corpus pack, when the plan mirrors
 * it there. A decision with no batch of its own is flushed here, and its
 * outcome answered; a caller's batch settles queued payloads when it flushes.
 */
export const enqueueCorpusMirror = async ({
  scopedDb,
  corpusDb,
  write,
  corpus,
  corpusBatch,
}: EnqueueCorpusMirrorOptions): Promise<
  Result<ProcessResult, StoredCorpusValidationError>
> => {
  const {
    decisionId,
    signal,
    s3Policy,
    existing,
    result,
    observationOrder,
    shape: { preservesExistingDetail },
    plan: { corpusPayload, corpusPlan, mirrorCarriesDocument },
    rawArtifact,
  } = write;
  const { s3UploadFailed } = rawArtifact;
  signal?.throwIfAborted();
  if (
    write.stagedCorpus?.settledAtInsert !== true &&
    (corpusPlan.type === "postgres-mirrored" ||
      corpusPlan.type === "object-storage")
  ) {
    // The sourceHash this call just persisted: corpus-key and retry
    // updates only apply while the row still carries it. The upload helper
    // holds the same row fence as redaction across the bounded object write.
    const persistedSourceHash =
      preservesExistingDetail || s3UploadFailed
        ? (existing?.sourceHash ?? null)
        : result.rawHash;
    {
      const origin = write.inputProvenance;
      const ownerPredicate = and(
        origin.type === "stored" && origin.replacement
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
        stored: write.plan.confirmedWrite,
        settle: async ({ intentId, written }) => {
          const upload = await settleReservedCaseLawCorpusUpload({
            apply: async ({ projectionLock, tx, written: settled }) => {
              const applied = await settleCaseLawCorpusMirrorTx({
                decisionId,
                sourceId: write.sourceId,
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
              await recordParsedGenerationTx(tx, { write, phase: "mirror" });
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
              winner.textWithdrawnAt !== null
            ) {
              return { type: "redacted-or-missing" };
            }
            if (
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
        const flushed = await batch.flush();
        return Result.ok(
          withSourceRawRetry(
            rawArtifact,
            processResultForCorpusOutcome(
              Result.isError(flushed)
                ? { type: "failed", error: flushed.error }
                : flushed.value.get(decisionId),
              {
                decisionId,
                caseNumber: result.caseNumber,
                country: result.country,
              },
            ),
          ),
        );
      }
    }
  }
  return Result.ok(
    withSourceRawRetry(rawArtifact, {
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: true,
      searchVectorFailed: false,
    }),
  );
};
