import { panic, Result } from "better-result";
/**
 * The only two doors through which an operator script reaches the case-law
 * tables.
 *
 * Two passes that each behave on their own can still deadlock together: a
 * row-by-row backfill holds row locks on `case_law_decisions` while a citation
 * pass takes `FOR KEY SHARE` on the same rows for its foreign keys. Neither
 * script can know the other is running, so the guarantee lives in the
 * database: every writing pass takes one session-level advisory lock before
 * its first statement, and a second pass waits at the door instead of
 * interleaving.
 *
 * A script does not import a database handle; it asks one of these two
 * functions for one, so there is no third way to reach the tables:
 *
 * - `enterCaseLawMaintenanceLane()` holds the lane and hands out the
 *   write-capable handles.
 * - `openCaseLawReadOnlySession()` hands out handles whose every transaction
 *   is `READ ONLY`. A helper that writes through one fails with SQLSTATE
 *   25006 at the first statement, so a script that claims to only read
 *   cannot quietly become a writer that skipped the lane. The script names
 *   how it reads (`read-brake.ts`): that decides how its transactions wait
 *   for the load verdict and when a statement is cut off.
 *
 * Both return the same shape, so a script with a plan mode and an apply mode
 * picks its door after parsing arguments and runs one body against either.
 *
 * A whole run that must answer soon enters as `whole-run`: the same lane and
 * handles, refused naming the holder once its wait ran out. One that catches
 * its stop signals enters as `until-stopped`, so a stop ends its wait too.
 *
 * A cancellable job enters with a named mode instead. `bounded` is an
 * operator pass: it waits in line for up to its budget and then refuses
 * naming the holder. `periodic` is a scheduled tick: it tries once and skips
 * a held lane or a lane somebody is waiting for, so a tick never takes the
 * lane ahead of a waiting operator pass.
 *
 * Nobody waits in a blocked statement. A session blocked in
 * `pg_advisory_lock` is an active backend, and the load brakes read it as
 * database load for as long as another pass holds the lane. A waiter instead
 * tries `pg_try_advisory_lock` and sleeps in the process between tries (see
 * `db/advisory-lock-poll.ts`), so its session stays idle. Polling loses the
 * server's arrival order, so the lane keeps a line of its own: a waiter that
 * was refused holds the line key shared and an arrival ticket while it polls,
 * and every *first* try of an entry is refused while somebody else is in
 * line. A pass that releases the lane and comes straight back (a batch loop,
 * a reusable session) therefore joins the back of the line instead of taking
 * the lane again ahead of a waiter. Waiters already in line defer only to a
 * lower ticket, so they take the lane in the order they arrived; the lowest
 * ticket defers to nobody, so the line never blocks itself.
 *
 * This is a different lock from the citation-graph transaction owner. That one
 * is transaction-scoped and serializes the standing walk's batches against
 * ingestion; this one is session-scoped and serializes whole operator runs
 * against each other. A pass that also writes the graph still takes the graph
 * lock inside its transactions.
 *
 * The lane holds its own single connection for the life of the process, so
 * the lock cannot be lost to pool recycling. Postgres releases a session
 * advisory lock when that session ends, and every script ends with
 * `process.exit`. A reusable bounded session instead releases its locks
 * after each entry before accepting more work.
 */
import type { ReservedSQL } from "bun";
import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";

import {
  createTtlFlightCache,
  type TtlFlightCache,
} from "@stll/concurrency/ttl-flight-cache";
import { Temporal } from "@stll/time";

import { runUnderCorpusSchemaLane } from "@/api/db/corpus-schema-lane";
import { positiveDedicatedTimeoutMilliseconds } from "@/api/db/dedicated-connection-timeouts";
import type { createLongRunningSession } from "@/api/db/long-running-connection";
import type { rootDb as rootDatabase, Transaction } from "@/api/db/root";
import { terminateReserved } from "@/api/db/sql-close";
import { failRunAtExit } from "@/api/lib/case-law/fail-run-at-exit";
import {
  type BrakedReadKind,
  CASE_LAW_READ_KINDS,
  CASE_LAW_TURN_STATEMENT_TIMEOUT_MS,
  type CaseLawReadBrake,
  caseLawReadKindOf,
  type CaseLawReadRefusal,
  type CaseLawScriptReads,
  createCaseLawReadBrake,
} from "@/api/lib/case-law/read-brake";
import {
  type AdvisoryLockLine,
  type AdvisoryLockPollOutcome,
  pollAdvisoryLockInLine,
} from "@/api/lib/db/advisory-lock-poll";
import {
  CASE_LAW_MAINTENANCE_LANE_CHANNEL,
  caseLawMaintenanceLaneLine,
  type CaseLawMaintenanceLaneSession,
  releaseCaseLawMaintenanceLane,
} from "@/api/lib/db/aggregate-lock";
import type { assertDatabaseLoginPosture as checkDatabaseLogin } from "@/api/lib/db/assert-database-login-posture";
import { CASE_LAW_MAINTENANCE_LANE } from "@/api/lib/db/case-law-maintenance-lane-key";

/** Waits longer than this are logged so a stuck pass is visible. */
const MAINTENANCE_LANE_WAIT_LOG_MS = 30_000;

/** Explicit object mode returns one array of rows, independent of driver raw envelopes. */
type ExecuteResult<TRow extends Record<string, unknown>> = TRow[];

/** A root-connection handle: the subset scripts use of the drizzle instance. */
export type CaseLawRootHandle = {
  execute: <TRow extends Record<string, unknown> = Record<string, unknown>>(
    query: SQLWrapper | string,
  ) => PromiseLike<ExecuteResult<TRow>>;
  transaction: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>;
};

/** A transaction runner that sets the ingestion role, as the pipeline uses. */
export type CaseLawIngestionHandle = <T>(
  fn: (tx: Transaction) => Promise<T>,
) => Promise<T>;

/**
 * What either door hands a script. The lane's `rootDb` is the full drizzle
 * instance; the read-only door's is the narrow handle. A script with both a
 * plan and an apply mode writes its body against the narrow shape, which
 * both satisfy.
 */
export type CaseLawScriptHandles = {
  rootDb: CaseLawRootHandle;
  ingestionDb: CaseLawIngestionHandle;
};

/**
 * The write door's handles. Its `rootDb` is the narrow handle, every
 * transaction of which holds the corpus schema lane shared (see
 * `db/corpus-schema-lane.ts`): a root writer would otherwise slip past the
 * lane an upgrade drains, and race its DDL the way the workers used to.
 */
export type CaseLawWriteHandles = {
  rootDb: CaseLawRootHandle;
  ingestionDb: CaseLawIngestionHandle;
};

/** The held lane: what `holdCaseLawMaintenanceLane` returns. */
export type MaintenanceLaneHold = {
  /** Releases the lane and closes its connection. */
  release: () => Promise<void>;
  /** How long the lane was contended before this session held it. */
  waitedMs: number;
};

export type MaintenanceLaneSession = CaseLawWriteHandles & MaintenanceLaneHold;

/**
 * The two members the lane needs from its lock connection. Structural, so a
 * test can hand in a fake without importing Bun's client type.
 */
type MaintenanceLaneSql = {
  unsafe: (
    statement: string,
    values?: readonly string[],
  ) => PromiseLike<readonly Record<string, unknown>[]>;
  end: () => Promise<void>;
};

type HoldLaneOptions = {
  /** Lock connection override for tests; scripts open one on DATABASE_URL. */
  sql?: MaintenanceLaneSql;
  /** Connection admission override for tests. */
  openConnection?: () => Promise<MaintenanceLaneSql>;
  /** Clock override for tests. */
  now?: () => number;
  /** How a refused try waits before the next; tests inject it. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Ends the wait: the line is left, the session ended and the lane not taken. */
  signal?: AbortSignal | undefined;
  /** The release signal; null polls only. Tests on a fake lock connection pass null. */
  listen?: LaneReleaseListener | null;
};

type LaneReleaseListener = NonNullable<AdvisoryLockLine["listen"]>;

/** Hears every release of the lane that a holder announces to its line. */
const listenForLaneRelease: LaneReleaseListener = async (onRelease) => {
  const { listenForLineRelease } =
    await import("@/api/db/advisory-line-signals");
  return await listenForLineRelease(
    CASE_LAW_MAINTENANCE_LANE_CHANNEL,
    onRelease,
  );
};

type LaneWaitOptions = {
  connection: CaseLawMaintenanceLaneSession;
  /** Null waits until granted: the script door has no budget. */
  waitMs: number | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random?: (() => number) | undefined;
  /** The release signal; null polls only. */
  listen?: LaneReleaseListener | null | undefined;
  /** Runs once, when the first try is refused and the waiter has joined the line. */
  onQueued?: () => Promise<void>;
  /** Ends `connection` at once, for a session that could not leave the line. */
  retire: () => Promise<void>;
};

/**
 * The one wait for the lane, shared by every door that waits: a first try
 * behind the line, then tries from the line until granted or out of time.
 * The line is left on every way out of the wait, a throw included, so it
 * does not rest on the caller ending the session; a session that cannot
 * leave it is retired.
 */
const waitForMaintenanceLane = async ({
  connection,
  waitMs,
  now,
  sleep: pause,
  random,
  listen = listenForLaneRelease,
  onQueued,
  retire,
}: LaneWaitOptions): Promise<AdvisoryLockPollOutcome> =>
  await pollAdvisoryLockInLine({
    waitMs,
    now,
    sleep: pause,
    ...(random === undefined ? {} : { random }),
    ...(onQueued === undefined ? {} : { onQueued }),
    captureLineFailure: captureLaneLineFailure,
    line: {
      ...caseLawMaintenanceLaneLine(connection, retire),
      ...(listen === null ? {} : { listen }),
    },
  });

/** The record of a line failure the caller never sees. */
const captureLaneLineFailure = async (error: unknown) => {
  const { captureError } = await import("@/api/lib/analytics/capture");
  const { handlerErrorContext } =
    await import("@/api/lib/observability/exception-context");
  captureError(
    error,
    handlerErrorContext("case_law.maintenance_lane.line_failed", {
      feature: "case_law.maintenance_lane",
    }),
  );
};

// Read lazily, not at import: the env and root modules connect on load, and a
// test that only exercises the session logic must import this module without
// an environment.
const openLaneConnection = async (): Promise<MaintenanceLaneSql> => {
  const { envBase } = await import("@/api/env-base");
  const { openMaintenanceSql } =
    await import("@/api/db/long-running-connection");
  return await openMaintenanceSql(envBase.DATABASE_URL);
};

/** Optional bounded reads; existing session defaults are unchanged. */
type BoundedReadOptions = {
  laneWaitMs: number;
  signal?: AbortSignal;
  statementTimeoutMs: number;
  transactionTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  lockTimeoutMs: number;
};

/**
 * One snapshot for all reads of a transaction. The level is set as the
 * transaction opens: the schema lane's own query comes next, and Postgres
 * refuses to change the level after any query.
 */
type SnapshotIsolation = "repeatable read";

type Pool = Pick<typeof rootDatabase, "transaction">;

/**
 * `never` for a pool whose `transaction` takes the work alone, or nothing: it is
 * assignable to a `Pool`, and would drop the isolation level without a word.
 */
type TakesConfig<TPool extends Pool> =
  Parameters<TPool["transaction"]> extends [unknown?] ? never : TPool;

const poolAtIsolation = <TPool extends Pool>(
  database: TPool & TakesConfig<TPool>,
  isolationLevel: SnapshotIsolation | undefined,
): Pick<CaseLawRootHandle, "transaction"> =>
  isolationLevel === undefined
    ? database
    : {
        transaction: async (work) =>
          await database.transaction(work, { isolationLevel }),
      };

/** Guard setup precedes schema admission, so every held transaction is bounded. */
const readGuardedPool = (
  database: Pick<CaseLawRootHandle, "transaction">,
  options: BoundedReadOptions,
): Pick<CaseLawRootHandle, "transaction"> => ({
  transaction: async (work) => {
    const [{ setSharedReadTransactionGuards }, { withAggregateTransaction }] =
      await Promise.all([
        import("@/api/db/shared-pool-timeouts"),
        import("@/api/lib/db/aggregate-lock"),
      ]);
    return await withAggregateTransaction(database, async (tx) => {
      await setSharedReadTransactionGuards(tx, options);
      return await work(tx);
    });
  },
});

type CaseLawSchemaLaneHandleOptions = {
  signal?: AbortSignal;
  laneWaitMs?: number;
  /** Test seam: how a refused try waits before the next. */
  sleep?: (ms: number) => Promise<void>;
  boundedRead?: BoundedReadOptions;
  isolationLevel?: SnapshotIsolation;
};

/**
 * The root handle with every transaction under the shared corpus schema
 * lane. `execute` outside a transaction runs inside one, so there is no path
 * around the lane.
 */
export const caseLawRootHandleUnderCorpusSchemaLane = (
  rootDb: typeof rootDatabase,
  options: CaseLawSchemaLaneHandleOptions = {},
): CaseLawRootHandle => {
  const pool = poolAtIsolation(rootDb, options.isolationLevel);
  const transaction = async <T>(
    fn: (tx: Transaction) => Promise<T>,
  ): Promise<T> =>
    await runUnderCorpusSchemaLane({
      database:
        options.boundedRead === undefined
          ? pool
          : readGuardedPool(pool, options.boundedRead),
      work: fn,
      ...options,
    });
  return {
    transaction,
    execute: async <TRow extends Record<string, unknown>>(
      query: SQLWrapper | string,
    ) =>
      await transaction(async (tx) => await tx.execute<TRow>(query, "objects")),
  };
};

type PlainLoginCheck = (
  rootDb: typeof rootDatabase,
  check: typeof checkDatabaseLogin,
) => Promise<void>;

const loadWriteHandles = async (
  boundedRead?: BoundedReadOptions,
  isolationLevel?: SnapshotIsolation,
  checkPlainLogin?: PlainLoginCheck,
): Promise<CaseLawWriteHandles> => {
  const { rlsDb, rootDb } = await import("@/api/db/root");
  const { assertDatabaseLoginPosture } =
    await import("@/api/lib/db/assert-database-login-posture");
  if (boundedRead === undefined) {
    if (checkPlainLogin === undefined) {
      await assertDatabaseLoginPosture(rootDb);
    } else {
      await checkPlainLogin(rootDb, assertDatabaseLoginPosture);
    }
  } else {
    await assertDatabaseLoginPosture(
      caseLawRootHandleUnderCorpusSchemaLane(rootDb, {
        ...boundedRead,
        boundedRead,
      }),
    );
  }
  const { createIngestionDb } = await import("@/api/db/scoped");
  if (boundedRead !== undefined) {
    const { markRlsDatabase } = await import("@/api/db/scoped");
    return {
      rootDb: caseLawRootHandleUnderCorpusSchemaLane(rootDb, {
        ...boundedRead,
        boundedRead,
        ...(isolationLevel === undefined ? {} : { isolationLevel }),
      }),
      ingestionDb: createIngestionDb(
        markRlsDatabase(
          readGuardedPool(poolAtIsolation(rlsDb, isolationLevel), boundedRead),
        ),
        boundedRead,
      ),
    };
  }
  if (isolationLevel !== undefined) {
    const { markRlsDatabase } = await import("@/api/db/scoped");
    return {
      rootDb: caseLawRootHandleUnderCorpusSchemaLane(rootDb, {
        isolationLevel,
      }),
      ingestionDb: createIngestionDb(
        markRlsDatabase(poolAtIsolation(rlsDb, isolationLevel)),
      ),
    };
  }
  return {
    rootDb: caseLawRootHandleUnderCorpusSchemaLane(rootDb),
    ingestionDb: createIngestionDb(rlsDb),
  };
};

type SessionEndingOutcome = Result<void, { readonly error: Error }>;

type SessionEnding =
  | { status: "ending"; waiters: ((outcome: SessionEndingOutcome) => void)[] }
  | { status: "ended"; outcome: SessionEndingOutcome };

/** Where a hold's session stands. Only "retired" carries its one ending. */
type LaneSessionState =
  | { status: "waiting" }
  | { status: "held" }
  | { status: "retired"; ending: SessionEnding };

const unwrapEndingOutcome = async (
  outcome: SessionEndingOutcome,
): Promise<void> => {
  if (outcome.isErr()) {
    await Promise.reject(outcome.error.error);
  }
};

/**
 * The one owner of a hold's lock session. The line retires a session that
 * could not join or leave it, and the hold retires one it no longer needs;
 * both come here, so the session is ended once and both see that ending.
 */
const ownLaneSession = (session: MaintenanceLaneSql) => {
  let state: LaneSessionState = { status: "waiting" };
  // Statements only: nothing handed this can end the session itself.
  const statements: CaseLawMaintenanceLaneSession = session;
  return {
    session: statements,
    status: () => state.status,
    hold: () => {
      if (state.status !== "waiting") {
        panic(
          `A ${state.status} maintenance lane session cannot take the lane`,
        );
      }
      state = { status: "held" };
    },
    retire: async () => {
      if (state.status !== "retired") {
        const waiters: ((outcome: SessionEndingOutcome) => void)[] = [];
        state = { status: "retired", ending: { status: "ending", waiters } };
        const result = await Result.tryPromise(async () => await session.end());
        const outcome: SessionEndingOutcome = result.isOk()
          ? Result.ok(undefined)
          : Result.err({
              error:
                result.error.cause instanceof Error
                  ? result.error.cause
                  : result.error,
            });
        state = { status: "retired", ending: { status: "ended", outcome } };
        for (const wake of waiters) {
          wake(outcome);
        }
        await unwrapEndingOutcome(outcome);
        return;
      }
      if (state.ending.status === "ended") {
        await unwrapEndingOutcome(state.ending.outcome);
        return;
      }
      const { waiters } = state.ending;
      const outcome = await new Promise<SessionEndingOutcome>((resolve) => {
        waiters.push(resolve);
      });
      await unwrapEndingOutcome(outcome);
    },
  };
};

type LaneSessionOwner = ReturnType<typeof ownLaneSession>;

/** A whole run's lane: held for the run, or refused once its wait ran out. */
type MaintenanceLaneHoldOutcome =
  | { status: "held"; hold: MaintenanceLaneHold }
  | { status: "busy"; holder: LaneHolderReading };

type HoldLaneWithinOptions = HoldLaneOptions & {
  /** Counted from the first try; null waits as long as it takes, idle. */
  laneWaitMs: number | null;
};

/**
 * Take the lane on a dedicated connection and hold it until released or the
 * process ends. The lock half of `enterCaseLawMaintenanceLane`, separate so
 * its session semantics can be exercised without a database.
 */
export const holdCaseLawMaintenanceLaneWithin = async ({
  laneWaitMs,
  sql: providedSql,
  openConnection = openLaneConnection,
  now = () => Temporal.Now.instant().epochMilliseconds,
  signal,
  sleep: pause = async (milliseconds) => {
    await sleep(milliseconds, undefined, { signal });
  },
  random,
  listen,
}: HoldLaneWithinOptions): Promise<MaintenanceLaneHoldOutcome> => {
  signal?.throwIfAborted();
  const { logger } = await import("@/api/lib/observability/logger");
  const startedAt = now();
  let queue: LaneQueue = { status: "not-queued" };
  // One warning while still waiting, so an operator watching the log learns
  // the pass is queued behind another, and which, rather than hung.
  const warnTimer = setTimeout(() => {
    logger.warn("case_law.maintenance_lane.waiting", {
      "maintenanceLane.waitMs": now() - startedAt,
      ...(queue.status === "queued" ? holderAttributes(queue.behind) : {}),
    });
  }, MAINTENANCE_LANE_WAIT_LOG_MS);
  let owner: LaneSessionOwner | undefined;
  try {
    owner = ownLaneSession(providedSql ?? (await openConnection()));
    const { session: waiting, retire: retireWaiting } = owner;
    const waited = await waitForMaintenanceLane({
      connection: waiting,
      waitMs: laneWaitMs,
      now,
      sleep: pause,
      random,
      listen,
      onQueued: async () => {
        queue = { status: "queued", behind: await readLaneHolder(waiting) };
      },
      retire: retireWaiting,
    });
    if (waited.status === "timed-out") {
      return { status: "busy", holder: await readLaneHolder(waiting) };
    }
    // Stopped while the lane was granted: the session ends, and it with it.
    signal?.throwIfAborted();
    owner.hold();
  } finally {
    clearTimeout(warnTimer);
    if (owner !== undefined && owner.status() !== "held") {
      await owner.retire();
    }
  }
  const { session, retire } = owner;
  const waitedMs = now() - startedAt;
  if (waitedMs >= MAINTENANCE_LANE_WAIT_LOG_MS) {
    logger.info("case_law.maintenance_lane.acquired", {
      "maintenanceLane.waitMs": waitedMs,
    });
  }
  return {
    status: "held",
    hold: {
      waitedMs,
      release: async () => {
        try {
          await releaseMaintenanceLock(session);
        } finally {
          await retire();
        }
      },
    },
  };
};

/** {@link holdCaseLawMaintenanceLaneWithin} for a script that waits without a budget. */
export const holdCaseLawMaintenanceLane = async (
  options: HoldLaneOptions = {},
): Promise<MaintenanceLaneHold> => {
  const outcome = await holdCaseLawMaintenanceLaneWithin({
    ...options,
    laneWaitMs: null,
  });
  return outcome.status === "held"
    ? outcome.hold
    : panic("A lane wait without a budget cannot run out");
};

const releaseMaintenanceLock = async (
  session: CaseLawMaintenanceLaneSession,
) => {
  if (!(await releaseCaseLawMaintenanceLane(session))) {
    panic("Maintenance lane was not held by this session at release");
  }
};

type MaintenanceCleanupOptions = {
  timeoutMs: number;
  queryTimeoutMs: number;
};

/** Recovery outlives a cancelled job and retries schema admission on fresh sessions. */
export const createCaseLawMaintenanceCleanupHandles = async ({
  timeoutMs,
  queryTimeoutMs,
}: MaintenanceCleanupOptions): Promise<CaseLawScriptHandles> => {
  const [
    { withLongRunningConnection },
    { createIngestionDb, markRlsDatabase },
  ] = await Promise.all([
    import("@/api/db/long-running-connection"),
    import("@/api/db/scoped"),
  ]);
  const transaction: CaseLawRootHandle["transaction"] = async (work) => {
    const signal = AbortSignal.timeout(timeoutMs);
    return await withLongRunningConnection(
      { statementTimeout: queryTimeoutMs, lockTimeout: queryTimeoutMs, signal },
      async ({ db }) =>
        await runUnderCorpusSchemaLane({
          database: db,
          laneWaitMs: timeoutMs,
          sleep: async (milliseconds) =>
            await sleep(milliseconds, undefined, { signal }),
          work: async (tx) => {
            signal.throwIfAborted();
            return await work(tx);
          },
        }),
    );
  };
  return {
    rootDb: {
      transaction,
      execute: async <TRow extends Record<string, unknown>>(
        query: SQLWrapper | string,
      ) =>
        await transaction(
          async (tx) => await tx.execute<TRow>(query, "objects"),
        ),
    },
    ingestionDb: createIngestionDb(markRlsDatabase({ transaction }), {
      laneWaitMs: timeoutMs,
    }),
  };
};

/** Who holds the lane, read from the catalog: enough to find that pass. */
type MaintenanceLaneHolder = {
  pid: number;
  applicationName: string | null;
  backendStart: string | null;
  clientAddr: string | null;
};

/** The catalog could not be read, so nobody knows whether the lane is held. */
export const LANE_HOLDER_UNKNOWN = "unknown";

/** The holder; null when nobody held the lane any more as it was read. */
export type LaneHolderReading =
  MaintenanceLaneHolder | typeof LANE_HOLDER_UNKNOWN | null;

/**
 * A scoped pass ran its work, found the lane held, or held it past its work
 * budget: the work was cancelled at the deadline and its session ended, so
 * nothing it left half done is committed or reused.
 */
export type MaintenanceLaneOutcome<T> =
  | { status: "ran"; value: T }
  | { status: "busy"; holder: LaneHolderReading }
  | { status: "overran"; workTimeoutMs: number };

/**
 * Ends an operator pass whose work outlived its budget. The work was
 * cancelled and its session ended, so a rerun starts from committed state.
 */
export const failOverranMaintenancePass = ({
  workTimeoutMs,
}: Extract<MaintenanceLaneOutcome<unknown>, { status: "overran" }>): never =>
  panic(
    `Case-law maintenance work outlived its ${String(workTimeoutMs)} ms budget and was cancelled; nothing it left open was committed, so rerun the pass`,
  );

/**
 * What a failed lane entry means. Overran when the work deadline fired and
 * the caller did not stop it, unless the entry failed because the session's
 * backend did not release: that cleanup failure is raised, never folded
 * into overran. Anything else reaches the caller unchanged.
 */
export const laneEntryFailure = ({
  error,
  workTimeoutMs,
  deadlineFired,
  callerAborted,
  releaseFailure,
}: {
  error: Error;
  workTimeoutMs: number | null;
  deadlineFired: boolean;
  callerAborted: boolean;
  releaseFailure: Error | undefined;
}):
  | { status: "overran"; workTimeoutMs: number }
  | { status: "failed"; error: Error } =>
  workTimeoutMs !== null &&
  deadlineFired &&
  !callerAborted &&
  error !== releaseFailure
    ? { status: "overran", workTimeoutMs }
    : { status: "failed", error };

type ScopedMaintenanceLaneBudget<T> = {
  /** Cancels the lane wait and the work alike. */
  signal: AbortSignal;
  /** Per statement once the lane is held; never the lane wait itself. */
  statementTimeout: number;
  lockTimeout: number;
  work: (handles: CaseLawScriptHandles, signal: AbortSignal) => Promise<T>;
};

/**
 * An operator pass. It waits for the lane in line, idle between tries, so a
 * periodic tick or a returning batch loop cannot slip in ahead, and refuses
 * once `laneWaitMs` has passed, so a write never waits for hours behind a
 * long pass.
 */
type BoundedMaintenanceLaneOptions<T> = ScopedMaintenanceLaneBudget<T> & {
  mode: "bounded";
  /** How long the pass waits for the lane, counted from its first try. */
  laneWaitMs: number;
  /** How long the work may hold the lane once granted; aborts it after. */
  workTimeoutMs: number;
};

/**
 * A scheduled tick. It tries the lane once and skips a held lane, since the
 * next tick catches up; its try is refused while anyone is in line, so it
 * never takes the lane ahead of an operator pass waiting for it.
 */
type PeriodicMaintenanceLaneOptions<T> = ScopedMaintenanceLaneBudget<T> & {
  mode: "periodic";
};

type ScopedMaintenanceLaneOptions<T> =
  BoundedMaintenanceLaneOptions<T> | PeriodicMaintenanceLaneOptions<T>;

const LANE_KEY = [
  CASE_LAW_MAINTENANCE_LANE.domain,
  CASE_LAW_MAINTENANCE_LANE.lane,
] as const;

// The `(int, int)` advisory form stores its halves in classid and objid, with
// objsubid 2. Catalog reads only; the activity columns of another role's
// session read as null without pg_read_all_stats.
const LANE_HOLDER_QUERY = `SELECT l.pid,
       a.application_name,
       a.backend_start::text AS backend_start,
       pg_catalog.host(a.client_addr) AS client_addr
  FROM pg_catalog.pg_locks l
  LEFT JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
 WHERE l.locktype = 'advisory'
   AND l.granted
   AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
   AND l.classid = pg_catalog.hashtext($1)::oid
   AND l.objid = pg_catalog.hashtext($2)::oid
   AND l.objsubid = 2
 LIMIT 1`;

const LANE_HOLDER_ROW = v.object({
  pid: v.number(),
  application_name: v.nullable(v.string()),
  backend_start: v.nullable(v.string()),
  client_addr: v.nullable(v.string()),
});

/** Whether this pass had to queue, and behind whom when it did. */
type LaneQueue =
  { status: "not-queued" } | { status: "queued"; behind: LaneHolderReading };

/** A reserved session: one that cannot leave the line is closed, never released. */
type LaneConnection = Pick<ReservedSQL, "unsafe" | "close" | "release">;

const retireLaneConnection = (connection: LaneConnection) => async () => {
  await terminateReserved(connection);
};

/**
 * Who holds the lane, for a message only: a read that fails is logged and
 * never ends the wait or the refusal it was made for.
 */
const readLaneHolder = async (
  connection: CaseLawMaintenanceLaneSession,
): Promise<LaneHolderReading> => {
  const read = await Result.tryPromise({
    try: async () =>
      v.parse(
        v.array(LANE_HOLDER_ROW),
        await connection.unsafe(LANE_HOLDER_QUERY, [...LANE_KEY]),
      ),
    catch: (cause) => cause,
  });
  if (Result.isError(read)) {
    const { logger } = await import("@/api/lib/observability/logger");
    const { errorFingerprint } = await import("@/api/lib/errors/utils");
    logger.warn(
      "case_law.maintenance_lane.holder_unread",
      errorFingerprint(read.error),
    );
    return LANE_HOLDER_UNKNOWN;
  }
  const row = read.value.at(0);
  return row === undefined
    ? null
    : {
        pid: row.pid,
        applicationName:
          row.application_name === "" ? null : row.application_name,
        backendStart: row.backend_start,
        clientAddr: row.client_addr,
      };
};

/** One phrase naming the holder, for a refusal an operator reads. */
export const describeMaintenanceLaneHolder = (
  holder: LaneHolderReading,
): string => {
  if (holder === null) {
    return "a session that has since released it";
  }
  if (holder === LANE_HOLDER_UNKNOWN) {
    return "a session that could not be read";
  }
  const application =
    holder.applicationName === null ? "" : ` (${holder.applicationName})`;
  const started =
    holder.backendStart === null ? "" : `, connected ${holder.backendStart}`;
  const client = holder.clientAddr === null ? "" : ` from ${holder.clientAddr}`;
  return `pid ${holder.pid}${application}${started}${client}`;
};

const holderAttributes = (holder: LaneHolderReading) => {
  if (holder === null) {
    return { "maintenanceLane.holderPid": null };
  }
  if (holder === LANE_HOLDER_UNKNOWN) {
    return { "maintenanceLane.holder": holder };
  }
  return {
    "maintenanceLane.holderPid": holder.pid,
    "maintenanceLane.holderApplication": holder.applicationName,
    "maintenanceLane.holderBackendStart": holder.backendStart,
    "maintenanceLane.holderClientAddr": holder.clientAddr,
  };
};

type LaneAcquisition =
  { status: "held" } | { status: "busy"; holder: LaneHolderReading };

type WaitForLaneOptions = {
  connection: LaneConnection;
  laneWaitMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

/** Waits in line until granted or the budget, counted from the first try, runs out. */
const waitForLane = async ({
  connection,
  laneWaitMs,
  now,
  sleep: pause,
}: WaitForLaneOptions): Promise<LaneAcquisition> => {
  const startedAt = now();
  const { logger } = await import("@/api/lib/observability/logger");
  let queuedBehind: LaneHolderReading = null;
  // One warning while still waiting, naming the pass this one waits behind.
  const warnTimer = setTimeout(() => {
    logger.warn("case_law.maintenance_lane.waiting", {
      "maintenanceLane.waitMs": now() - startedAt,
      ...holderAttributes(queuedBehind),
    });
  }, MAINTENANCE_LANE_WAIT_LOG_MS);
  let waited: AdvisoryLockPollOutcome;
  try {
    waited = await waitForMaintenanceLane({
      connection,
      waitMs: laneWaitMs,
      now,
      sleep: pause,
      onQueued: async () => {
        queuedBehind = await readLaneHolder(connection);
      },
      retire: retireLaneConnection(connection),
    });
  } finally {
    clearTimeout(warnTimer);
  }
  if (waited.status === "timed-out") {
    return { status: "busy", holder: await readLaneHolder(connection) };
  }
  if (waited.waitedMs >= MAINTENANCE_LANE_WAIT_LOG_MS) {
    logger.info("case_law.maintenance_lane.acquired", {
      "maintenanceLane.waitMs": waited.waitedMs,
    });
  }
  return { status: "held" };
};

type AcquireScopedLaneOptions = {
  connection: LaneConnection;
  mode: ScopedMaintenanceLaneOptions<unknown>["mode"];
  laneWaitMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

/** The wait budget counts from the first try, never connection admission. */
const acquireScopedLane = async ({
  connection,
  mode,
  laneWaitMs,
  now,
  sleep: pause,
}: AcquireScopedLaneOptions): Promise<LaneAcquisition> => {
  switch (mode) {
    case "periodic": {
      if (
        await caseLawMaintenanceLaneLine(
          connection,
          retireLaneConnection(connection),
        ).tryBehindLine()
      ) {
        return { status: "held" };
      }
      const holder = await readLaneHolder(connection);
      const { logger } = await import("@/api/lib/observability/logger");
      logger.info("case_law.maintenance_lane.skipped", {
        "maintenanceLane.outcome": "skipped: lane busy",
        ...holderAttributes(holder),
      });
      return { status: "busy", holder };
    }
    case "bounded":
      return await waitForLane({ connection, laneWaitMs, now, sleep: pause });
    default:
      mode satisfies never;
      return panic(`Unhandled maintenance lane mode: ${String(mode)}`);
  }
};

type ScopedLaneBudgets = {
  laneWaitMs: number;
  /** Null: the caller's signal alone bounds the work. */
  workTimeoutMs: number | null;
};

const scopedLaneBudgets = (
  options: ScopedMaintenanceLaneOptions<unknown>,
): ScopedLaneBudgets => {
  switch (options.mode) {
    case "bounded":
      return {
        laneWaitMs: positiveDedicatedTimeoutMilliseconds(
          options.laneWaitMs,
          "laneWaitMs",
        ),
        workTimeoutMs: positiveDedicatedTimeoutMilliseconds(
          options.workTimeoutMs,
          "workTimeoutMs",
        ),
      };
    case "periodic":
      return { laneWaitMs: 0, workTimeoutMs: null };
    default:
      options satisfies never;
      return panic("Unhandled maintenance lane mode");
  }
};

type MaintenanceSessionOptions = {
  db: Pick<CaseLawRootHandle, "transaction">;
  lockTimeout: number;
  signal: AbortSignal;
  /** Told of every failed transaction, even one its caller recovers from. */
  onTransactionFailure?: () => void;
};

type MaintenanceSessionHandles = CaseLawScriptHandles & {
  /** Refuses further transactions, then waits for the queued ones. */
  settle: () => Promise<void>;
};

/** Keep schema admission and role changes serialized on the reserved backend. */
export const createMaintenanceSessionHandles = async ({
  db,
  lockTimeout,
  signal,
  onTransactionFailure,
}: MaintenanceSessionOptions): Promise<MaintenanceSessionHandles> => {
  const { createIngestionDb, markRlsDatabase } =
    await import("@/api/db/scoped");
  // Indicators and role-scoped pipeline work cannot overlap transactions
  // on the one session that owns the maintenance lock.
  let finished = false;
  let pending = Promise.resolve();
  const queuedTransaction: CaseLawRootHandle["transaction"] = async (fn) => {
    if (finished) {
      return panic("Maintenance lane entry already finished");
    }
    const current = pending.then(async () => await db.transaction(fn));
    pending = Result.tryPromise(async () => await current).then((outcome) => {
      if (outcome.isErr()) {
        onTransactionFailure?.();
      }
      return undefined;
    });
    return await current;
  };
  const queuedDatabase = { transaction: queuedTransaction };
  const transaction: CaseLawRootHandle["transaction"] = async (fn) => {
    signal.throwIfAborted();
    // The caller's lock budget bounds the lane wait too: a zero budget
    // would refuse even an uncontended grant once the try took any time.
    return await runUnderCorpusSchemaLane({
      database: queuedDatabase,
      laneWaitMs: lockTimeout,
      signal,
      work: async (tx) => {
        signal.throwIfAborted();
        const result = await fn(tx);
        signal.throwIfAborted();
        return result;
      },
    });
  };
  const rootDb: CaseLawRootHandle = {
    transaction,
    execute: async <TRow extends Record<string, unknown>>(
      query: SQLWrapper | string,
    ) =>
      await transaction(async (tx) => await tx.execute<TRow>(query, "objects")),
  };
  const scoped = createIngestionDb(markRlsDatabase(queuedDatabase), {
    laneWaitMs: lockTimeout,
    signal,
  });
  const ingestionDb: CaseLawIngestionHandle = async (fn) =>
    await scoped(async (tx) => {
      signal.throwIfAborted();
      const result = await fn(tx);
      signal.throwIfAborted();
      return result;
    });
  return {
    rootDb,
    ingestionDb,
    settle: async () => {
      finished = true;
      await pending;
    },
  };
};

/**
 * A repeated pass keeps its reserved backend but yields the lock between
 * units. Each unit's first try is behind the line, so the pass takes the lane
 * again only when nobody is waiting for it.
 */
export const acquireMaintenanceBatchLane = async ({
  connection,
  laneWaitMs,
  now,
  sleep: pause,
}: Omit<AcquireScopedLaneOptions, "mode">) => {
  const acquisition = await acquireScopedLane({
    connection,
    mode: "bounded",
    laneWaitMs: positiveDedicatedTimeoutMilliseconds(laneWaitMs, "laneWaitMs"),
    now,
    sleep: pause,
  });
  if (acquisition.status === "busy") {
    return null;
  }
  return async () => await releaseMaintenanceLock(connection);
};

type SessionOptions = Pick<
  ScopedMaintenanceLaneBudget<unknown>,
  "signal" | "statementTimeout" | "lockTimeout"
>;
type EntryOptions<T> = Pick<
  BoundedMaintenanceLaneOptions<T>,
  "laneWaitMs" | "workTimeoutMs" | "work"
> & {
  signal?: AbortSignal;
};

const laneClock = () => Temporal.Now.instant().epochMilliseconds;

/** Reserve lazily so read-only and stopped runs need no writer slot. */
export const openMaintenanceLaneSession = async ({
  signal,
  statementTimeout,
  lockTimeout,
  clock = laneClock,
}: SessionOptions & { clock?: () => number }) => {
  const { createLongRunningSession } =
    await import("@/api/db/long-running-connection");
  const session = createLongRunningSession({ statementTimeout, lockTimeout });
  return {
    close: session.close,
    enter: async <T>({ signal: entrySignal, ...entry }: EntryOptions<T>) => {
      const timings = { sessionOpenMs: 0, laneMs: 0 };
      const outcome = await runScopedMaintenanceLane(
        {
          ...entry,
          mode: "bounded",
          statementTimeout,
          lockTimeout,
          signal: entrySignal ? AbortSignal.any([signal, entrySignal]) : signal,
        },
        { session, clock, timings },
      );
      return { ...outcome, ...timings };
    },
  };
};

type ReusableLane = {
  session: ReturnType<typeof createLongRunningSession>;
  clock: () => number;
  timings: { sessionOpenMs: number; laneMs: number };
};

/** Cancellable jobs own their lock and scoped work on the same reserved session. */
const runScopedMaintenanceLane = async <T>(
  options: ScopedMaintenanceLaneOptions<T>,
  reuse?: ReusableLane,
): Promise<MaintenanceLaneOutcome<T>> => {
  const { signal: callerSignal, statementTimeout, lockTimeout, work } = options;
  callerSignal.throwIfAborted();
  const { laneWaitMs, workTimeoutMs } = scopedLaneBudgets(options);
  const now = reuse?.clock ?? laneClock;
  // The work budget starts at the grant, so a long wait never shortens the
  // work and a quick grant never lengthens it.
  const workDeadline = new AbortController();
  const signal = AbortSignal.any([callerSignal, workDeadline.signal]);
  const connections = await import("@/api/db/long-running-connection");
  const session =
    reuse?.session ??
    connections.createLongRunningSession({ statementTimeout, lockTimeout });
  const opening = now();
  const entry = session.run(
    signal,
    async (
      { db, connection },
      { state, retire },
    ): Promise<MaintenanceLaneOutcome<T>> => {
      const waiting = now();
      if (reuse && state === "fresh") {
        reuse.timings.sessionOpenMs = Math.max(0, waiting - opening);
      }
      const acquisition = await acquireScopedLane({
        connection,
        mode: options.mode,
        laneWaitMs,
        now,
        sleep: async (milliseconds) => {
          await sleep(milliseconds, undefined, { signal });
        },
      });
      if (reuse) {
        reuse.timings.laneMs = Math.max(0, now() - waiting);
      }
      if (acquisition.status === "busy") {
        retire();
        return acquisition;
      }
      const workTimer =
        workTimeoutMs === null
          ? undefined
          : setTimeout(() => {
              workDeadline.abort(
                new DOMException(
                  "Maintenance lane work outlived its budget",
                  "TimeoutError",
                ),
              );
            }, workTimeoutMs);
      try {
        const { settle, ...handles } = await createMaintenanceSessionHandles({
          db,
          lockTimeout,
          signal,
          // A caller can translate a cancelled transaction into a retry
          // result. Never return that backend to the next entry.
          onTransactionFailure: retire,
        });
        let value: T;
        try {
          value = await work(handles, signal);
        } finally {
          await settle();
        }
        // Released here rather than by the session's reset or close, so the
        // release is announced and a waiter in line takes the lane at once.
        await releaseMaintenanceLock(connection);
        return { status: "ran", value };
      } finally {
        clearTimeout(workTimer);
      }
    },
    reuse ? "reusable" : "single",
  );
  const ran = await Result.tryPromise({
    try: async () => await entry,
    // Any other failure reaches the caller unchanged.
    catch: (cause) =>
      cause instanceof Error
        ? cause
        : new Error("Maintenance lane entry failed", { cause }),
  });
  if (ran.isOk()) {
    return ran.value;
  }
  // The deadline only starts at the grant. However the entry then ended (the
  // work's cancelled statement, its settle, or the session's own check), the
  // session discarded its backend, which dropped the lane and every
  // transaction the work left open; a discard that failed is raised instead.
  const failure = laneEntryFailure({
    error: ran.error,
    workTimeoutMs,
    deadlineFired: workDeadline.signal.aborted,
    callerAborted: callerSignal.aborted,
    releaseFailure: session.releaseFailure(),
  });
  return failure.status === "overran"
    ? failure
    : await Promise.reject(failure.error);
};

type MaintenanceLaneSessionOptions = {
  hold: () => Promise<MaintenanceLaneHold>;
  loadHandles: () => Promise<CaseLawWriteHandles>;
};

/** Ownership transfers to the caller only after initialization succeeds. */
export const createMaintenanceLaneSession = async ({
  hold,
  loadHandles,
}: MaintenanceLaneSessionOptions): Promise<MaintenanceLaneSession> => {
  const held = await hold();
  let ownership: "initializing" | "transferred" = "initializing";
  try {
    const handles = await loadHandles();
    ownership = "transferred";
    return { ...handles, ...held };
  } finally {
    if (ownership === "initializing") {
      await held.release();
    }
  }
};

/**
 * A whole run that must not wait for hours: it holds the lane like a script
 * without options, on the same handles, but gives up once its wait ran out.
 * Its work has no budget, so nothing cuts it off half done.
 */
type WholeRunMaintenanceLaneOptions = {
  mode: "whole-run";
  /** How long the run waits for the lane, counted from its first try. */
  laneWaitMs: number;
};

/**
 * A whole run that waits as long as it takes, and that a stop signal it has
 * caught still ends: it waits like a script without options, until `signal`.
 */
type StoppableMaintenanceLaneOptions = {
  mode: "until-stopped";
  signal: AbortSignal;
};

type WholeRunMaintenanceLaneOutcome =
  | { status: "held"; session: MaintenanceLaneSession }
  | { status: "busy"; holder: LaneHolderReading };

const enterForWholeRun = async ({
  laneWaitMs,
}: WholeRunMaintenanceLaneOptions): Promise<WholeRunMaintenanceLaneOutcome> => {
  const taken = await holdCaseLawMaintenanceLaneWithin({
    laneWaitMs: positiveDedicatedTimeoutMilliseconds(laneWaitMs, "laneWaitMs"),
  });
  return taken.status === "busy"
    ? taken
    : {
        status: "held",
        session: await createMaintenanceLaneSession({
          hold: async () => await Promise.resolve(taken.hold),
          loadHandles: loadWriteHandles,
        }),
      };
};

/**
 * Operator calls wait for the lane, a whole run with a wait of its own for no
 * longer than that. A bounded operator pass waits in line
 * within its budget, trying without blocking; a periodic tick tries once and
 * skips. Both close their session on return.
 */
export function enterCaseLawMaintenanceLane(
  options?: StoppableMaintenanceLaneOptions,
): Promise<MaintenanceLaneSession>;
export function enterCaseLawMaintenanceLane(
  options: WholeRunMaintenanceLaneOptions,
): Promise<WholeRunMaintenanceLaneOutcome>;
export function enterCaseLawMaintenanceLane<T>(
  options: BoundedMaintenanceLaneOptions<T> | PeriodicMaintenanceLaneOptions<T>,
): Promise<MaintenanceLaneOutcome<T>>;
export async function enterCaseLawMaintenanceLane<T>(
  options?:
    | StoppableMaintenanceLaneOptions
    | WholeRunMaintenanceLaneOptions
    | BoundedMaintenanceLaneOptions<T>
    | PeriodicMaintenanceLaneOptions<T>,
): Promise<
  | MaintenanceLaneSession
  | WholeRunMaintenanceLaneOutcome
  | MaintenanceLaneOutcome<T>
> {
  if (options?.mode === "whole-run") {
    return await enterForWholeRun(options);
  }
  if (options !== undefined && options.mode !== "until-stopped") {
    return await runScopedMaintenanceLane(options);
  }
  return await createMaintenanceLaneSession({
    hold: async () =>
      await holdCaseLawMaintenanceLane({ signal: options?.signal }),
    loadHandles: loadWriteHandles,
  });
}

type ReadOnlySessionOptions = {
  /** How the script reads; see `CASE_LAW_READ_KINDS` and `LISTED_SCRIPT_READS`. */
  reads: CaseLawScriptReads;
  /** Handle override for tests. */
  handles?: CaseLawScriptHandles;
  /** Brake override for tests. */
  brake?: CaseLawReadBrake;
  /**
   * Optional bounded admission and server-side per-transaction read budgets.
   * Its statement timeout can only tighten the one of `reads`.
   */
  boundedRead?: BoundedReadOptions;
  /** Makes each transaction one snapshot, for a pass that reads many pages of one state. */
  isolationLevel?: SnapshotIsolation;
  /** Ends a wait for the load verdict; a script that catches a stop passes it. */
  signal?: AbortSignal;
};

type ReadAdmission = {
  brake: CaseLawReadBrake;
  /** Null when the handles set it themselves. */
  statementTimeoutMs: number | null;
};

/** The work under the timeout, or under the connection's own when that is tighter. */
const withinTimeout =
  <T>(fn: (tx: Transaction) => Promise<T>, statementTimeoutMs: number | null) =>
  async (tx: Transaction): Promise<T> => {
    if (statementTimeoutMs === null) {
      return await fn(tx);
    }
    const { withTightenedSharedStatementTimeout } =
      await import("@/api/db/shared-pool-timeouts");
    return await withTightenedSharedStatementTimeout(
      tx,
      statementTimeoutMs,
      async () => await fn(tx),
    );
  };

/**
 * Wrap both handles so every transaction is `READ ONLY`, and opens through the
 * one brake of `admission` when there is one. `execute` outside a transaction
 * runs inside one, so there is no path around either.
 */
export const readOnlyHandles = (
  { rootDb, ingestionDb }: CaseLawScriptHandles,
  admission: ReadAdmission | null = null,
): CaseLawScriptHandles => {
  const readOnlyTransaction = async <T>(
    fn: (tx: Transaction) => Promise<T>,
  ): Promise<T> =>
    await rootDb.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION READ ONLY`);
      return await fn(tx);
    });
  const readOnlyIngestion: CaseLawScriptHandles["ingestionDb"] = async (fn) =>
    await ingestionDb(async (tx) => {
      await tx.execute(sql`SET TRANSACTION READ ONLY`);
      return await fn(tx);
    });
  const transaction = async <T>(
    fn: (tx: Transaction) => Promise<T>,
  ): Promise<T> =>
    admission === null
      ? await readOnlyTransaction(fn)
      : await admission.brake(
          async () =>
            await readOnlyTransaction(
              withinTimeout(fn, admission.statementTimeoutMs),
            ),
        );
  return {
    rootDb: {
      transaction,
      execute: async <TRow extends Record<string, unknown>>(
        query: SQLWrapper | string,
      ) =>
        await transaction(
          async (tx) => await tx.execute<TRow>(query, "objects"),
        ),
    },
    ingestionDb: async (fn) =>
      admission === null
        ? await readOnlyIngestion(fn)
        : await admission.brake(
            async () =>
              await readOnlyIngestion(
                withinTimeout(fn, admission.statementTimeoutMs),
              ),
          ),
  };
};

/**
 * Handles for a read-only pass, without a whole-run maintenance lease.
 * One process, one run: a read the brake refused fails the process as it
 * exits, whatever the script made of it. A process that lives on reads
 * through `withCaseLawReadTurn` instead.
 * Its transactions run one at a time, each once the load verdict admits it.
 * Each transaction holds the shared schema lane. Bounded reads install server
 * guards before admission; laneWaitMs bounds the schema-lane retry budget.
 * Never run an operator plan during a deploy: migrations drain these reads.
 */
export const openCaseLawReadOnlySession = async ({
  reads: scriptReads,
  handles,
  brake,
  boundedRead,
  isolationLevel,
  signal = boundedRead?.signal,
}: ReadOnlySessionOptions): Promise<CaseLawScriptHandles> => {
  const reads = caseLawReadKindOf(scriptReads);
  const kind = CASE_LAW_READ_KINDS[reads];
  if (reads === "self-governed" || kind === null) {
    return readOnlyHandles(
      handles ?? (await loadWriteHandles(boundedRead, isolationLevel)),
    );
  }
  const statementTimeoutMs = Math.min(
    kind.statementTimeoutMs,
    boundedRead?.statementTimeoutMs ?? kind.statementTimeoutMs,
  );
  const opened =
    handles ??
    (await loadWriteHandles(
      boundedRead === undefined
        ? undefined
        : { ...boundedRead, statementTimeoutMs },
      isolationLevel,
    ));
  return readOnlyHandles(opened, {
    // The guards of a bounded read already carry it. They set the limit the
    // script states, so unlike a kind's it is not compared with the one of the
    // connection's role.
    statementTimeoutMs:
      handles === undefined && boundedRead !== undefined
        ? null
        : statementTimeoutMs,
    brake:
      brake ??
      (await openReadBrake({
        reads,
        handles: readOnlyHandles(opened),
        signal,
        // Handed in, they are a test's: its runner is not the run that failed.
        onEnded: handles === undefined ? failRunAtExit : () => undefined,
      })),
  });
};

type ReadBrakeOptions = {
  reads: BrakedReadKind;
  /**
   * The session's own handles, before the brake. The verdict is read through
   * `rootDb`: a login that only reads is no member of the ingestion role, which
   * `ingestionDb` takes in every transaction.
   */
  handles: CaseLawScriptHandles;
  signal: AbortSignal | undefined;
  /** Told once, with the failure every later read of the session gets. */
  onEnded: (refusal: CaseLawReadRefusal) => void;
};

/**
 * The brake of a session on this process's database. Loaded lazily: the env
 * and the verdict reader are read by a session, not by an import.
 */
const openReadBrake = async ({
  reads,
  handles: { rootDb },
  signal,
  onEnded,
}: ReadBrakeOptions): Promise<CaseLawReadBrake> => {
  const [
    { BACKFILL_TABLE_CONTENTION, createDatabaseLoadVerdictReader },
    { loadGateHealthConfig },
    { readBrakeSignalSource, unmeteredEbsSignalReader },
    { logger },
    { createIngestionDb, markRlsDatabase },
  ] = await Promise.all([
    import("@/api/db/backfill-runtime"),
    import("@/api/env-online-index"),
    import("@/api/lib/case-law/read-brake-signals"),
    import("@/api/lib/observability/logger"),
    import("@/api/db/scoped"),
  ]);
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const config = loadGateHealthConfig();
  const verdictDb = createIngestionDb(
    markRlsDatabase({ transaction: rootDb.transaction }),
    { ingestionRole: "if-member" },
  );
  const source = await readBrakeSignalSource(verdictDb);
  if (source.type === "local") {
    // Nothing holds or paces it; the one-at-a-time rule stands, so a script
    // that breaks it fails here too.
    return createCaseLawReadBrake({
      reads,
      config: { ...config, minSleepMs: 0, maxSleepMs: 0 },
      clock,
      readVerdict: async () =>
        await Promise.resolve({ kind: "normal", signals: [] }),
      sleep: async () => await Promise.resolve(),
      onHold: () => undefined,
      onEnded,
    });
  }
  return createCaseLawReadBrake({
    reads,
    config,
    clock,
    readVerdict: createDatabaseLoadVerdictReader({
      db: { transaction: async (work) => await verdictDb(work) },
      tableName: "case_law_decisions",
      tableContention: BACKFILL_TABLE_CONTENTION.SHARED_READ,
      whenDenied: "throw",
      config,
      clock,
      warn: logger.warn,
      ...(source.type === "unmetered"
        ? { readEbsSignal: unmeteredEbsSignalReader({ clock, config }) }
        : {}),
    }),
    sleep: async (milliseconds) =>
      await sleep(milliseconds, undefined, { signal }),
    onHold: (hold) => {
      logger.info("case_law.read_brake.held", hold);
    },
    onEnded,
  });
};

const READ_TURN_LOGIN_TTL_MS = 10 * 60 * 1000;
const readTurnNow = () => performance.now();

// Only read turns share checks. Eviction just repeats the check.
const readTurnLogins = new WeakMap<
  typeof rootDatabase,
  { now: () => number; checks: TtlFlightCache<undefined> }
>();

const readTurnLoginCheck =
  ({ signal, now = readTurnNow }: ReadTurnOptions): PlainLoginCheck =>
  async (rootDb, check) => {
    const { envBase } = await import("@/api/env-base");
    const login = envBase.DATABASE_RUNTIME_LOGIN;
    let pool = readTurnLogins.get(rootDb);
    if (pool?.now !== now) {
      pool = {
        now,
        checks: createTtlFlightCache<undefined>({
          ttlMs: READ_TURN_LOGIN_TTL_MS,
          maxEntries: Number.POSITIVE_INFINITY,
          now,
        }),
      };
      readTurnLogins.set(rootDb, pool);
    }
    signal?.throwIfAborted();
    await pool.checks.read(JSON.stringify([login]), async () => {
      await check(rootDb, login);
      return undefined;
    });
    signal?.throwIfAborted();
  };

type ReadTurnOptions = {
  now?: () => number;
  /** Ends a wait for the database load when the process has to stop. */
  signal?: AbortSignal;
  /** Handle override for tests. */
  handles?: CaseLawScriptHandles;
  /** Brake override for tests. */
  openBrake?: (
    onEnded: (refusal: CaseLawReadRefusal) => void,
  ) => CaseLawReadBrake;
};

/**
 * One turn of reading in a process that lives on: a census of a worker's loop.
 * Its reads together wait at most `CASE_LAW_TURN_MAX_HELD_MS`. A turn that was
 * refused a read answers with that refusal, also when `work` swallowed it, and
 * leaves the process alone; `CaseLawReadHeldError` says the turn was only held,
 * and the next one may try again. Any other failure of `work` rejects.
 */
export const withCaseLawReadTurn = async <T>(
  options: ReadTurnOptions,
  work: (session: CaseLawScriptHandles) => Promise<T>,
): Promise<Result<T, CaseLawReadRefusal>> => {
  const { signal, handles, openBrake } = options;
  const opened =
    handles ??
    (await loadWriteHandles(undefined, undefined, readTurnLoginCheck(options)));
  const turn: { refusal: CaseLawReadRefusal | null } = { refusal: null };
  const onEnded = (refusal: CaseLawReadRefusal): void => {
    turn.refusal = refusal;
  };
  const brake =
    openBrake?.(onEnded) ??
    (await openReadBrake({
      reads: "turn",
      handles: readOnlyHandles(opened),
      signal,
      onEnded,
    }));
  const working = work(
    readOnlyHandles(opened, {
      brake,
      statementTimeoutMs: CASE_LAW_TURN_STATEMENT_TIMEOUT_MS,
    }),
  );
  await Promise.allSettled([working]);
  if (turn.refusal !== null) {
    return Result.err(turn.refusal);
  }
  return Result.ok(await working);
};
