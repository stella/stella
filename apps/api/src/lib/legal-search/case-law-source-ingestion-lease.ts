import { Result } from "better-result";
import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

import { sleep } from "@stll/concurrency/sleep";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import { setSharedTransactionLifetime } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { lockCaseLawSourceIngestionLease } from "@/api/lib/db/aggregate-lock";
import {
  type FencedTransactionRunner,
  fenceTransactions,
} from "@/api/lib/db/fenced-transaction";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { openPublisherHoldUntilMs } from "@/api/lib/legal-search/publisher-refusal-hold-read";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const SOURCE_INGESTION_LEASE_MS = 60 * 60 * 1000;
const SOURCE_LEASE_HEARTBEAT_MS = SOURCE_INGESTION_LEASE_MS / 6;
export const SOURCE_LEASE_LOSS_MESSAGE = {
  rejected: "Case-law source ingestion lease was lost",
  unconfirmed: "Case-law source ingestion lease renewal could not be confirmed",
  interrupted: "Case-law source ingestion lease heartbeat was interrupted",
} as const;

/** A rejected lease check stops ingestion and rolls back any guarded write. */
export const assertCaseLawSourceLeaseOwned = (owned: boolean): void => {
  if (!owned) {
    throw new ConcurrentModificationError({
      message: SOURCE_LEASE_LOSS_MESSAGE.rejected,
    });
  }
};

type CaseLawSourceLeasePurpose =
  (typeof caseLawSources.$inferSelect)["ingestionLeasePurpose"];

export type CaseLawSourceIngestionLease = {
  beforeDatabaseMark: () => Promise<void>;
  beforeRemoteEffect: <T>(effect: () => Promise<T>) => Promise<T>;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
  /** The source's publisher hold, if it was open when the lease was claimed. */
  publisherHeldUntilMs: number | undefined;
  purpose: CaseLawSourceLeasePurpose;
  release: () => Promise<void>;
  source: typeof caseLawSources.$inferSelect;
};

const DECISION_MERGE_EPOCH_ADVANCE = {
  ingestion: 0,
  "decision-merge": 1,
} as const satisfies Record<CaseLawSourceLeasePurpose, number>;

type AcquireCaseLawSourceIngestionLeaseOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  purpose?: CaseLawSourceLeasePurpose;
  /** Cleanup may need a fresh bounded schema-lane retry after work stopped. */
  releaseDb?: ScopedDb;
  /** Absolute turn ceiling. Renewals may extend ownership only up to it. */
  deadlineAtMs?: number | undefined;
  claimSignal?: AbortSignal | undefined;
  reconciliation?: boolean | undefined;
};

const nextLeaseExpiry = (deadlineAtMs = Infinity): Date =>
  new Date(
    Math.min(
      Temporal.Now.instant().epochMilliseconds + SOURCE_INGESTION_LEASE_MS,
      deadlineAtMs,
    ),
  );

/**
 * Claim the single fetch/checkpoint writer for one source without holding a
 * database connection across remote I/O. Every caller receives the source row
 * read after the claim, so a replacement cannot start from a pre-lease cursor.
 */
export const acquireCaseLawSourceIngestionLease = async ({
  scopedDb,
  sourceId,
  purpose = "ingestion",
  releaseDb = scopedDb,
  deadlineAtMs,
  claimSignal,
  reconciliation,
}: AcquireCaseLawSourceIngestionLeaseOptions): Promise<CaseLawSourceIngestionLease | null> => {
  const leaseToken = createSafeId<"caseLawSourceIngestionLease">();
  const claimedSource = await scopedDb(async (tx) => {
    claimSignal?.throwIfAborted();
    // audit: skip — ephemeral mutual-exclusion state for public ingestion
    const claimed = (
      await tx
        .update(caseLawSources)
        .set({
          ingestionLeaseExpiresAt: nextLeaseExpiry(deadlineAtMs),
          ingestionLeaseToken: leaseToken,
          ingestionLeasePurpose: purpose,
          ingestionLeaseReconciliation: reconciliation ?? null,
          decisionMergeEpoch: sql`${caseLawSources.decisionMergeEpoch} + ${DECISION_MERGE_EPOCH_ADVANCE[purpose]}`,
          updatedAt: sql`${caseLawSources.updatedAt}`,
        })
        .where(
          and(
            eq(caseLawSources.id, sourceId),
            or(
              isNull(caseLawSources.ingestionLeaseToken),
              lte(caseLawSources.ingestionLeaseExpiresAt, sql`now()`),
            ),
          ),
        )
        .returning({ id: caseLawSources.id })
    ).at(0);
    if (!claimed) {
      return null;
    }
    const row = (
      await tx
        .select({
          source: caseLawSources,
          publisherHeldUntilMs: openPublisherHoldUntilMs,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0);
    claimSignal?.throwIfAborted();
    return row;
  });
  if (!claimedSource) {
    return null;
  }

  const beforeDatabaseMark = async (): Promise<void> => {
    const renewed = await scopedDb(
      async (tx) =>
        await writeCaseLawSourceLeaseRenewal(tx, {
          sourceId,
          leaseToken,
          purpose,
          action: "renew",
          deadlineAtMs,
        }),
    );
    assertCaseLawSourceLeaseOwned(renewed);
  };

  return {
    beforeDatabaseMark,
    beforeRemoteEffect: async (effect) => {
      await beforeDatabaseMark();
      const result = await effect();
      await beforeDatabaseMark();
      return result;
    },
    leaseToken,
    publisherHeldUntilMs: claimedSource.publisherHeldUntilMs ?? undefined,
    purpose,
    release: async () => {
      await releaseDb(async (tx) => {
        // audit: skip — releases only this caller's ephemeral lease
        await tx
          .update(caseLawSources)
          .set({
            ingestionLeaseExpiresAt: null,
            ingestionLeaseToken: null,
            ingestionLeasePurpose: "ingestion",
            ingestionLeaseReconciliation: null,
            updatedAt: sql`${caseLawSources.updatedAt}`,
          })
          .where(
            and(
              eq(caseLawSources.id, sourceId),
              eq(caseLawSources.ingestionLeaseToken, leaseToken),
              eq(caseLawSources.ingestionLeasePurpose, purpose),
            ),
          );
      });
    },
    source: claimedSource.source,
  };
};

/**
 * Run one bounded source operation while owning its ingestion lease.
 *
 * A held lease remains a typed `null` outcome. Once acquisition succeeds,
 * this owner is the only code responsible for releasing it.
 */
export const withCaseLawSourceIngestionLease = async <T>(
  options: AcquireCaseLawSourceIngestionLeaseOptions,
  work: (lease: CaseLawSourceIngestionLease) => Promise<T>,
): Promise<T | null> => {
  const lease = await acquireCaseLawSourceIngestionLease(options);
  if (lease === null) {
    return null;
  }
  try {
    return await work(lease);
  } finally {
    await lease.release();
  }
};

/**
 * Write lease bookkeeping with the unexpired token. A fenced recovery can
 * spend the listing proof here without changing the heartbeat's expiry.
 */
export const writeCaseLawSourceLeaseRenewal = async (
  tx: Transaction,
  {
    sourceId,
    leaseToken,
    purpose,
    action,
    deadlineAtMs,
  }: {
    sourceId: SafeId<"caseLawSource">;
    leaseToken: SafeId<"caseLawSourceIngestionLease">;
    purpose: CaseLawSourceLeasePurpose;
    action: "renew" | "consume-listing-proof";
    deadlineAtMs?: number | undefined;
  },
): Promise<boolean> => {
  const consume = action === "consume-listing-proof";
  // audit: skip — renews ownership or spends internal recovery bookkeeping
  const updated = await tx
    .update(caseLawSources)
    .set({
      ingestionLeaseExpiresAt: consume
        ? undefined
        : nextLeaseExpiry(deadlineAtMs),
      lastCompleteListingAt: consume ? null : undefined,
      updatedAt: consume ? undefined : sql`${caseLawSources.updatedAt}`,
    })
    .where(
      and(
        eq(caseLawSources.id, sourceId),
        eq(caseLawSources.ingestionLeaseToken, leaseToken),
        eq(caseLawSources.ingestionLeasePurpose, purpose),
        sql`${caseLawSources.ingestionLeaseExpiresAt} > now()`,
        consume ? isNotNull(caseLawSources.lastCompleteListingAt) : undefined,
      ),
    )
    .returning({ id: caseLawSources.id });
  return updated.length === 1;
};

const SOURCE_LEASE_RENEWAL_MARGIN_MS = 60_000;
export const SOURCE_LEASE_RENEWAL_TIMEOUT_MS = 60_000;

type SourceLeaseLoss = {
  type: "lease-lost";
  reason: keyof typeof SOURCE_LEASE_LOSS_MESSAGE;
  message: string;
};

export type WaitForSourceLeaseTimer = (
  delayMs: number,
  signal: AbortSignal,
) => Promise<void>;

type RenewingSourceLeaseOptions = AcquireCaseLawSourceIngestionLeaseOptions & {
  signal: AbortSignal | undefined;
  /** Local turn cancellation invalidates even the settlement-only write path. */
  turn?:
    | {
        signal: AbortSignal;
        assertTime: () => void;
        trackCancelledWork?: ((completion: Promise<void>) => void) | undefined;
      }
    | undefined;
  waitForTimer: WaitForSourceLeaseTimer | undefined;
};

export type RenewingCaseLawSourceIngestionLease = Pick<
  CaseLawSourceIngestionLease,
  "beforeDatabaseMark" | "leaseToken" | "publisherHeldUntilMs" | "source"
> & {
  beforePublisherRequest: () => Promise<void>;
  fencedDb: FencedTransactionRunner<Transaction>;
};

type RenewingSourceLease = {
  lease: RenewingCaseLawSourceIngestionLease;
  signal: AbortSignal;
};

type RenewingSourceLeaseOutcome<T> =
  | { type: "finished"; value: T }
  | { type: "failed"; error: unknown }
  | SourceLeaseLoss
  | null;

const SOURCE_LEASE_RELEASE_FAILURE = failureSink({
  event: "case_law.source_ingestion_lease.release_failed",
  expected: [],
});

const fencedSourceLeaseDb = ({
  scopedDb,
  sourceId,
  leaseToken,
  assertActive,
  onRejected,
  limitLifetime,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
  assertActive: () => void;
  onRejected: () => void;
  limitLifetime: boolean;
}): FencedTransactionRunner<Transaction> =>
  fenceTransactions({
    open: async (write) =>
      await scopedDb(async (tx) => {
        assertActive();
        if (limitLifetime) {
          // A stopped JS callback can leave the session idle in a transaction.
          // Keep the database fence inside the same window as cancellation grace.
          await setSharedTransactionLifetime(
            tx,
            SOURCE_LEASE_RENEWAL_TIMEOUT_MS,
          );
        }
        const result = await write(tx);
        assertActive();
        return result;
      }),
    enter: async (tx) => {
      if (
        !(await lockCaseLawSourceIngestionLease({ tx, sourceId, leaseToken }))
      ) {
        onRejected();
      }
      assertActive();
    },
  });

const runCancellableLeaseWork = async <T>(
  work: () => Promise<T>,
  turn: RenewingSourceLeaseOptions["turn"],
  dispose: () => Promise<void>,
): Promise<Result<T, unknown>> => {
  const turnSignal = turn?.signal;
  const working = Result.tryPromise({ try: work, catch: (error) => error });
  const interrupt = new AbortController();
  try {
    if (turnSignal === undefined) {
      return await working;
    }
    const cancelled = new Promise<Result<T, unknown>>((resolve) => {
      const settle = () => {
        const reason: unknown = turnSignal.reason;
        resolve(Result.err(reason));
      };
      if (turnSignal.aborted) {
        settle();
        return;
      }
      turnSignal.addEventListener("abort", settle, {
        once: true,
        signal: interrupt.signal,
      });
    });
    const result = await Promise.race([working, cancelled]);
    if (turnSignal.aborted) {
      turn?.trackCancelledWork?.(working.then(() => undefined));
    }
    return result;
  } finally {
    interrupt.abort();
    await dispose();
  }
};

const runLeaseHeartbeat = async ({
  heartbeatSignal,
  waitForTimer,
  renew,
  onInterrupted,
}: {
  heartbeatSignal: AbortSignal;
  waitForTimer: WaitForSourceLeaseTimer;
  renew: () => Promise<void>;
  onInterrupted: () => void;
}): Promise<void> => {
  const stopped = (): boolean => heartbeatSignal.aborted;
  while (!stopped()) {
    const waited = await Result.tryPromise({
      try: async () =>
        await waitForTimer(SOURCE_LEASE_HEARTBEAT_MS, heartbeatSignal),
      catch: (error) => error,
    });
    if (stopped()) {
      return;
    }
    if (Result.isError(waited)) {
      onInterrupted();
      return;
    }
    await renew();
  }
};

/** Own renewal for a unit that can spend a full lease between database marks. */
export const withRenewingCaseLawSourceIngestionLease = async <T>(
  {
    signal: callerSignal,
    turn,
    waitForTimer = async (ms, signal) => {
      await sleep(ms, { signal });
    },
    ...options
  }: RenewingSourceLeaseOptions,
  work: (owned: RenewingSourceLease) => Promise<T>,
): Promise<RenewingSourceLeaseOutcome<T>> => {
  let loss: SourceLeaseLoss | undefined;
  const turnSignal = turn?.signal;
  const runOwnedUnit = async (
    claimed: CaseLawSourceIngestionLease,
  ): Promise<RenewingSourceLeaseOutcome<T>> => {
    const ownership = new AbortController();
    const stop = new AbortController();
    const writeOwnership =
      turnSignal === undefined
        ? ownership.signal
        : AbortSignal.any([ownership.signal, turnSignal]);
    const signal =
      callerSignal === undefined
        ? writeOwnership
        : AbortSignal.any([callerSignal, writeOwnership]);
    const heartbeatSignal = AbortSignal.any([signal, stop.signal]);
    let completed = false;
    let expiresAtMs = claimed.source.ingestionLeaseExpiresAt?.getTime() ?? 0;
    const lose = (reason: SourceLeaseLoss["reason"]): void => {
      if (completed) {
        return;
      }
      const lost: SourceLeaseLoss = {
        type: "lease-lost",
        reason,
        message: SOURCE_LEASE_LOSS_MESSAGE[reason],
      };
      // A late renewal still invalidates settlement ownership, but it does
      // not replace a cancellation the caller already delivered.
      if (!callerSignal?.aborted && !turnSignal?.aborted) {
        loss ??= lost;
      }
      ownership.abort(lost);
    };

    const deadlineAtMs = options.deadlineAtMs ?? Infinity;
    const remainingRenewalTime = (nowMs: number): number =>
      expiresAtMs -
      nowMs -
      (expiresAtMs < deadlineAtMs ? SOURCE_LEASE_RENEWAL_MARGIN_MS : 0);
    const assertLeaseTime = (): void => {
      turn?.assertTime();
      if (remainingRenewalTime(Temporal.Now.instant().epochMilliseconds) <= 0) {
        lose("unconfirmed");
      }
      signal.throwIfAborted();
    };

    // oxlint-disable-next-line no-retained-promise/no-retained-promise -- one ingestion unit's own renewal, shared by its heartbeat and marks
    let pending: Promise<void> | undefined;
    const renew = async (): Promise<void> => {
      // The heartbeat and immediate marks share an in-flight renewal. Once
      // ownership is uncertain the unit never attempts to renew again.
      if (signal.aborted) {
        return;
      }
      pending ??= (async () => {
        const startedAtMs = Temporal.Now.instant().epochMilliseconds;
        const timeoutMs = Math.min(
          remainingRenewalTime(startedAtMs),
          SOURCE_LEASE_RENEWAL_TIMEOUT_MS,
        );
        if (timeoutMs <= 0) {
          lose("unconfirmed");
          return;
        }
        const timer = new AbortController();
        const renewal = Result.tryPromise({
          try: claimed.beforeDatabaseMark,
          catch: (error) =>
            ConcurrentModificationError.is(error)
              ? ("rejected" as const)
              : ("unconfirmed" as const),
        });
        const deadline = Result.tryPromise({
          try: async () => await waitForTimer(timeoutMs, timer.signal),
          catch: (error) => error,
        }).then(() => Result.err("unconfirmed" as const));
        // A transport that settles late cannot revive this unit. Its SQL
        // still needs the old, unexpired token and release remains token-scoped.
        const result = await Promise.race([renewal, deadline]).finally(() => {
          timer.abort();
        });
        if (Result.isError(result)) {
          lose(result.error);
          return;
        }
        if (
          Temporal.Now.instant().epochMilliseconds >=
          startedAtMs + timeoutMs
        ) {
          lose("unconfirmed");
          return;
        }
        // The write computes its expiry inside the transaction. The attempt's
        // start gives a conservative bound before any pool or lock wait.
        expiresAtMs = Math.min(
          startedAtMs + SOURCE_INGESTION_LEASE_MS,
          deadlineAtMs,
        );
      })().finally(() => {
        pending = undefined;
      });
      await pending;
    };

    const beforeDatabaseMark = async (): Promise<void> => {
      turn?.assertTime();
      signal.throwIfAborted();
      await renew();
      turn?.assertTime();
      signal.throwIfAborted();
    };
    const beforePublisherRequest = async (): Promise<void> => {
      assertLeaseTime();
      const renewal = pending;
      if (renewal !== undefined) {
        await renewal;
      }
      assertLeaseTime();
    };
    const fenceWrites = (writeSignal: AbortSignal) =>
      fencedSourceLeaseDb({
        scopedDb: options.scopedDb,
        sourceId: options.sourceId,
        leaseToken: claimed.leaseToken,
        assertActive: () => {
          turn?.assertTime();
          writeSignal.throwIfAborted();
        },
        onRejected: () => lose("rejected"),
        limitLifetime: turn !== undefined,
      });
    const lease: RenewingCaseLawSourceIngestionLease = {
      beforeDatabaseMark,
      beforePublisherRequest,
      fencedDb: fenceWrites(signal),
      leaseToken: claimed.leaseToken,
      publisherHeldUntilMs: claimed.publisherHeldUntilMs,
      source: claimed.source,
    };

    const renewing = runLeaseHeartbeat({
      heartbeatSignal,
      waitForTimer,
      renew,
      onInterrupted: () => lose("interrupted"),
    });
    const result = await runCancellableLeaseWork(
      async () => {
        signal.throwIfAborted();
        const value = await work({ lease, signal });
        completed = true;
        return value;
      },
      turn,
      async () => {
        stop.abort();
        await renewing;
      },
    );
    if (loss !== undefined) {
      return loss;
    }
    if (Result.isError(result)) {
      return { type: "failed", error: result.error };
    }
    return { type: "finished", value: result.value };
  };
  const owned = await Result.tryPromise({
    try: async () =>
      await withCaseLawSourceIngestionLease(
        { ...options, claimSignal: turnSignal },
        runOwnedUnit,
      ),
    catch: (error) => error,
  });
  if (Result.isOk(owned)) {
    return owned.value;
  }
  if (loss !== undefined) {
    observeFailure(owned.error, {
      sink: SOURCE_LEASE_RELEASE_FAILURE,
      ctx: { source: options.sourceId },
    });
    return loss;
  }
  return { type: "failed", error: owned.error };
};

export type HeldCaseLawSourceIngestionLease = {
  lease: CaseLawSourceIngestionLease;
  release: () => Promise<void>;
};

/**
 * The owner's form for work that cannot be one callback (a per-document tick,
 * a script whose work spans top-level statements). The lease still runs inside
 * withCaseLawSourceIngestionLease, so its release stays in the owner's
 * `finally`; `release` only ends that work and waits for it.
 */
export const holdCaseLawSourceIngestionLease = async (
  options: AcquireCaseLawSourceIngestionLeaseOptions,
  runWithLease: typeof withCaseLawSourceIngestionLease = withCaseLawSourceIngestionLease,
): Promise<HeldCaseLawSourceIngestionLease | null> => {
  let markStarted!: (lease: CaseLawSourceIngestionLease) => void;
  const started = new Promise<CaseLawSourceIngestionLease>((resolve) => {
    markStarted = resolve;
  });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const run = runWithLease(options, async (lease) => {
    markStarted(lease);
    await finished;
  });
  const lease = await Promise.race([run.then(() => null), started]);
  if (lease === null) {
    return null;
  }
  return {
    lease,
    release: async () => {
      finish();
      await run;
    },
  };
};
