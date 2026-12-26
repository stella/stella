import { and, eq, isNotNull, sql } from "drizzle-orm";
import { Temporal } from "temporal-polyfill";

import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawRereadItems, caseLawRereadRuns } from "@/api/db/schema";
import type { CaseLawRereadPriorClearReason } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  lockExpiredRereadItemsForClearTx,
  lockRereadItemsForClearTx,
} from "@/api/lib/db/aggregate-lock";

/** How long a re-read item keeps its replaced row's addresses and metadata. */
export const REREAD_PRIOR_RETENTION_DAYS = 30;
export const REREAD_PRIOR_RETENTION_MS =
  REREAD_PRIOR_RETENTION_DAYS * DAY_IN_MS;

const INSERT_CHUNK_SIZE = 500;

/**
 * Minutely scheduler runs 1,440 passes/day (`caseLaw.reconcileRawSweeps.minutely`).
 * At 50,000 expiring items/day, 500 rows/batch x up to 10 batches/pass (5,000/pass)
 * clears a full day's burst in ~10 minutes while keeping each transaction short
 * and bounded by a 5s pass budget.
 */
export const REREAD_RETENTION_BATCH_LIMIT = 500;
export const REREAD_RETENTION_MAX_BATCHES = 10;
export const REREAD_RETENTION_BUDGET_MS = 5000;
export const REREAD_OVERDUE_COUNT_LIMIT = 1000;

type CreateSealedRereadRunParams = {
  sourceId: SafeId<"caseLawSource">;
  decisionIds: readonly SafeId<"caseLawDecision">[];
  stopAfter?: number | null;
};

type CreateSealedRereadRunResult = {
  runId: SafeId<"caseLawRereadRun">;
  listedCount: number;
};

/**
 * Create a fixed-list re-read run, write every listed decision in deterministic
 * `seq` order, and seal the run in the same transaction so membership cannot
 * change afterward.
 */
export const createSealedRereadRunTx = async (
  tx: Transaction,
  { sourceId, decisionIds, stopAfter = null }: CreateSealedRereadRunParams,
): Promise<CreateSealedRereadRunResult> => {
  const runId = createSafeId<"caseLawRereadRun">();
  // audit: skip — internal case-law ingestion run bookkeeping; public case-law data
  await tx.insert(caseLawRereadRuns).values({
    id: runId,
    sourceId,
    stopAfter,
    listedCount: decisionIds.length,
    sealedAt: null,
  });

  for (
    let offset = 0;
    offset < decisionIds.length;
    offset += INSERT_CHUNK_SIZE
  ) {
    const chunk = decisionIds.slice(offset, offset + INSERT_CHUNK_SIZE);
    // audit: skip — internal case-law ingestion run bookkeeping; public case-law data
    await tx.insert(caseLawRereadItems).values(
      chunk.map((decisionId, index) => ({
        runId,
        seq: offset + index + 1,
        decisionId,
      })),
    );
  }

  const seal = replayWrite(caseLawRereadRuns, {
    sealedAt: sql`now()`,
  });
  // audit: skip — internal case-law ingestion run bookkeeping; public case-law data
  await tx
    .update(caseLawRereadRuns)
    .set(seal.set)
    .where(and(seal.setWhere, eq(caseLawRereadRuns.id, runId)));

  return { runId, listedCount: decisionIds.length };
};

type ClearRereadPriorStateParams = {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  reason: Exclude<CaseLawRereadPriorClearReason, "expired">;
};

/**
 * Clear every kept prior-row snapshot for the given decisions inside the
 * caller's transaction (erasure or withdrawal), locking rows in deterministic
 * `(run_id, seq)` order to match the decision-mark trigger.
 */
export const clearRereadPriorStateForDecisionsTx = async (
  tx: Transaction,
  { decisionIds, reason }: ClearRereadPriorStateParams,
): Promise<number> => {
  const locked = await lockRereadItemsForClearTx(tx, decisionIds);
  if (locked.length === 0) {
    return 0;
  }
  const clear = replayWrite(caseLawRereadItems, {
    priorState: null,
    priorExpiresAt: null,
    priorClearedAt: sql`now()`,
    priorClearReason: reason,
  });
  const pairs = sql.join(
    locked.map(({ runId, seq }) => sql`(${runId}, ${seq})`),
    sql`, `,
  );
  // audit: skip — erasure/withdrawal lifecycle bookkeeping; caller audits the removal
  const cleared = await tx
    .update(caseLawRereadItems)
    .set(clear.set)
    .where(
      and(
        clear.setWhere,
        sql`(${caseLawRereadItems.runId}, ${caseLawRereadItems.seq}) IN (${pairs})`,
        isNotNull(caseLawRereadItems.priorState),
      ),
    )
    .returning({ seq: caseLawRereadItems.seq });
  return cleared.length;
};

export type ClearExpiredRereadPriorStatesOptions = {
  scopedDb: ScopedDb;
  signal?: AbortSignal;
  batchLimit?: number;
  maxBatches?: number;
  budgetMs?: number;
  overdueLimit?: number;
  now?: () => number;
};

export type ClearExpiredRereadPriorStatesResult = {
  expired: number;
  batches: number;
  /** Snapshots still present more than one day past their 30-day deadline (bounded by `overdueLimit`). */
  overdue: number;
  /** True when more than `overdueLimit` overdue snapshots exist ("at least N"). */
  overdueCapped: boolean;
};

const clearOneExpiredBatch = async (
  scopedDb: ScopedDb,
  batchLimit: number,
): Promise<number> =>
  await scopedDb(async (tx) => {
    const locked = await lockExpiredRereadItemsForClearTx(tx, batchLimit);
    if (locked.length === 0) {
      return 0;
    }
    const expiredClear = replayWrite(caseLawRereadItems, {
      priorState: null,
      priorExpiresAt: null,
      priorClearedAt: sql`now()`,
      priorClearReason: "expired" as const,
    });
    const pairs = sql.join(
      locked.map(({ runId, seq }) => sql`(${runId}, ${seq})`),
      sql`, `,
    );
    // audit: skip — background retention cleanup; public case-law bookkeeping
    const rows = await tx
      .update(caseLawRereadItems)
      .set(expiredClear.set)
      .where(
        and(
          expiredClear.setWhere,
          sql`(${caseLawRereadItems.runId}, ${caseLawRereadItems.seq}) IN (${pairs})`,
          isNotNull(caseLawRereadItems.priorState),
        ),
      )
      .returning({ seq: caseLawRereadItems.seq });
    return rows.length;
  });

const countOverdueRereadPriorStates = async (
  scopedDb: ScopedDb,
  overdueLimit: number,
): Promise<{ overdue: number; overdueCapped: boolean }> =>
  await scopedDb(async (tx) => {
    const rows = await tx
      .select({ seq: caseLawRereadItems.seq })
      .from(caseLawRereadItems)
      .where(
        and(
          isNotNull(caseLawRereadItems.priorState),
          sql`${caseLawRereadItems.priorExpiresAt} <= now() - interval '1 day'`,
        ),
      )
      .limit(overdueLimit + 1);
    const overdueCapped = rows.length > overdueLimit;
    return {
      overdue: overdueCapped ? overdueLimit : rows.length,
      overdueCapped,
    };
  });

/**
 * Clear expired kept prior-row snapshots in bounded short transactions within
 * a time budget, stopping early on abort or when caught up, and count any
 * snapshots remaining more than one day past their deadline (bounded at
 * `overdueLimit + 1` via `case_law_reread_items_prior_expires_idx`).
 *
 * Marks on `case_law_decisions` (redacted, withdrawn, retired, deleted) are
 * cleared atomically by migration-owned triggers on `case_law_decisions`, so
 * this sweep only touches `case_law_reread_items_prior_expires_idx`.
 */
export const clearExpiredRereadPriorStates = async ({
  scopedDb,
  signal,
  batchLimit = REREAD_RETENTION_BATCH_LIMIT,
  maxBatches = REREAD_RETENTION_MAX_BATCHES,
  budgetMs = REREAD_RETENTION_BUDGET_MS,
  overdueLimit = REREAD_OVERDUE_COUNT_LIMIT,
  now = () => Temporal.Now.instant().epochMilliseconds,
}: ClearExpiredRereadPriorStatesOptions): Promise<ClearExpiredRereadPriorStatesResult> => {
  const startedAt = now();
  let expired = 0;
  let batches = 0;

  while (batches < maxBatches) {
    if (signal?.aborted) {
      break;
    }
    if (batches > 0 && now() - startedAt >= budgetMs) {
      break;
    }
    const cleared = await clearOneExpiredBatch(scopedDb, batchLimit);
    batches += 1;
    expired += cleared;
    if (cleared < batchLimit) {
      break;
    }
  }

  const { overdue, overdueCapped } = signal?.aborted
    ? { overdue: 0, overdueCapped: false }
    : await countOverdueRereadPriorStates(scopedDb, overdueLimit);

  return { expired, batches, overdue, overdueCapped };
};
