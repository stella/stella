import { panic } from "better-result";
import { and, eq, inArray, isNotNull, sql, type SQLWrapper } from "drizzle-orm";

import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions as d,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
} from "@/api/db/schema";
import type {
  CaseLawRereadPriorClearReason,
  CaseLawRereadPriorState,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { decisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import { replayDisabledFor } from "@/api/lib/case-law/replay-policy";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { CASE_LAW_REREAD_ITEM_TRANSITIONS } from "@/api/lib/case-law/reread-transitions";
import {
  lockCaseLawSourceRows,
  lockExpiredRereadItemsForClearTx,
  lockFreeCaseLawDecisionRows,
  lockRereadItemsForClearTx,
  lockRereadRunTx,
} from "@/api/lib/db/aggregate-lock";
import { transitionScopedBatch } from "@/api/lib/db/transitions";
import { referencedCorpusAddressesTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  isHoldableCorpusAddress,
  lockCorpusAddressesTx,
  recordCorpusAddressHoldsTx,
} from "@/api/lib/legal-search/corpus-address-holds";
import { CORPUS_PACK_PREFIX } from "@/api/lib/legal-search/corpus-pack";
import { packKeyOfPointerSql } from "@/api/lib/legal-search/corpus-pack-pointer-sql";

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

type SourceId = SafeId<"caseLawSource">;

export const rereadRefusal = sql<"alias" | "erased" | "withdrawn" | null>`case
  when not ${loadableDecisionSql()} then 'alias'
  when not ${decisionTextShownSql(d)} then
    case when ${d.redactedAt} is not null then 'erased' else 'withdrawn' end
end`;

export async function replayOff(tx: Transaction, sourceId: SourceId) {
  const [source] = await tx
    .select({ key: caseLawSources.adapterKey })
    .from(caseLawSources)
    .where(eq(caseLawSources.id, sourceId));
  return !!source && replayDisabledFor(source.key);
}

// A stopped run cannot spend its leases, but its unfinished uploads still count.
// A commit spends its own reservation. Count each open decision just once.
export async function mirrorCapacity(
  tx: Transaction,
  sourceId: SourceId,
  spending?: { runId: string; seq: number },
) {
  const i = caseLawRereadItems;
  const r = caseLawRereadRuns;
  const other = spending
    ? sql`(${i.runId},${i.seq}) <> (${spending.runId}::uuid,${spending.seq}::int)`
    : sql`true`;
  const [slots] = await tx
    .select({
      used: sql<number>`count(distinct ${i.decisionId})::int`,
      open: sql<number>`count(distinct ${i.decisionId}) filter (where ${i.state}='done')::int`,
    })
    .from(r)
    .innerJoin(i, eq(i.runId, r.id))
    .leftJoin(d, eq(d.id, i.decisionId))
    .where(
      and(
        eq(r.sourceId, sourceId),
        sql`((${i.state}='done' and ${d.corpusMirrorStatus}='pending') or
       (${r.status}='active' and ${i.leaseUntil}>clock_timestamp() and ${other}))`,
      ),
    );
  if (!slots) {
    return panic("Missing mirror counts");
  }
  if (slots.open >= 3) {
    return "full";
  }
  return slots.used >= 3 ? "leased" : "available";
}

type CreateSealedRereadRunParams = {
  sourceId: SafeId<"caseLawSource">;
  parserVersion: number;
  entries: readonly Pick<
    typeof caseLawRereadItems.$inferSelect,
    "decisionId" | "inputDigest" | "outputDigest"
  >[];
  stopAfter?: number | null;
};

type CreateSealedRereadRunResult = {
  runId: SafeId<"caseLawRereadRun">;
  listedCount: number;
};

const REREAD_LIMIT = 200;
export function checkRereadLimit(
  size: number,
  stopAfter: number | null = null,
) {
  if (size > REREAD_LIMIT || (stopAfter ?? size) > REREAD_LIMIT) {
    panic(`Reread limit is ${REREAD_LIMIT}`);
  }
}

/**
 * Create a fixed-list re-read run, write every listed decision in deterministic
 * `seq` order, and seal the run in the same transaction so membership cannot
 * change afterward.
 */
export const createSealedRereadRunTx = async (
  tx: Transaction,
  {
    sourceId,
    parserVersion,
    entries: supplied,
    stopAfter = null,
  }: CreateSealedRereadRunParams,
): Promise<CreateSealedRereadRunResult> => {
  const entries = supplied.map((entry) => ({ ...entry }));
  checkRereadLimit(entries.length, stopAfter);
  // audit: skip — internal case-law ingestion run bookkeeping; public case-law data
  await lockCaseLawSourceRows({
    tx,
    sourceIds: [sourceId],
    strength: "update",
  });
  if (!(await replayOff(tx, sourceId))) {
    return panic("Background replay must be off");
  }
  const [active] = await tx
    .select({ id: caseLawRereadRuns.id })
    .from(caseLawRereadRuns)
    .where(
      and(
        eq(caseLawRereadRuns.sourceId, sourceId),
        inArray(caseLawRereadRuns.status, ["active", "paused"]),
      ),
    )
    .limit(1);
  if (active) {
    return panic("Active run");
  }
  const runId = createSafeId<"caseLawRereadRun">();
  await tx.insert(caseLawRereadRuns).values({
    id: runId,
    sourceId,
    stopAfter,
    parserVersion,
    listedCount: entries.length,
    sealedAt: null,
  });

  for (let offset = 0; offset < entries.length; offset += INSERT_CHUNK_SIZE) {
    const chunk = entries.slice(offset, offset + INSERT_CHUNK_SIZE);
    const owned = await tx
      .select({ id: d.id })
      .from(d)
      .where(
        and(
          eq(d.sourceId, sourceId),
          inArray(
            d.id,
            chunk.map((e) => e.decisionId),
          ),
        ),
      );
    if (owned.length !== chunk.length) {
      return tx.rollback();
    }
    await tx.insert(caseLawRereadItems).values(
      chunk.map((entry, index) => ({
        runId,
        seq: offset + index + 1,
        ...entry,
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

  return { runId, listedCount: entries.length };
};

type LockedRereadItemKey = {
  runId: SafeId<"caseLawRereadRun">;
  seq: number;
};

const itemPairs = (items: readonly LockedRereadItemKey[]) => {
  const pairs = sql.join(
    items.map(({ runId, seq }) => sql`(${runId}, ${seq})`),
    sql`, `,
  );
  return sql`(${caseLawRereadItems.runId}, ${caseLawRereadItems.seq}) IN (${pairs})`;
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
  const cleared = await tx
    .update(caseLawRereadItems)
    .set(clear.set)
    .where(
      and(
        clear.setWhere,
        itemPairs(locked),
        isNotNull(caseLawRereadItems.priorSnapshot),
      ),
    )
    .returning({ seq: caseLawRereadItems.seq });
  return cleared.length;
};

type SettleRereadItemOutcome =
  | {
      readonly state: "done";
      readonly priorSnapshot: CaseLawRereadPriorState;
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
    leaseUntil,
    outcome: requested,
  }: {
    readonly runId: SafeId<"caseLawRereadRun">;
    readonly seq: number;
    readonly leaseUntil?: Date;
    readonly outcome: SettleRereadItemOutcome;
  },
): Promise<boolean> => {
  // audit: skip — public corpus settlement counters share the item transition
  const run = await lockRereadRunTx(tx, runId);
  if (
    run?.status !== "active" ||
    !(await replayOff(tx, run.sourceId)) ||
    (requested.state === "done" &&
      (await mirrorCapacity(tx, run.sourceId, { runId, seq })) !==
        "available") ||
    run.settledCount >= (run.stopAfter ?? run.listedCount)
  ) {
    return false;
  }
  const [decision] = await tx
    .select({ reason: rereadRefusal })
    .from(caseLawRereadItems)
    .innerJoin(d, eq(d.id, caseLawRereadItems.decisionId))
    .where(
      and(eq(caseLawRereadItems.runId, runId), eq(caseLawRereadItems.seq, seq)),
    );
  // The snapshot trigger rejects missing or marked rows. Also fence aliases
  // awaiting their mark, rolling back a write that reached settlement.
  if (requested.state === "done" && decision?.reason === "alias") {
    return false;
  }
  const outcome =
    decision?.reason === "alias"
      ? ({ state: "refused", refusalReason: decision.reason } as const)
      : requested;
  const settleNo = run.settledCount + 1;
  const baseSet: Record<string, unknown> = {
    leaseUntil: null,
    completedAt: sql`now()`,
    settleNo,
  };
  let set: Record<string, unknown> = baseSet;
  switch (outcome.state) {
    case "done":
      set = {
        ...baseSet,
        priorSnapshot: outcome.priorSnapshot,
        priorTextS3Key: outcome.priorSnapshot.textS3Key,
        priorNormalizedS3Key: outcome.priorSnapshot.normalizedS3Key,
        priorAstS3Key: outcome.priorSnapshot.astS3Key,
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
  if (!changed.length) {
    return false;
  }
  const counters = replayWrite(caseLawRereadRuns, {
    settledCount: settleNo,
    technicalStreak:
      outcome.state === "refused" && outcome.refusalReason === "technical"
        ? run.technicalStreak
        : 0,
  });
  await tx
    .update(caseLawRereadRuns)
    .set(counters.set)
    .where(and(counters.setWhere, eq(caseLawRereadRuns.id, runId)));
  // A holder can expire while it owns both locks. Roll the entire replacement back.
  if (leaseUntil) {
    const [live] = await tx
      .select({ id: caseLawRereadRuns.id })
      .from(caseLawRereadRuns)
      .where(
        and(
          eq(caseLawRereadRuns.id, runId),
          sql`clock_timestamp() < ${leaseUntil.toISOString()}::timestamptz`,
        ),
      );
    if (!live) {
      tx.rollback();
    }
  }
  return true;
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
      {
        decisionIds,
        reason,
        batchLimit,
      },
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
    // Finished keys cannot change. Discover them before locking so expiry
    // follows the same address -> decision -> item order as replacement.
    const address = (column: SQLWrapper) =>
      sql<string | null>`coalesce(${packKeyOfPointerSql(column)}, ${column})`;
    const due = await tx
      .select({
        runId: caseLawRereadItems.runId,
        seq: caseLawRereadItems.seq,
        decisionId: caseLawRereadItems.decisionId,
        text: address(caseLawRereadItems.priorTextS3Key),
        sections: address(caseLawRereadItems.priorNormalizedS3Key),
        ast: address(caseLawRereadItems.priorAstS3Key),
      })
      .from(caseLawRereadItems)
      .where(
        and(
          isNotNull(caseLawRereadItems.priorSnapshot),
          sql`${caseLawRereadItems.priorExpiresAt} <= now()`,
        ),
      )
      .orderBy(
        caseLawRereadItems.priorExpiresAt,
        caseLawRereadItems.runId,
        caseLawRereadItems.seq,
      )
      .limit(batchLimit);
    const addressesOf = (row: (typeof due)[number]) =>
      [row.text, row.sections, row.ast].filter(
        (key): key is string =>
          key !== null &&
          key.length <= 512 &&
          isHoldableCorpusAddress(key) &&
          (key.startsWith(CORPUS_PACK_PREFIX) ||
            key.split("/").at(3) === row.decisionId),
      );
    await lockCorpusAddressesTx(tx, due.flatMap(addressesOf));
    const free = await lockFreeCaseLawDecisionRows({
      tx,
      decisionIds: due.map(({ decisionId }) => decisionId),
    });
    const candidates = due.filter(({ decisionId }) => free.has(decisionId));
    if (candidates.length === 0) {
      return 0;
    }
    const locked = await lockExpiredRereadItemsForClearTx(
      tx,
      itemPairs(candidates),
      batchLimit,
    );
    const cleared = await clearLockedRereadPriorStatesTx(tx, {
      locked,
      reason: "expired",
    });
    const ids = new Set(locked.map(({ runId, seq }) => `${runId}:${seq}`));
    const released = candidates.filter(({ runId, seq }) =>
      ids.has(`${runId}:${seq}`),
    );
    const addresses = [...new Set(released.flatMap(addressesOf))];
    const referenced = await referencedCorpusAddressesTx(tx, {
      decisionIds: released.map(({ decisionId }) => decisionId),
      addresses,
    });
    await recordCorpusAddressHoldsTx(
      tx,
      addresses.filter((key) => !referenced.has(key)),
    );
    return cleared;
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
