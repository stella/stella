import { panic, Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

import { tryHoldCorpusProjectionWritersForMaintenance } from "../lib/db/aggregate-lock";
import { abortTransaction } from "../lib/db/transaction-abort";
import { isPgError, PG_ERROR } from "../lib/pg-error";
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

type WriterWindowOutcome<T> =
  | { type: "read"; value: T }
  | { type: "deferred"; reason: "writer-active" | "writer-window-expired" };

export type RunMaintenanceWriterWindow = <T>(
  work: () => Promise<T>,
) => Promise<WriterWindowOutcome<T>>;

export const createMaintenanceWriterWindow =
  (
    connection: OnlineMigrationConnection,
    reserveObserver: () => Promise<OnlineMigrationConnection>,
  ): RunMaintenanceWriterWindow =>
  async (work) => {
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
      // The server transaction timeout independently ends the window if
      // the observer cannot reach the backend.
      await Result.tryPromise(
        async () =>
          await observer.query("SELECT pg_terminate_backend($1, $2)", [
            pid,
            TERMINATION_WAIT_MS,
          ]),
      );
      return "expired" as const;
    });
    const result = await Result.tryPromise(async () => {
      await connection.execute("BEGIN");
      const attempted = await Result.tryPromise(async () => {
        // The server also enforces a total transaction budget independently of the observer.
        await connection.query(
          "SELECT set_config('transaction_timeout', $1, true)",
          [`${MAX_MAINTENANCE_WRITER_WAIT_MS}ms`],
        );
        await setDedicatedStatementTimeout(connection.execute, 500);
        await setDedicatedLockTimeout(connection.execute, 150);
        if (!(await tryHoldCorpusProjectionWritersForMaintenance(connection))) {
          return { type: "deferred", reason: "writer-active" } as const;
        }
        return { type: "read", value: await work() } as const;
      });
      if (attempted.isErr()) {
        // Preserve the original server error if the session has already ended.
        await Result.tryPromise(
          async () => await connection.execute("ROLLBACK"),
        );
        return abortTransaction(attempted.error);
      }
      await connection.execute("COMMIT");
      return attempted.value;
    });
    finished.abort();
    const observed = await watchdog;
    await observer.release();
    if (observed.isOk() && observed.value === "expired") {
      return { type: "deferred", reason: "writer-window-expired" };
    }
    if (observed.isErr()) {
      return abortTransaction(observed.error);
    }
    if (result.isErr()) {
      if (
        isPgError(result.error, PG_ERROR.TRANSACTION_TIMEOUT) ||
        isPgError(result.error, PG_ERROR.LOCK_NOT_AVAILABLE) ||
        (isPgError(result.error, PG_ERROR.QUERY_CANCELED) &&
          result.error instanceof Error &&
          result.error.message ===
            "canceling statement due to statement timeout")
      ) {
        return { type: "deferred", reason: "writer-window-expired" };
      }
      return abortTransaction(result.error);
    }
    return result.value;
  };
