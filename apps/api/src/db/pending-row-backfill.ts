/**
 * An online repair that writes the rows of one table a migration left
 * pending, in governed batches. The pending rows are the checkpoint: a
 * committed batch is never selected again, an interrupted pass resumes where
 * it stopped, and a pass over a table with none left changes nothing.
 *
 * A backfill whose pending predicate is costly to probe, or that later writes
 * may legitimately leave matching (a row no person changed), declares
 * `finishedOnce`: a finished pass records itself in its checkpoint, and from
 * then on the repair reads complete from that one row, without probing the
 * table again.
 */

import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import type { Verdict } from "@stll/db-load-gate/health";

import { loadGateHealthConfig } from "../env-online-index";
import { isRecord } from "../lib/type-guards";
import { createBackfillRuntime } from "./backfill-runtime";
import type {
  OnlineMigrationConnection,
  OnlineRepair,
  OnlineRepairCompletion,
} from "./online-migration-connection";

export type PendingRowBackfillOptions = {
  readVerdict?: () => Promise<Verdict>;
  sleep?: (milliseconds: number) => Promise<void>;
  clock?: () => number;
  log?: (record: unknown) => void;
  /** Rows or groups per batch; the runtime may shrink it under load. */
  batchSize?: number;
};

type PendingRowBatch = (options: {
  tx: Pick<OnlineMigrationConnection, "execute" | "query">;
  /** At most this many, never above the repair's own batch size. */
  size: number;
  cursor: string | null;
}) => Promise<{ cursor: string | null; done: boolean; value: number }>;

type PendingRowBackfill = {
  name: string;
  introducedBy: string;
  tableName: string;
  /** A predicate over `tableName` that holds for a row still to write. */
  pending: string;
  /** What the pending rows wait for, as the phase reports it. */
  reason: string;
  batchSize: number;
  batch: PendingRowBatch;
  /**
   * Finish once: the end of a pass is recorded and never reopened. `owed` is
   * a cheap predicate over `tableName` that holds for every row a pass owes
   * and that no later write can make hold, such as a row stored before the
   * migration; it decides, before any pass has finished, whether the
   * database owes one, so a database that owes none reads complete for good
   * though no pass ever records it.
   */
  finishedOnce?: { owed: string };
};

/** The checkpoint cursor of a `finishedOnce` backfill whose pass ended. */
const PENDING_ROW_PASS_FINISHED = "finished";

const readCheckpointCursor = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  name: string,
) => {
  const row = (
    await connection.query(
      "SELECT cursor FROM public.database_backfill_states WHERE name = $1",
      [name],
    )
  ).at(0);
  return isRecord(row) ? { cursor: row["cursor"] } : undefined;
};

export const createPendingRowBackfill = (
  {
    name,
    introducedBy,
    tableName,
    pending,
    reason,
    batchSize,
    batch,
    finishedOnce,
  }: PendingRowBackfill,
  { readVerdict, sleep = Bun.sleep, clock, log }: PendingRowBackfillOptions,
) =>
  ({
    name,
    introducedBy,
    readCompletion: async (connection): Promise<OnlineRepairCompletion> => {
      if (
        finishedOnce !== undefined &&
        (await readCheckpointCursor(connection, name))?.cursor ===
          PENDING_ROW_PASS_FINISHED
      ) {
        return { type: "complete" };
      }
      const left = await connection.query(
        `SELECT 1 FROM public.${tableName} WHERE ${finishedOnce?.owed ?? pending} LIMIT 1`,
      );
      if (left.length === 0) {
        return { type: "complete" };
      }
      const checkpoint = await connection.query(
        "SELECT 1 FROM public.database_backfill_states WHERE name = $1",
        [name],
      );
      return checkpoint.length === 0
        ? { type: "incomplete", reason }
        : {
            type: "pending",
            reason,
            cursor: null,
            holdUntil: null,
            heldSince: null,
          };
    },
    repair: async (connection) => {
      if (
        finishedOnce !== undefined &&
        (await readCheckpointCursor(connection, name))?.cursor ===
          PENDING_ROW_PASS_FINISHED
      ) {
        return { type: "complete" };
      }
      const runtime = createBackfillRuntime({
        name,
        tableName,
        initialSize: batchSize,
        config: loadGateHealthConfig(),
        connection,
        readVerdict,
        clock,
        log,
      });
      try {
        const pass = await runBackfillPass({
          holdPolicy: "propagate",
          sleep,
          step: async () =>
            await runtime.step(
              async ({ tx, size, cursor }) =>
                await batch({ tx, size: Math.min(size, batchSize), cursor }),
            ),
        });
        if (pass.isErr()) {
          throw pass.error;
        }
        if (finishedOnce !== undefined) {
          // The pass created the checkpoint with its first batch. A run
          // stopped before this line passes again, which writes nothing twice.
          await connection.execute(
            "UPDATE public.database_backfill_states SET cursor = $2, updated_at = now() WHERE name = $1",
            [name, PENDING_ROW_PASS_FINISHED],
          );
        }
        return { type: "complete" };
      } finally {
        await runtime.close();
      }
    },
  }) satisfies OnlineRepair;
