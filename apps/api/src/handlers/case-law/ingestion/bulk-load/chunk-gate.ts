import { panic, Result } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { CASE_LAW_DECISION_RETIRED_SLUGS_PKEY } from "@/api/handlers/case-law/decisions/retired-slugs";
import { generationRefusalOf } from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import {
  type BulkChunkCounts,
  type BulkLoadDecisionException,
  type BulkLoadShardKey,
  type BulkLoadShardProgress,
  claimBulkLoadChunkTx,
  recordBulkLoadChunkTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import { refuseWholeCorpusGenerationUpsertsTx } from "@/api/lib/legal-search/corpus-index-projected-generations";
import {
  type ActiveCorpusProjectionSourceLock,
  lockActiveCorpusProjectionSourceByIdTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";

/** What a committed chunk wrote, and how long it held the graph. */
export type LoadedBulkChunk = BulkChunkCounts & {
  progress: BulkLoadShardProgress;
  /** In line order. */
  exceptions: BulkLoadDecisionException[];
  timings: {
    stageMs: number;
    gateWaitMs: number;
    gateHoldMs: number;
    phases: {
      observationOrderMs: number;
      claimMs: number;
      projectionLockMs: number;
      generationRefusalMs: number;
      precheckMs: number;
      writeMs: number;
      /** Included in writeMs. */
      dependentsMs: number;
      recordMs: number;
      commitMs: number;
    };
  };
};

/** What a chunk's work in the gate did with its lines, and how long it took. */
type GatedChunkWork = {
  counts: BulkChunkCounts;
  exceptions: BulkLoadDecisionException[];
  phases: Pick<
    LoadedBulkChunk["timings"]["phases"],
    "precheckMs" | "writeMs" | "dependentsMs"
  >;
};

type CommitBulkChunkOptions = {
  scopedDb: ScopedDb;
  key: BulkLoadShardKey;
  jurisdiction: string;
  fromRecord: number;
  toRecord: number;
  /** What the chunk did before it asked for the gate. */
  outside: { stageMs: number; observationOrderMs: number };
  clock: () => number;
  /** Aborts the transaction with a `BulkLoadRefusedError` to refuse the chunk. */
  work: (
    tx: ExclusiveCitationGraphTransaction<Transaction>,
    projectionLock: ActiveCorpusProjectionSourceLock | null,
    /** When the gate handed over, on the chunk's clock. */
    entered: number,
  ) => Promise<GatedChunkWork>;
};

/**
 * Commit one chunk in one exclusive graph transaction, in the gate's lock
 * order: the ledger claim (`ledger-moved` when another load moved the shard),
 * the source's projection lock, the whole-generation check, the chunk's own
 * work, and the ledger move with every exception. Any refusal aborts the
 * transaction whole: nothing of the chunk commits but all of it.
 */
export const commitBulkChunk = async ({
  scopedDb,
  key,
  jurisdiction,
  fromRecord,
  toRecord,
  outside,
  clock,
  work,
}: CommitBulkChunkOptions): Promise<
  Result<LoadedBulkChunk, BulkLoadRefusedError>
> => {
  const gateAsked = clock();
  const committed = await Result.tryPromise({
    try: async () =>
      await runExclusiveCitationGraphTransaction(
        scopedDb,
        async (tx: ExclusiveCitationGraphTransaction<Transaction>) => {
          const gateHeld = clock();
          await claimBulkLoadChunkTx(tx, { key, fromRecord });
          const claimed = clock();
          const projectionLock = await lockActiveCorpusProjectionSourceByIdTx(
            tx,
            {
              family: "case_law",
              sourceId: key.sourceId,
            },
          );
          const projectionLocked = clock();
          await refuseWholeCorpusGenerationUpsertsTx(
            tx,
            "case_law",
            jurisdiction,
          );
          const generationChecked = clock();
          const { counts, exceptions, phases } = await work(
            tx,
            projectionLock,
            generationChecked,
          );
          const recordStarted = clock();
          const progress = await recordBulkLoadChunkTx(tx, {
            key,
            fromRecord,
            toRecord,
            ...counts,
            exceptions,
          });
          const recorded = clock();
          return {
            ...counts,
            progress,
            exceptions,
            gateHeld,
            phases: {
              observationOrderMs: outside.observationOrderMs,
              claimMs: claimed - gateHeld,
              projectionLockMs: projectionLocked - claimed,
              generationRefusalMs: generationChecked - projectionLocked,
              ...phases,
              recordMs: recorded - recordStarted,
            },
            commitStarted: recorded,
          };
        },
      ),
    catch: (cause: unknown) => cause,
  });
  if (committed.isErr()) {
    const cause = committed.error;
    if (BulkLoadRefusedError.is(cause)) {
      return Result.err(cause);
    }
    const refusal = generationRefusalOf(cause);
    if (refusal !== null) {
      return Result.err(refusal);
    }
    if (
      isPgConstraintError(
        cause,
        PG_ERROR.UNIQUE_VIOLATION,
        CASE_LAW_DECISION_RETIRED_SLUGS_PKEY,
      )
    ) {
      return Result.err(
        new BulkLoadRefusedError({
          refusal: { type: "slug-raced" },
          message: "A decision gave up a slug this chunk was taking",
        }),
      );
    }
    // No refusal: the database or a store failed the chunk. Stop the load loudly.
    return panic("A bulk load chunk failed to run", cause);
  }
  const committedAt = clock();
  const { gateHeld, phases, commitStarted, ...loaded } = committed.value;
  return Result.ok({
    ...loaded,
    timings: {
      stageMs: outside.stageMs,
      gateWaitMs: gateHeld - gateAsked,
      gateHoldMs: committedAt - gateHeld,
      phases: { ...phases, commitMs: committedAt - commitStarted },
    },
  });
};
