import { panic, Result } from "better-result";
import type { ReservedSQL, SQL } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";

import type { databaseRelations } from "@/api/db/database-relations";
import {
  createDedicatedConnectionOwner,
  DEDICATED_CONNECTIONS_PER_PROCESS,
} from "@/api/db/dedicated-connection-slots";
import {
  positiveDedicatedTimeoutMilliseconds,
  setDedicatedStatementTimeout,
} from "@/api/db/dedicated-connection-timeouts";
import { createDatabase, createSqlClient } from "@/api/db/sql-client";
import { terminateReserved } from "@/api/db/sql-close";
import { instrumentDedicatedSqlCounts } from "@/api/lib/db-query-counter";
import type { assertDatabaseLoginPosture } from "@/api/lib/db/assert-database-login-posture";
import { failureSink } from "@/api/lib/observability/failure";
import { isRecord } from "@/api/lib/type-guards";

/** Between exclusive borrowers only. Restore startup budgets without
 * invalidating Bun's prepared statements. */
const RESET_DEDICATED_SESSION_SQL =
  "RESET SESSION AUTHORIZATION; RESET ROLE; RESET ALL";

// The existing transport owner opens every dedicated session, including cancellation.
const dedicatedConnectionOwner = createDedicatedConnectionOwner({
  capacity: DEDICATED_CONNECTIONS_PER_PROCESS,
  openClient: (options, purpose) =>
    instrumentDedicatedSqlCounts(
      createSqlClient({ ...options, max: 1 }),
      purpose === "cancellation" ? "cleanup" : "work",
    ),
});
const { openLongRunningSql } = dedicatedConnectionOwner;
export const { openMaintenanceSql } = dedicatedConnectionOwner;

const CONNECTION_TIMEOUT_SECONDS = 10;
const CANCELLATION_STATEMENT_TIMEOUT_MS = 5000;
// A cancellation that fails leaves the statement running to its own deadline.
const CANCEL_FAILED_SINK = failureSink({
  event: "db.long_running.cancel_failed",
  expected: [],
});

type LongRunningConnectionOptions = {
  /** Milliseconds; these budgets belong only to this dedicated connection. */
  statementTimeout: number;
  lockTimeout: number;
  signal: AbortSignal;
};

type ReservableSession = {
  unsafe: (query: string, params?: unknown[]) => PromiseLike<unknown>;
  release: () => Promise<void>;
  close: () => Promise<void>;
};

type CancellableReservedSessionOptions<TSession extends ReservableSession> = {
  reserve: () => Promise<TSession>;
  cancelBackend: (pid: number) => Promise<unknown>;
  signal: AbortSignal;
};

type CancellableReservedSession<TSession extends ReservableSession> = {
  session: TSession;
  close: () => Promise<void>;
};

type BackendEndingOutcome = Result<void, { readonly error: Error }>;

type BackendEnding =
  | { status: "ending"; waiters: ((outcome: BackendEndingOutcome) => void)[] }
  | { status: "ended"; outcome: BackendEndingOutcome };

/**
 * Who ends a reserved backend. A borrower may terminate it, and its owner
 * always closes it; a terminated backend carries its one ending, so closing
 * waits for that instead of releasing a handle that is already closed.
 */
type ReservedBackend =
  | { status: "open" }
  | { status: "terminated"; ending: BackendEnding }
  | { status: "closed" };

const awaitBackendEnding = async (ending: BackendEnding): Promise<void> => {
  const outcome =
    ending.status === "ended"
      ? ending.outcome
      : await new Promise<BackendEndingOutcome>((resolve) => {
          ending.waiters.push(resolve);
        });
  if (outcome.isErr()) {
    await Promise.reject(outcome.error.error);
  }
};

/** Reserves a backend until cancellation settles, then closes it if aborted. */
export const openCancellableReservedSession = async <
  TSession extends ReservableSession,
>({
  reserve,
  cancelBackend,
  signal,
}: CancellableReservedSessionOptions<TSession>): Promise<
  CancellableReservedSession<TSession>
> => {
  const runInCaller = AsyncLocalStorage.snapshot();
  const reserved = await reserve();
  let cancelling: Promise<unknown> | undefined;
  let onAbort: (() => void) | undefined;
  let backend: ReservedBackend = { status: "open" };
  const stopListening = () => {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  };

  const markEnded = (outcome: BackendEndingOutcome) => {
    if (backend.status === "terminated") {
      backend = { status: "terminated", ending: { status: "ended", outcome } };
    }
  };

  /** The borrower's `close`: ends the backend once, after any cancellation. */
  const terminate = async (end: () => Promise<void>) => {
    if (backend.status === "closed") {
      panic("Cancellable reserved session already closed");
    }
    if (backend.status === "open") {
      stopListening();
      const waiters: ((outcome: BackendEndingOutcome) => void)[] = [];
      const ending: BackendEnding = { status: "ending", waiters };
      backend = { status: "terminated", ending };
      const result = await Result.tryPromise(async () => {
        await cancelling;
        await end();
      });
      const outcome: BackendEndingOutcome = result.isOk()
        ? Result.ok(undefined)
        : Result.err({
            error:
              result.error.cause instanceof Error
                ? result.error.cause
                : result.error,
          });
      markEnded(outcome);
      for (const wake of waiters) {
        wake(outcome);
      }
      if (outcome.isErr()) {
        await Promise.reject(outcome.error.error);
      }
      return;
    }
    await awaitBackendEnding(backend.ending);
  };

  const close = async () => {
    const previous = backend;
    if (previous.status === "closed") {
      panic("Cancellable reserved session already closed");
    }
    backend = { status: "closed" };
    stopListening();
    if (previous.status === "terminated") {
      await awaitBackendEnding(previous.ending);
    } else if (cancelling === undefined) {
      await reserved.release();
    } else {
      await cancelling;
      await terminateReserved(reserved);
    }
  };

  try {
    const rows = await reserved.unsafe("SELECT pg_backend_pid() AS pid");
    if (!Array.isArray(rows)) {
      panic("Expected an array from the dedicated PostgreSQL session");
    }
    const pid = rows.find(isRecord)?.["pid"];
    if (typeof pid !== "number") {
      panic("Expected the dedicated PostgreSQL backend pid");
    }
    onAbort = () =>
      runInCaller(() => {
        if (cancelling !== undefined) {
          return;
        }
        cancelling = Promise.allSettled([
          (async () => {
            await cancelBackend(pid);
          })(),
        ]).then(async ([result]) => {
          if (result.status === "rejected") {
            const { observeFailure } =
              await import("@/api/lib/observability/observe-failure");
            observeFailure(result.reason, {
              sink: CANCEL_FAILED_SINK,
              ctx: { step: "cancel_backend" },
            });
          }
          return undefined;
        });
      });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      signal.throwIfAborted();
    }

    const session = new Proxy(reserved, {
      apply(target, _thisArg, args) {
        signal.throwIfAborted();
        if (typeof target !== "function") {
          return panic("Expected a callable dedicated PostgreSQL session");
        }
        const result: unknown = Reflect.apply(target, target, args);
        return result;
      },
      get(target, property) {
        if (property === "unsafe") {
          return (...args: Parameters<TSession["unsafe"]>) => {
            signal.throwIfAborted();
            return Reflect.apply(target.unsafe, target, args);
          };
        }
        if (property === "close") {
          return async (...args: Parameters<TSession["close"]>) => {
            await terminate(async () => {
              await Reflect.apply(target.close, target, args);
            });
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        const bound: unknown =
          typeof value === "function" ? value.bind(target) : value;
        return bound;
      },
    });
    return { session, close };
  } catch (error) {
    await close();
    throw error;
  }
};

type TransactionBudget = Pick<
  LongRunningConnectionOptions,
  "statementTimeout" | "lockTimeout"
>;

type SetTransactionBudget = (budgets: TransactionBudget) => Promise<void>;

type ReservedWorkOptions<T, TSession extends ReservableSession> = {
  reserve: () => Promise<TSession>;
  cancelBackend: (pid: number) => Promise<unknown>;
  signal: AbortSignal;
  work: (
    session: TSession,
    setTransactionBudget: SetTransactionBudget,
  ) => Promise<T>;
};

/** The reserved-session lifecycle shared by dedicated jobs and test adapters. */
export const withDedicatedReservedSession = async <
  T,
  TSession extends ReservableSession,
>({
  reserve,
  cancelBackend,
  signal,
  work,
}: ReservedWorkOptions<T, TSession>): Promise<T> => {
  const { session, close } = await openCancellableReservedSession({
    reserve,
    cancelBackend,
    signal,
  });
  const body = (async () => work(session, transactionBudgetFor(session)))();
  await Promise.allSettled([body]);
  await close();
  return await body;
};

const transactionBudgetFor =
  (session: ReservableSession): SetTransactionBudget =>
  async ({ statementTimeout, lockTimeout }) => {
    const statementBudget = positiveDedicatedTimeoutMilliseconds(
      statementTimeout,
      "statementTimeout",
    );
    const lockBudget = positiveDedicatedTimeoutMilliseconds(
      lockTimeout,
      "lockTimeout",
    );
    await session.unsafe(`SET LOCAL lock_timeout = '${lockBudget}ms'`);
    await setDedicatedStatementTimeout(
      async (statement) => await session.unsafe(statement),
      statementBudget,
    );
  };

const databaseFor = (client: SQL, relations: typeof databaseRelations) =>
  createDatabase({ client, relations });

type LongRunningHandle = {
  /** Drizzle is bound to the reserved session, not an application pool. */
  db: ReturnType<typeof databaseFor>;
  /** Raw SQL is available for maintenance statements Drizzle cannot express. */
  connection: ReservedSQL;
  /** Installs a shorter LOCAL budget on this reserved connection. */
  setTransactionBudget: SetTransactionBudget;
};

const reserveLongRunningConnection = async ({
  statementTimeout,
  lockTimeout,
  signal,
}: LongRunningConnectionOptions) => {
  const statementBudget = positiveDedicatedTimeoutMilliseconds(
    statementTimeout,
    "statementTimeout",
  );
  const lockBudget = positiveDedicatedTimeoutMilliseconds(
    lockTimeout,
    "lockTimeout",
  );
  signal.throwIfAborted();
  const [{ envBase }, { databaseRelations }] = await Promise.all([
    import("@/api/env-base"),
    import("@/api/db/database-relations"),
  ]);
  const dedicated = await openLongRunningSql({
    url: envBase.DATABASE_URL,
    connectionTimeout: CONNECTION_TIMEOUT_SECONDS,
    statementTimeout: statementBudget,
    lockTimeout: lockBudget,
    cancellationStatementTimeout: CANCELLATION_STATEMENT_TIMEOUT_MS,
    signal,
  });
  let release: (() => Promise<void>) | undefined;
  const close = async () => {
    try {
      await release?.();
    } finally {
      await dedicated.end();
    }
  };
  try {
    const reserved = await openCancellableReservedSession({
      reserve: async () => await dedicated.client.reserve({ signal }),
      cancelBackend: dedicated.cancelBackend,
      signal,
    });
    release = reserved.close;
    const connection = reserved.session;
    const setTransactionBudget = transactionBudgetFor(connection);
    const handle: LongRunningHandle = {
      db: databaseFor(connection, databaseRelations),
      connection,
      setTransactionBudget: async ({
        statementTimeout: requestedStatementTimeout,
        lockTimeout: requestedLockTimeout,
      }) => {
        const requestedStatement = positiveDedicatedTimeoutMilliseconds(
          requestedStatementTimeout,
          "statementTimeout",
        );
        const requestedLock = positiveDedicatedTimeoutMilliseconds(
          requestedLockTimeout,
          "lockTimeout",
        );
        await setTransactionBudget({
          statementTimeout: Math.min(requestedStatement, statementBudget),
          lockTimeout: Math.min(requestedLock, lockBudget),
        });
      },
    };
    return {
      handle,
      close,
      batch: async (statement: string): Promise<void> => {
        await connection.unsafe(statement).simple();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
};

type Reservation = {
  handle: { db: Parameters<typeof assertDatabaseLoginPosture>[0] };
  close: () => Promise<void>;
  batch: (statement: string) => Promise<unknown>;
};

/** One borrower at a time. Cancellation belongs to the physical backend,
 * so a completed entry's signal must be detached before the next borrow. */
export const createDedicatedSession = <T extends Reservation>(
  reserve: (signal: AbortSignal) => Promise<T>,
) => {
  let controller = new AbortController();
  let current: T | undefined;
  /** Settles once the current borrow has released or kept its backend. */
  let active: Promise<void> | undefined;
  /** Outlives its run: a backend that did not release fails every later
   * close(), whether it waited on that run or started after it settled. */
  let releaseFailure: Error | undefined;
  let closing: Promise<void> | undefined;
  // Read through a call: a close() can start while a borrower awaits, which
  // a narrowed read of the variable would not see.
  const isClosing = () => closing !== undefined;
  const discard = async () => {
    const previous = current;
    current = undefined;
    await previous?.close();
  };
  const releaseBackend = async () => {
    const discarded = await Result.tryPromise({
      try: discard,
      catch: (error: unknown) =>
        error instanceof Error
          ? error
          : new Error("The dedicated session's backend did not release", {
              cause: error,
            }),
    });
    if (discarded.isErr()) {
      releaseFailure = discarded.error;
    }
    return discarded;
  };
  const run = async <R>(
    signal: AbortSignal,
    work: (
      handle: T["handle"],
      entry: { state: "fresh" | "reused"; retire: () => void },
    ) => Promise<R>,
    lifetime: "single" | "reusable" = "reusable",
  ): Promise<R> => {
    if (closing || active) {
      return panic("Dedicated session closed or in use");
    }
    signal.throwIfAborted();
    const done = Promise.withResolvers<undefined>();
    active = done.promise;
    const cancel = () => controller.abort(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    let reusable = false;
    try {
      const fresh = current === undefined;
      if (!current) {
        const { assertDatabaseLoginPosture } =
          await import("@/api/lib/db/assert-database-login-posture");
        current = await reserve(controller.signal);
        await assertDatabaseLoginPosture(current.handle.db);
      }
      signal.throwIfAborted();
      const retirement = { retired: false };
      const result = await work(current.handle, {
        state: fresh ? "fresh" : "reused",
        retire: () => {
          retirement.retired = true;
        },
      });
      signal.throwIfAborted();
      if (!isClosing() && !retirement.retired && lifetime === "reusable") {
        const { RELEASE_SESSION_ADVISORY_LOCKS_SQL } =
          await import("@/api/lib/db/aggregate-lock");
        // One round trip: reset the budgets and release recursive grants.
        await current.batch(
          `${RESET_DEDICATED_SESSION_SQL}; ${RELEASE_SESSION_ADVISORY_LOCKS_SQL}`,
        );
        await current.batch("DISCARD TEMP");
        // DISCARD TEMP is transactional. A standalone DO can roll back its
        // own empty transaction only when the borrower left no block open.
        await current.batch("DO $$ BEGIN ROLLBACK; END $$");
        await current.batch("CLOSE ALL; UNLISTEN *");
        signal.throwIfAborted();
        reusable = true;
      }
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
      // Only the backend's own release decides a waiting close(); a work
      // error is the borrower's and never fails the close.
      const release = reusable ? Result.ok() : await releaseBackend();
      if (controller.signal.aborted) {
        controller = new AbortController();
      }
      active = undefined;
      done.resolve(undefined);
      if (release.isErr()) {
        await Promise.reject(release.error);
      }
    }
  };
  return {
    run,
    /**
     * The latest backend that did not release, the very error its run
     * rejected with, so a caller can tell that failure from the work's own.
     */
    releaseFailure: (): Error | undefined => releaseFailure,
    close: async (): Promise<void> => {
      closing ??= (async () => {
        await active;
        // A later borrow may hold a fresh backend, released either way.
        await discard();
        if (releaseFailure !== undefined) {
          await Promise.reject(releaseFailure);
        }
      })();
      await closing;
    },
  };
};

export const createLongRunningSession = (budgets: TransactionBudget) =>
  createDedicatedSession(
    async (signal) =>
      await reserveLongRunningConnection({ ...budgets, signal }),
  );

/** One-shot callers release the backend as soon as their work settles. */
export const withLongRunningConnection = async <T>(
  { signal, ...budgets }: LongRunningConnectionOptions,
  work: (handle: LongRunningHandle) => Promise<T>,
): Promise<T> => {
  const session = createLongRunningSession(budgets);
  const result = await session.run(signal, work, "single");
  signal.throwIfAborted();
  return result;
};

type DedicatedStatementTimeoutOptions<T> = {
  query: (
    statement: string,
    parameters?: readonly (string | number | null)[],
  ) => Promise<readonly unknown[]>;
  statementTimeoutMs: number;
  work: () => Promise<T>;
};

/** Temporarily budgets an already reserved maintenance session and restores its exact setting. */
export const withDedicatedStatementTimeout = async <T>({
  query,
  statementTimeoutMs,
  work,
}: DedicatedStatementTimeoutOptions<T>): Promise<T> => {
  const budget = positiveDedicatedTimeoutMilliseconds(
    statementTimeoutMs,
    "statementTimeoutMs",
  );
  const previous = (
    await query("SELECT current_setting('statement_timeout') AS timeout")
  ).find(isRecord)?.["timeout"];
  if (typeof previous !== "string") {
    return panic(
      "Dedicated PostgreSQL session did not return statement_timeout",
    );
  }
  await query("SELECT set_config('statement_timeout', $1, false)", [
    `${budget}ms`,
  ]);
  const outcome = await Result.tryPromise({
    try: work,
    catch: (cause) => cause,
  });
  const restoration = await Result.tryPromise({
    try: async () =>
      await query("SELECT set_config('statement_timeout', $1, false)", [
        previous,
      ]),
    catch: (cause) => cause,
  });
  if (outcome.isErr()) {
    throw outcome.error;
  }
  if (restoration.isErr()) {
    throw restoration.error;
  }
  return outcome.value;
};
