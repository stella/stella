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
 *
 * Completion follows the walk's own durable state. A pass opens a marker row
 * before its first batch and clears it only once it has walked to the end,
 * so a pass stopped on the way (a hold, a statement timeout, a lost lock
 * wait, a crash) reads pending until a pass finishes, whatever the owed rows
 * show: a pass can stop after its last write, on the scan that proves
 * nothing is left.
 *
 * Every walk declares the index its pages are read through (`walk`); on a
 * high-volume table the query-plan registry holds each walk's first page to
 * that index, so a predicate the index cannot serve fails there, not in a
 * migrate run.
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

export type PendingRowBatch = (options: {
  tx: Pick<OnlineMigrationConnection, "execute" | "query">;
  /** At most this many, never above the repair's own batch size. */
  size: number;
  cursor: string | null;
  /** The rows this pass owes, a predicate over `tableName`. */
  owed: string;
}) => Promise<{ cursor: string | null; done: boolean; value: number }>;

/**
 * How a pass reads its pages. A table that scales with the corpus names the
 * index its pages are read through, the statement of its first page (`$1`
 * is the page size, `owed` the pass's predicate), which the batch itself
 * runs, and its probe: the first owed row in the page's own order, read
 * without a lock, which completion reads. A bare `LIMIT 1` over the owed
 * rows lets the planner walk the primary key hoping for an early row, and
 * with nothing owed that reads the whole table. A table that scales with
 * workspaces says so.
 */
type PendingRowWalk =
  | {
      pageIndex: string;
      firstPage: (owed: string) => string;
      probe: (owed: string) => string;
    }
  | { workspaceSized: true };

/** What the query-plan registry checks of a pending-row repair. */
type PendingRowWalkPlan = {
  name: string;
  tableName: string;
  walk: PendingRowWalk;
  /** The first page's statement over every pending row. */
  firstPage: string | null;
  /** The completion probe's statement over every pending row. */
  probe: string | null;
};

type PendingRowRepair = OnlineRepair & {
  pendingRowWalk: PendingRowWalkPlan;
};

/** Whether a registered repair is a pending-row backfill. */
export const isPendingRowRepair = (
  repair: OnlineRepair,
): repair is PendingRowRepair => "pendingRowWalk" in repair;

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
  walk: PendingRowWalk;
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
    walk,
    watermark,
  }: PendingRowBackfill,
  { readVerdict, sleep = Bun.sleep, clock, log }: PendingRowBackfillOptions,
) => {
  if (!SQL_NAME.test(name)) {
    panic(`Backfill name ${name} is not a plain SQL literal`);
  }
  /** The row recording when the repair was last seen complete. */
  const watermarkName = `${name}-observed`;
  /** The row present while a pass has started and not yet walked to its end. */
  const passName = `${name}-pass`;
  /**
   * Open the pass, or find the one a stopped run left open, and return when
   * it opened: a resumed pass walks on from its cursor, so a row behind it
   * that a writer left pending is owed from the first run's start, not the
   * resume's.
   */
  const openPass = async (
    connection: Pick<OnlineMigrationConnection, "query">,
  ): Promise<string> => {
    const [row] = await connection.query(
      `WITH opened AS (
         INSERT INTO public.database_backfill_states (name, cursor, batch)
         VALUES ($1, NULL, $2::text::jsonb)
         ON CONFLICT (name) DO NOTHING
         RETURNING updated_at
       ), pass AS (
         SELECT updated_at FROM opened
         UNION ALL
         SELECT updated_at FROM public.database_backfill_states WHERE name = $1
       )
       SELECT to_char(pass.updated_at AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
         FROM pass`,
      [passName, JSON.stringify(initialBatchState(loadGateHealthConfig()))],
    );
    if (!isRecord(row)) {
      // The insert waited on another run's and found its row too new to
      // read: passes run only under the migration's advisory lock.
      return panic(
        `Backfill ${name} found its pass opened by a concurrent run; run it under the migration lock`,
      );
    }
    const at = row["at"];
    return typeof at === "string" && TIMESTAMPTZ_TEXT.test(at)
      ? at
      : panic(`Backfill ${name} has an unreadable pass start`);
  };
  const closePass = async (
    connection: Pick<OnlineMigrationConnection, "execute">,
  ) => {
    await connection.execute(
      "DELETE FROM public.database_backfill_states WHERE name = $1",
      [passName],
    );
  };
  /**
   * When the repair was last seen complete, held back by `WATERMARK_LAG`, as
   * a full-precision timestamp literal; null before it ever was.
   */
  const readWatermark = async (
    connection: Pick<OnlineMigrationConnection, "query">,
  ): Promise<string | null> => {
    if (watermark === undefined) {
      return null;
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
      return null;
    }
    return typeof at === "string" && TIMESTAMPTZ_TEXT.test(at)
      ? `'${at}'::timestamptz`
      : panic(`Backfill ${name} has an unreadable watermark`);
  };
  /**
   * The rows a pass or probe owes, with the watermark read once as a
   * literal. Read inside the statement instead (`watermark IS NULL OR
   * changed since it`), the bound is a filter the planner cannot turn into
   * an index condition, so every probe would read every pending candidate.
   */
  const owedSince = (at: string | null): string =>
    watermark === undefined || at === null
      ? pending
      : `${pending} AND ${watermark.changedSince(at)}`;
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
  const resumable = {
    type: "pending",
    reason,
    cursor: null,
    holdUntil: null,
    heldSince: null,
  } as const satisfies OnlineRepairCompletion;
  const pendingRowWalk: PendingRowWalkPlan = {
    name,
    tableName,
    walk,
    firstPage: "pageIndex" in walk ? walk.firstPage(pending) : null,
    probe: "pageIndex" in walk ? walk.probe(pending) : null,
  };
  /** One owed row, read the way the walk reads its pages. */
  const probeSql = (owed: string): string =>
    "pageIndex" in walk
      ? walk.probe(owed)
      : `SELECT 1 FROM public.${tableName} WHERE ${owed} LIMIT 1`;
  const repair = {
    name,
    introducedBy,
    readCompletion: async (connection): Promise<OnlineRepairCompletion> => {
      // A pass that stopped on its way resumes, whatever the rows show.
      const open = await connection.query(
        "SELECT 1 AS pass_open FROM public.database_backfill_states WHERE name = $1",
        [passName],
      );
      if (open.length > 0) {
        return resumable;
      }
      // Before a watermark is recorded the probe reads every owed row; this
      // read runs only where the repair runs, under that run's read budget.
      const at = await readWatermark(connection);
      const left = await connection.query(probeSql(owedSince(at)));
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
      if (checkpoint.length > 0) {
        return resumable;
      }
      return { type: "incomplete", reason };
    },
    recordComplete: async (connection) => {
      await recordWatermark(connection, null);
    },
    repair: async (connection) => {
      const owed = owedSince(await readWatermark(connection));
      // Durable before the first batch can stop: from here until the pass
      // walks to its end, the repair reads pending. A row a writer leaves
      // pending while the pass runs is owed from the pass's start, so the
      // next run walks it.
      const startedAt = await openPass(connection);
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
        await closePass(connection);
        return { type: "complete" };
      } finally {
        await runtime.close();
      }
    },
  } satisfies OnlineRepair;
  return { ...repair, pendingRowWalk };
};
