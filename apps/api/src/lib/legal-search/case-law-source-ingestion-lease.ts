import { Result } from "better-result";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";

import { sleep } from "@stll/concurrency/sleep";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { lockCaseLawSourceIngestionLease } from "@/api/lib/db/aggregate-lock";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const SOURCE_INGESTION_LEASE_MS = 60 * 60 * 1000;
const SOURCE_LEASE_HEARTBEAT_MS = SOURCE_INGESTION_LEASE_MS / 6;
export const SOURCE_LEASE_LOSS_MESSAGE = {
  rejected: "Case-law source ingestion lease was lost",
  unconfirmed: "Case-law source ingestion lease renewal could not be confirmed",
  interrupted: "Case-law source ingestion lease heartbeat was interrupted",
} as const;

type CaseLawSourceLeasePurpose =
  (typeof caseLawSources.$inferSelect)["ingestionLeasePurpose"];

export type CaseLawSourceIngestionLease = {
  beforeDatabaseMark: () => Promise<void>;
  beforeRemoteEffect: <T>(effect: () => Promise<T>) => Promise<T>;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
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
};

const nextLeaseExpiry = (): Date =>
  new Date(
    Temporal.Now.instant().epochMilliseconds + SOURCE_INGESTION_LEASE_MS,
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
}: AcquireCaseLawSourceIngestionLeaseOptions): Promise<CaseLawSourceIngestionLease | null> => {
  const leaseToken = createSafeId<"caseLawSourceIngestionLease">();
  const source = await scopedDb(async (tx) => {
    // audit: skip — ephemeral mutual-exclusion state for public ingestion
    const claimed = (
      await tx
        .update(caseLawSources)
        .set({
          ingestionLeaseExpiresAt: nextLeaseExpiry(),
          ingestionLeaseToken: leaseToken,
          ingestionLeasePurpose: purpose,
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
    return (
      await tx
        .select()
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0);
  });
  if (!source) {
    return null;
  }

  const renewLeaseTx = async (tx: Transaction) => {
    // audit: skip — renews ephemeral ownership without domain mutation
    const renewed = await tx
      .update(caseLawSources)
      .set({
        ingestionLeaseExpiresAt: nextLeaseExpiry(),
        updatedAt: sql`${caseLawSources.updatedAt}`,
      })
      .where(
        and(
          eq(caseLawSources.id, sourceId),
          eq(caseLawSources.ingestionLeaseToken, leaseToken),
          eq(caseLawSources.ingestionLeasePurpose, purpose),
          sql`${caseLawSources.ingestionLeaseExpiresAt} > now()`,
        ),
      )
      .returning({ id: caseLawSources.id });
    return renewed.at(0);
  };

  const beforeDatabaseMark = async (): Promise<void> => {
    const renewed = await scopedDb(renewLeaseTx);
    if (!renewed) {
      throw new ConcurrentModificationError({
        message: SOURCE_LEASE_LOSS_MESSAGE.rejected,
      });
    }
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
    source,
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

type SourceLeaseLoss = {
  type: "lease-lost";
  reason: keyof typeof SOURCE_LEASE_LOSS_MESSAGE;
  message: string;
};

export type WaitForSourceLeaseRenewal = (
  delayMs: number,
  signal: AbortSignal,
) => Promise<void>;

type RenewingSourceLeaseOptions = AcquireCaseLawSourceIngestionLeaseOptions & {
  signal: AbortSignal | undefined;
  waitForRenewal: WaitForSourceLeaseRenewal | undefined;
};

export type RenewingCaseLawSourceIngestionLease = Pick<
  CaseLawSourceIngestionLease,
  "beforeDatabaseMark" | "leaseToken"
> & { fencedDb: ScopedDb };

type RenewingSourceLease = {
  lease: RenewingCaseLawSourceIngestionLease;
  signal: AbortSignal;
};

const SOURCE_LEASE_RELEASE_FAILURE = failureSink({
  event: "case_law.source_ingestion_lease.release_failed",
  expected: [],
});

/** Own renewal for a unit that can spend a full lease between database marks. */
export const withRenewingCaseLawSourceIngestionLease = async <T>(
  {
    signal: callerSignal,
    waitForRenewal = async (ms, signal) => {
      await sleep(ms, { signal });
    },
    ...options
  }: RenewingSourceLeaseOptions,
  work: (owned: RenewingSourceLease) => Promise<T>,
): Promise<{ type: "finished"; value: T } | SourceLeaseLoss | null> => {
  let loss: SourceLeaseLoss | undefined;
  return await withCaseLawSourceIngestionLease(options, async (claimed) => {
    const ownership = new AbortController();
    const stop = new AbortController();
    const signal =
      callerSignal === undefined
        ? ownership.signal
        : AbortSignal.any([callerSignal, ownership.signal]);
    const heartbeatSignal = AbortSignal.any([signal, stop.signal]);
    const lose = (reason: SourceLeaseLoss["reason"]): void => {
      loss ??= {
        type: "lease-lost",
        reason,
        message: SOURCE_LEASE_LOSS_MESSAGE[reason],
      };
      ownership.abort(loss);
    };

    let pending: Promise<void> | undefined;
    const renew = async (): Promise<void> => {
      // The heartbeat and immediate marks share an in-flight renewal. Once
      // ownership is uncertain the unit never attempts to renew again.
      if (signal.aborted) {
        return;
      }
      pending ??= (async () => {
        const result = await Result.tryPromise({
          try: claimed.beforeDatabaseMark,
          catch: (error) => error,
        });
        if (Result.isError(result)) {
          lose(
            ConcurrentModificationError.is(result.error)
              ? "rejected"
              : "unconfirmed",
          );
        }
      })().finally(() => {
        pending = undefined;
      });
      await pending;
    };

    const beforeDatabaseMark = async (): Promise<void> => {
      signal.throwIfAborted();
      await renew();
      signal.throwIfAborted();
    };
    const fencedDb: ScopedDb = async (write) =>
      await options.scopedDb(async (tx) => {
        signal.throwIfAborted();
        if (
          !(await lockCaseLawSourceIngestionLease({
            tx,
            sourceId: options.sourceId,
            leaseToken: claimed.leaseToken,
          }))
        ) {
          lose("rejected");
        }
        signal.throwIfAborted();
        const result = await write(tx);
        signal.throwIfAborted();
        return result;
      });
    const lease = {
      beforeDatabaseMark,
      fencedDb,
      leaseToken: claimed.leaseToken,
    };

    const heartbeat = async (): Promise<void> => {
      while (!heartbeatSignal.aborted) {
        const waited = await Result.tryPromise({
          try: async () =>
            await waitForRenewal(SOURCE_LEASE_HEARTBEAT_MS, heartbeatSignal),
          catch: (error) => error,
        });
        if (heartbeatSignal.aborted) {
          return;
        }
        if (Result.isError(waited)) {
          lose("interrupted");
          return;
        }
        // db-await-in-loop: one renewal per heartbeat, joined before release
        await renew();
      }
    };
    const renewing = heartbeat();
    const result = await Result.tryPromise({
      try: async () => {
        signal.throwIfAborted();
        return await work({ lease, signal });
      },
      catch: (error) => error,
    }).finally(async () => {
      stop.abort();
      await renewing;
    });
    if (loss !== undefined) {
      return loss;
    }
    if (Result.isError(result)) {
      throw result.error;
    }
    return { type: "finished" as const, value: result.value };
  }).catch((error: unknown) => {
    if (loss === undefined) {
      throw error;
    }
    observeFailure(error, {
      sink: SOURCE_LEASE_RELEASE_FAILURE,
      ctx: { source: options.sourceId },
    });
    return loss;
  });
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
