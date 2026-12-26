import { panic } from "better-result";
import { and, eq, isNotNull, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawRereadItems, caseLawRereadRuns } from "@/api/db/schema";
import type {
  CaseLawRereadPriorClearReason,
  CaseLawRereadPriorState,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { CASE_LAW_REREAD_ITEM_TRANSITIONS } from "@/api/lib/case-law/reread-transitions";
import {
  lockExpiredRereadItemsForClearTx,
  lockRereadItemsForClearTx,
} from "@/api/lib/db/aggregate-lock";
import { transitionScopedBatch } from "@/api/lib/db/transitions";
import { recordCorpusAddressHoldsTx } from "@/api/lib/legal-search/corpus-address-holds";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";

const INSERT_CHUNK_SIZE = 500;
const REREAD_CLEAR_BATCH_LIMIT = 1000;
const REREAD_CLEAR_MAX_ROUNDS = 10;

/**
 * Minutely scheduler runs 1,440 passes/day (`caseLaw.reconcileRawSweeps.minutely`).
 * At 50,000 expiring items/day, 500 rows/batch x up to 10 batches/pass (5,000/pass)
 * clears a full day's burst in ~10 minutes while keeping each transaction short
 * and bounded by a 5s pass budget.
 */
const REREAD_RETENTION_BATCH_LIMIT = 500;
const REREAD_RETENTION_MAX_BATCHES = 10;
const REREAD_RETENTION_BUDGET_MS = 5000;
const REREAD_OVERDUE_COUNT_LIMIT = 1000;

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
  // audit: skip — internal case-law ingestion run bookkeeping; public case-law data
  const runId = createSafeId<"caseLawRereadRun">();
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
  await tx
    .update(caseLawRereadRuns)
    .set(seal.set)
    .where(and(seal.setWhere, eq(caseLawRereadRuns.id, runId)));

  return { runId, listedCount: decisionIds.length };
};

type LockedRereadItemKey = {
  runId: SafeId<"caseLawRereadRun">;
  seq: number;
};

const addressForHold = (pointer: string | null): string | null => {
  if (pointer === null || pointer.length === 0) {
    return null;
  }
  const location = parseCorpusLocation(pointer);
  return location.type === "packed" ? location.packKey : pointer;
};

const clearLockedRereadPriorStatesTx = async (
  tx: Transaction,
  {
    locked,
    reason,
  }: {
    locked: readonly LockedRereadItemKey[];
    reason: CaseLawRereadPriorClearReason;
  },
): Promise<number> => {
  // audit: skip — case-law prior-snapshot retention/removal bookkeeping; caller audits removal
  if (locked.length === 0) {
    return 0;
  }
  const clear = replayWrite(caseLawRereadItems, {
    priorSnapshot: null,
    priorTextS3Key: null,
    priorNormalizedS3Key: null,
    priorAstS3Key: null,
    priorExpiresAt: null,
    priorClearedAt: sql`now()`,
    priorClearReason: reason,
  });
  const pairs = sql.join(
    locked.map(({ runId, seq }) => sql`(${runId}, ${seq})`),
    sql`, `,
  );
  const priorKeys =
    reason === "expired"
      ? await tx
          .select({
            priorTextS3Key: caseLawRereadItems.priorTextS3Key,
            priorNormalizedS3Key: caseLawRereadItems.priorNormalizedS3Key,
            priorAstS3Key: caseLawRereadItems.priorAstS3Key,
          })
          .from(caseLawRereadItems)
          .where(
            and(
              sql`(${caseLawRereadItems.runId}, ${caseLawRereadItems.seq}) IN (${pairs})`,
              isNotNull(caseLawRereadItems.priorSnapshot),
            ),
          )
          .limit(locked.length)
      : [];
  const cleared = await tx
    .update(caseLawRereadItems)
    .set(clear.set)
    .where(
      and(
        clear.setWhere,
        sql`(${caseLawRereadItems.runId}, ${caseLawRereadItems.seq}) IN (${pairs})`,
        isNotNull(caseLawRereadItems.priorSnapshot),
      ),
    )
    .returning({ seq: caseLawRereadItems.seq });
  if (reason === "expired" && priorKeys.length > 0) {
    const holds = priorKeys.flatMap((row) =>
      [row.priorTextS3Key, row.priorNormalizedS3Key, row.priorAstS3Key]
        .map(addressForHold)
        .filter((addr): addr is string => addr !== null),
    );
    await recordCorpusAddressHoldsTx(tx, holds);
  }
  return cleared.length;
};

type SettleRereadItemOutcome =
  | {
      readonly state: "done";
      readonly priorSnapshot: CaseLawRereadPriorState;
      readonly priorTextS3Key: string;
      readonly priorNormalizedS3Key: string;
      readonly priorAstS3Key: string;
    }
  | { readonly state: "refused"; readonly refusalReason: string }
  | { readonly state: "unchanged" }
  | { readonly state: "moved" };

/**
 * Settle one pending re-read item inside the caller's transaction via the
 * managed transition owner. Returns true if the item transitioned from pending.
 */
export const settleRereadItemTx = async (
  tx: Transaction,
  {
    runId,
    seq,
    outcome,
  }: {
    readonly runId: SafeId<"caseLawRereadRun">;
    readonly seq: number;
    readonly outcome: SettleRereadItemOutcome;
  },
): Promise<boolean> => {
  const baseSet: Record<string, unknown> = {
    leaseUntil: null,
    completedAt: sql`now()`,
  };
  let set: Record<string, unknown> = baseSet;
  switch (outcome.state) {
    case "done":
      set = {
        ...baseSet,
        priorSnapshot: outcome.priorSnapshot,
        priorTextS3Key: outcome.priorTextS3Key,
        priorNormalizedS3Key: outcome.priorNormalizedS3Key,
        priorAstS3Key: outcome.priorAstS3Key,
        priorExpiresAt: sql`now() + interval '30 days'`,
      };
      break;
    case "refused":
      set = { ...baseSet, refusalReason: outcome.refusalReason };
      break;
    case "unchanged":
    case "moved":
      break;
  }
  const changed = await transitionScopedBatch({
    tx,
    spec: CASE_LAW_REREAD_ITEM_TRANSITIONS,
    identities: [{ runId, seq }],
    options: { from: ["pending"], to: outcome.state, set },
    recordTransitionAuditEvent: () => undefined,
  });
  return changed.length > 0;
};

type ClearRereadPriorStateParams = {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  reason: Exclude<CaseLawRereadPriorClearReason, "expired">;
  batchLimit?: number;
  maxRounds?: number;
};

const clearOneRereadDecisionBatchTx = async (
  tx: Transaction,
  {
    decisionIds,
    reason,
    batchLimit,
  }: {
    decisionIds: readonly SafeId<"caseLawDecision">[];
    reason: Exclude<CaseLawRereadPriorClearReason, "expired">;
    batchLimit: number;
  },
): Promise<{ lockedCount: number; clearedCount: number }> => {
  const locked = await lockRereadItemsForClearTx(tx, decisionIds, batchLimit);
  if (locked.length === 0) {
    return { lockedCount: 0, clearedCount: 0 };
  }
  const clearedCount = await clearLockedRereadPriorStatesTx(tx, {
    locked,
    reason,
  });
  return { lockedCount: locked.length, clearedCount };
};

/**
 * Clear every kept prior-row snapshot for the given decisions inside the
 * caller's transaction (erasure or withdrawal), locking rows in deterministic
 * `(run_id, seq)` order to match the decision-mark trigger.
 */
export const clearRereadPriorStateForDecisionsTx = async (
  tx: Transaction,
  {
    decisionIds,
    reason,
    batchLimit = REREAD_CLEAR_BATCH_LIMIT,
    maxRounds = REREAD_CLEAR_MAX_ROUNDS,
  }: ClearRereadPriorStateParams,
): Promise<number> => {
  if (!Number.isInteger(batchLimit) || batchLimit < 1) {
    return panic(
      `clearRereadPriorStateForDecisionsTx batchLimit (${batchLimit}) must be a positive integer`,
    );
  }
  if (
    !Number.isInteger(maxRounds) ||
    maxRounds < 1 ||
    maxRounds > REREAD_CLEAR_MAX_ROUNDS
  ) {
    return panic(
      `clearRereadPriorStateForDecisionsTx maxRounds (${maxRounds}) must be an integer between 1 and ${REREAD_CLEAR_MAX_ROUNDS}`,
    );
  }
  let totalCleared = 0;
  let drained = false;
  for (let round = 0; round < REREAD_CLEAR_MAX_ROUNDS; round += 1) {
    if (round >= maxRounds) {
      break;
    }
    const { lockedCount, clearedCount } = await clearOneRereadDecisionBatchTx(
      tx,
      { decisionIds, reason, batchLimit },
    );
    totalCleared += clearedCount;
    if (lockedCount < batchLimit) {
      drained = true;
      break;
    }
  }
  if (!drained) {
    return panic(
      `clearRereadPriorStateForDecisionsTx exceeded ${maxRounds} round(s) of ${batchLimit} rows without draining all matching prior snapshots`,
    );
  }
  return totalCleared;
};

type ClearExpiredRereadPriorStatesOptions = {
  scopedDb: ScopedDb;
  signal?: AbortSignal;
  batchLimit?: number;
  maxBatches?: number;
  budgetMs?: number;
  overdueLimit?: number;
  now?: () => number;
};

type ClearExpiredRereadPriorStatesResult = {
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
    return await clearLockedRereadPriorStatesTx(tx, {
      locked,
      reason: "expired",
    });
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
          isNotNull(caseLawRereadItems.priorSnapshot),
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
  if (!Number.isInteger(batchLimit) || batchLimit < 1) {
    return panic(
      `clearExpiredRereadPriorStates batchLimit (${batchLimit}) must be a positive integer`,
    );
  }
  if (
    !Number.isInteger(maxBatches) ||
    maxBatches < 1 ||
    maxBatches > REREAD_RETENTION_MAX_BATCHES
  ) {
    return panic(
      `clearExpiredRereadPriorStates maxBatches (${maxBatches}) must be an integer between 1 and ${REREAD_RETENTION_MAX_BATCHES}`,
    );
  }
  if (!Number.isInteger(overdueLimit) || overdueLimit < 1) {
    return panic(
      `clearExpiredRereadPriorStates overdueLimit (${overdueLimit}) must be a positive integer`,
    );
  }
  const startedAt = now();
  let expired = 0;
  let batches = 0;

  for (let batch = 0; batch < REREAD_RETENTION_MAX_BATCHES; batch += 1) {
    if (batch >= maxBatches || signal?.aborted) {
      break;
    }
    if (batch > 0 && now() - startedAt >= budgetMs) {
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
