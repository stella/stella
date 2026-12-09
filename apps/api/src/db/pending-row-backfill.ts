/**
 * An online repair that writes the rows of one table a migration left
 * pending, in governed batches. The pending rows are the checkpoint: a
 * committed batch is never selected again, an interrupted pass resumes where
 * it stopped, and a pass over a table with none left changes nothing.
 *
 * A backfill whose pending predicate is costly to probe across the whole
 * table declares `watermark`: each time the repair is seen complete (a pass
 * ends, or a migrate run reads nothing owed), the time is recorded, and from
 * then on only rows changed since it, less `WATERMARK_LAG` and the
 * backfill's own margin, are probed and walked. A row an older release writes
 * after that time is still owed, so the next migrate run fills it.
 */

import { panic } from "better-result";

import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import type { Verdict } from "@stll/db-load-gate/health";
import { initialBatchState } from "@stll/db-load-gate/health";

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
  /** The rows this pass owes, a predicate over `tableName`. */
  owed: string;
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
   * Probe only rows changed since the repair was last seen complete:
   * `changedSince(at)` is a predicate over `tableName` given `at`, a
   * full-precision SQL `timestamptz` literal already held back by
   * `WATERMARK_LAG`, and must hold for every row a writer can leave pending
   * after `at`. A constant bound lets the planner seek an index on it.
   */
  watermark?: { changedSince: (at: string) => string };
};

const SQL_NAME = /^[a-z0-9-]+$/u;
/**
 * How long before the recorded time rows are still probed. A writer's
 * transaction stamps its times when it runs but shows its rows only when it
 * commits, so a row committed after the watermark can carry a time before
 * it; a transaction still open this long after its write is not expected.
 */
const WATERMARK_LAG = "interval '1 hour'";
/**
 * A timestamptz as the watermark read prints it: UTC, ISO 8601, to its
 * microseconds, whatever the session's date style or time zone.
 */
const TIMESTAMPTZ_TEXT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u;

export const createPendingRowBackfill = (
  {
    name,
    introducedBy,
    tableName,
    pending,
    reason,
    batchSize,
    batch,
    watermark,
  }: PendingRowBackfill,
  { readVerdict, sleep = Bun.sleep, clock, log }: PendingRowBackfillOptions,
) => {
  if (!SQL_NAME.test(name)) {
    panic(`Backfill name ${name} is not a plain SQL literal`);
  }
  /** The row recording when the repair was last seen complete. */
  const watermarkName = `${name}-observed`;
  /**
   * The rows a pass or probe owes, with the watermark read once as a
   * full-precision timestamp literal. Read inside the statement instead
   * (`watermark IS NULL OR changed since it`), the bound is a filter the
   * planner cannot turn into an index condition, so every probe would read
   * every pending candidate.
   */
  const readOwed = async (
    connection: Pick<OnlineMigrationConnection, "query">,
  ): Promise<string> => {
    if (watermark === undefined) {
      return pending;
    }
    const [row] = await connection.query(
      `SELECT to_char((observed.updated_at - ${WATERMARK_LAG}) AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
         FROM public.database_backfill_states AS observed
        WHERE observed.name = $1`,
      [watermarkName],
    );
    const at = isRecord(row) ? row["at"] : null;
    if (at === null || at === undefined) {
      return pending;
    }
    return typeof at === "string" && TIMESTAMPTZ_TEXT.test(at)
      ? `${pending} AND ${watermark.changedSince(`'${at}'::timestamptz`)}`
      : panic(`Backfill ${name} has an unreadable watermark`);
  };
  /** Record `at` (the statement's time when null) as seen complete. */
  const recordWatermark = async (
    connection: Pick<OnlineMigrationConnection, "execute">,
    at: string | null,
  ) => {
    if (watermark === undefined) {
      return;
    }
    await connection.execute(
      `INSERT INTO public.database_backfill_states (name, cursor, batch, updated_at)
       VALUES ($1, $2, $3::text::jsonb, COALESCE($4::text::timestamptz, now()))
       ON CONFLICT (name) DO UPDATE SET updated_at = excluded.updated_at`,
      [
        watermarkName,
        null,
        JSON.stringify(initialBatchState(loadGateHealthConfig())),
        at,
      ],
    );
  };
  return {
    name,
    introducedBy,
    readCompletion: async (connection): Promise<OnlineRepairCompletion> => {
      const left = await connection.query(
        `SELECT 1 FROM public.${tableName} WHERE ${await readOwed(connection)} LIMIT 1`,
      );
      if (left.length === 0) {
        return { type: "complete" };
      }
      const checkpoint =
        watermark === undefined
          ? await connection.query(
              "SELECT 1 FROM public.database_backfill_states WHERE name = $1",
              [name],
            )
          : await connection.query(
              "SELECT 1 FROM public.database_backfill_states WHERE name IN ($1, $2)",
              [name, watermarkName],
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
    recordComplete: async (connection) => {
      await recordWatermark(connection, null);
    },
    repair: async (connection) => {
      // A row a writer leaves pending while the pass runs is owed from the
      // pass's start, so the next run walks it.
      const [started] =
        watermark === undefined
          ? []
          : await connection.query("SELECT now()::text AS at");
      const startedAt =
        isRecord(started) && typeof started["at"] === "string"
          ? started["at"]
          : null;
      const owed = await readOwed(connection);
      const runtime = createBackfillRuntime({
        slotPriority: { kind: "backfill" },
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
                await batch({
                  tx,
                  size: Math.min(size, batchSize),
                  cursor,
                  owed,
                }),
            ),
        });
        if (pass.isErr()) {
          throw pass.error;
        }
        await recordWatermark(connection, startedAt);
        return { type: "complete" };
      } finally {
        await runtime.close();
      }
    },
  } satisfies OnlineRepair;
};
