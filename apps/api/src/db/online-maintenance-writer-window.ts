import { panic, Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

import { tryHoldCorpusProjectionWritersForMaintenance } from "../lib/db/aggregate-lock";
import { runRawTransaction } from "../lib/db/raw-transaction";
import { abortTransaction } from "../lib/db/transaction-abort";
import { errorTag } from "../lib/errors/error-tag";
import { isPgError, isPgStatementTimeout, PG_ERROR } from "../lib/pg-error";
import { isRecord } from "../lib/type-guards";
import {
  setDedicatedLockTimeout,
  setDedicatedStatementTimeout,
} from "./dedicated-connection-timeouts";
import type { OnlineMigrationConnection } from "./online-migration-connection";

// Maximum time one catalog window can hold the fence against a new writer.
// The observer requests termination before the server transaction deadline.
export const MAX_MAINTENANCE_WRITER_WAIT_MS = 1500;
const TERMINATION_WAIT_MS = 500;

type WriterWindowDiagnostic = {
  event:
    | "online.maintenance_observer_termination_failed"
    | "online.maintenance_rollback_failed";
  errorClass: string;
};

export type ReportWriterWindowDiagnostic = (
  diagnostic: WriterWindowDiagnostic,
) => void;

type WriterWindowOutcome<T> =
  | { type: "read"; value: T }
  | {
      type: "deferred";
      reason: "writer-active" | "writer-window-expired";
      /** The work's transaction committed before the window expired. */
      committed: boolean;
    };

export type RunMaintenanceWriterWindow = <T>(
  work: () => Promise<T>,
) => Promise<WriterWindowOutcome<T>>;

export const createMaintenanceWriterWindow =
  (
    connection: OnlineMigrationConnection,
    reserveObserver: () => Promise<OnlineMigrationConnection>,
    reportDiagnostic?: ReportWriterWindowDiagnostic,
  ): RunMaintenanceWriterWindow =>
  async (work) => {
    const reportWindowFailure = (
      event: WriterWindowDiagnostic["event"],
      cause: unknown,
    ): void => {
      // Diagnostics cannot replace the original transaction outcome.
      Result.try(() =>
        reportDiagnostic?.({ event, errorClass: errorTag(cause) }),
      ).unwrapOr(undefined);
    };
    const pidRow = (
      await connection.query("SELECT pg_backend_pid() AS pid")
    ).at(0);
    const pid = isRecord(pidRow) ? pidRow["pid"] : undefined;
    if (typeof pid !== "number") {
      return panic("Invalid maintenance backend PID");
    }
    const observer = await reserveObserver();
    const finished = new AbortController();
    const watchdog = Result.tryPromise(async () => {
      const delay = await Result.tryPromise(
        async () =>
          await sleep(
            MAX_MAINTENANCE_WRITER_WAIT_MS - TERMINATION_WAIT_MS,
            undefined,
            {
              signal: finished.signal,
            },
          ),
      );
      if (delay.isErr() || finished.signal.aborted) {
        return "finished" as const;
      }
      // PostgreSQL enforces the transaction timeout on the fenced backend.
      // It ends that transaction and releases the fence if the observer fails.
      const termination = await Result.tryPromise({
        try: async () =>
          await observer.query("SELECT pg_terminate_backend($1, $2)", [
            pid,
            TERMINATION_WAIT_MS,
          ]),
        catch: (cause: unknown) => cause,
      });
      if (termination.isErr()) {
        reportWindowFailure(
          "online.maintenance_observer_termination_failed",
          termination.error,
        );
      }
      return "expired" as const;
    });
    const result = await Result.tryPromise(async () => {
      const attempted = await runRawTransaction<
        WriterWindowOutcome<Awaited<ReturnType<typeof work>>>
      >(
        connection,
        "BEGIN",
        async () => {
          // The server also enforces a total transaction budget independently of the observer.
          await connection.query(
            "SELECT set_config('transaction_timeout', $1, true)",
            [`${MAX_MAINTENANCE_WRITER_WAIT_MS}ms`],
          );
          await setDedicatedStatementTimeout(connection.execute, 500);
          await setDedicatedLockTimeout(connection.execute, 150);
          if (
            !(await tryHoldCorpusProjectionWritersForMaintenance(connection))
          ) {
            return {
              end: "commit",
              value: {
                type: "deferred",
                reason: "writer-active",
                committed: false,
              },
            } as const;
          }
          return {
            end: "commit",
            value: { type: "read", value: await work() },
          } as const;
        },
        {
          // A failed rollback must preserve the original error.
          onRollbackFailure: (cause) => {
            reportWindowFailure("online.maintenance_rollback_failed", cause);
          },
        },
      );
      return attempted.isOk()
        ? attempted.value
        : abortTransaction(attempted.error);
    });
    finished.abort();
    const observed = await watchdog;
    await observer.release();
    if (observed.isOk() && observed.value === "expired") {
      // The watchdog can fire just after COMMIT is acknowledged: the work is
      // committed, but its session may already be terminated, so the window
      // still defers and says the work committed.
      return {
        type: "deferred",
        reason: "writer-window-expired",
        committed: result.isOk() && result.value.type === "read",
      };
    }
    if (observed.isErr()) {
      return abortTransaction(observed.error);
    }
    if (result.isErr()) {
      if (
        isPgError(result.error, PG_ERROR.TRANSACTION_TIMEOUT) ||
        isPgError(result.error, PG_ERROR.LOCK_NOT_AVAILABLE) ||
        // The window's own statement backstop fired, not a cancel by request.
        isPgStatementTimeout(result.error)
      ) {
        return {
          type: "deferred",
          reason: "writer-window-expired",
          committed: false,
        };
      }
      return abortTransaction(result.error);
    }
    return result.value;
  };
