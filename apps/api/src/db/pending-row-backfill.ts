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
import * as v from "valibot";

import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import type { Verdict } from "@stll/db-load-gate/health";
import { initialBatchState } from "@stll/db-load-gate/health";

import { loadGateHealthConfig } from "../env-online-index";
import {
  type PendingRowIndexPick,
  pendingRowKeyOf,
  type PendingRowPick,
  pendingRowPickSql,
  type PendingRows,
  pendingRowsSql,
  type PendingRowWindowBound,
  type PendingRowWindowPick,
  pendingRowWindowSql,
} from "../lib/db/aggregate-lock/pending-row-locks";
import { isRecord } from "../lib/type-guards";
import { createBackfillRuntime } from "./backfill-runtime";
import type {
  OnlineMigrationConnection,
  OnlineMigrationParam,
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
 * How a pass on a table that scales with the corpus walks it: the framework
 * runs every batch from `pick` (`PendingRowPick`), writing `set`, a SET list
 * over `tableName`, to each still-pending row it picks; `probe` is the first
 * owed row in the pick's own order, read without a lock, which completion
 * reads. A bare `LIMIT 1` over the owed rows lets the planner walk the
 * primary key hoping for an early row, and with nothing owed that reads the
 * whole table.
 *
 * A watermarked walk's probe runs on every migrate run once a pass
 * completes, bounded by the watermark, so it is read through the index that
 * bound seeks (the watermark's `seek`), not the page index.
 */
type PendingRowPickWalk<Pick extends PendingRowPick = PendingRowPick> = {
  pick: Pick;
  set: string;
  probe: (owed: string) => string;
};

/**
 * A recorded watermark, as the query-plan registry plans the probe a
 * watermarked walk reads on every migrate run after its first pass. A
 * recorded watermark trails the last completed pass by `WATERMARK_LAG`, so
 * the steady state is few rows changed since: planned past every row the
 * statistics know, the plan shows the bound is the seek index's condition.
 * A watermark the statistics see as old may be planned as a scan; that read
 * runs where the repair runs, under its read budget.
 */
const PLANNED_WATERMARK = "'2999-01-01T00:00:00.000000Z'::timestamptz";

/**
 * The corpus walks that still pick their own rows, named so the list can
 * only shrink: each declares its page index, the statement of its first page
 * (`$1` is the page size, `owed` the pass's predicate) and its probe.
 */
export const OWN_PICK_CORPUS_WALKS = ["case-law-decision-retirement"] as const;
type OwnPickCorpusWalk = (typeof OWN_PICK_CORPUS_WALKS)[number];

/** How a pass that runs its own batches reads its pages. */
type PendingRowWalk =
  | {
      ownPick: OwnPickCorpusWalk;
      pageIndex: string;
      firstPage: (owed: string) => string;
      probe: (owed: string) => string;
    }
  | { workspaceSized: true };

/** What the query-plan registry checks of a pending-row walk. */
type PendingRowWalkPlan = {
  name: string;
  tableName: string;
  /** A predicate over `tableName` that holds for a row still to write. */
  pending: string;
  /** The index a corpus walk's completion probe reads through. */
  probeIndex: string | null;
  /** The index a corpus walk reads its pages through. */
  pageIndex: string | null;
  /** The most rows one batch reads: its first page's `$1`, never above. */
  batchSize: number;
  pick: PendingRowPick | null;
  /** The first page's statement over every pending row. */
  firstPage: string | null;
  /** The completion probe's statement over every pending row. */
  probe: string | null;
};

/** The rows a pick walk writes: its relation, pending rows, pick and write. */
export type PendingRowWalkTarget = {
  /** Schema-qualified. */
  relation: string;
  set: string;
} & PendingRows;

/** A row's place in the order of a walk by id. */
const WalkIdSchema = v.pipe(v.string(), v.uuid());
/**
 * A row's place in the order of a walk whose pick has a key. A null `key` is
 * a place among the rows that have none, which the index keeps last; with a
 * null `id` as well, the start of them.
 */
const WalkKeyedPlaceSchema = v.object({
  key: v.nullable(v.string()),
  id: v.nullable(WalkIdSchema),
});
type WalkKeyedPlace = v.InferOutput<typeof WalkKeyedPlaceSchema>;
type WalkPlace = string | WalkKeyedPlace;

/**
 * Where a pick walk stands, as the checkpoint's cursor: `pass` over the rows
 * writers hold, or `wait` for them; the window starts at `bound` (the first
 * row when null; at it when `from`, else after it), and `passed` is the first
 * owed row this pass passed over.
 */
const WalkCursorSchema = v.object({
  mode: v.picklist(["pass", "wait"]),
  bound: v.nullable(v.union([WalkIdSchema, WalkKeyedPlaceSchema])),
  from: v.boolean(),
  passed: v.nullable(v.union([WalkIdSchema, WalkKeyedPlaceSchema])),
});
type WalkCursor = v.InferOutput<typeof WalkCursorSchema>;

const WALK_START: WalkCursor = {
  mode: "pass",
  bound: null,
  from: false,
  passed: null,
};

/**
 * The checkpoint row a pick walk keeps its cursor in, apart from the row
 * an earlier pick kept a bare id in under the repair's own name: each
 * release reads only a cursor of its own kind, and one that finds none, as
 * an older release after a rollback does, starts its pass over.
 */
export const pendingRowWalkCheckpointName = (name: string) =>
  `${name}-window-v1`;

/**
 * The cursor as `pick` reads it. A place of the other kind orders nothing in
 * this pick's walk, as when a repair's pick gains or loses its key between
 * releases, so the pass starts over.
 */
const readWalkCursor = (
  cursor: string | null,
  pick: PendingRowPick,
): WalkCursor => {
  if (cursor === null) {
    return WALK_START;
  }
  const walk = v.parse(WalkCursorSchema, JSON.parse(cursor), {
    abortEarly: true,
  });
  const placeType = pendingRowKeyOf(pick) === undefined ? "string" : "object";
  return [walk.bound, walk.passed].every(
    (place) => place === null || typeof place === placeType,
  )
    ? walk
    : WALK_START;
};

/** The window a cursor starts, and the values its bound takes. */
const windowStartOf = ({
  bound,
  from,
}: WalkCursor): {
  bound: PendingRowWindowBound;
  params: OnlineMigrationParam[];
} => {
  const at = from ? "from" : "after";
  if (bound === null) {
    return { bound: { at: "first", nullKeys: false }, params: [] };
  }
  if (typeof bound === "string") {
    return { bound: { at, nullKeys: false }, params: [bound] };
  }
  if (bound.id === null) {
    return { bound: { at: "first", nullKeys: true }, params: [] };
  }
  return bound.key === null
    ? { bound: { at, nullKeys: true }, params: [bound.id] }
    : { bound: { at, nullKeys: false }, params: [bound.id, bound.key] };
};

/**
 * The earlier of two places, either possibly absent, `a` from an earlier
 * window than `b`. Ids are uuids, which order as text; keys order by the
 * index's collation, and windows only move forward, so `a` is the earlier.
 */
const firstOf = (a: WalkPlace | null, b: WalkPlace | null) => {
  if (a === null || b === null) {
    return a ?? b;
  }
  return typeof a === "string" && typeof b === "string" && b < a ? b : a;
};

const WalkStepRow = v.object({
  last_id: v.nullable(v.string()),
  last_key: v.optional(v.nullable(v.string()), null),
  read: v.pipe(v.number(), v.integer()),
  written: v.pipe(v.number(), v.integer()),
  passed: v.nullable(v.string()),
  passed_key: v.optional(v.nullable(v.string()), null),
  prefix_values: v.pipe(v.number(), v.integer()),
});

/**
 * How many values a pick's prefix selects: the keyset bound is an id, so a
 * second value would have its rows below the bound passed over unseen.
 */
const prefixValuesSql = (pick: PendingRowPick) =>
  pick.kind === "window" && pick.prefix !== undefined
    ? `(SELECT count(*)::int FROM (${pick.prefix.query}) AS prefix_value)`
    : "1";

/**
 * One step's statement. The update reads the picked ids in a subquery, so
 * the walked row is the only row in scope: the pending predicate and `set`
 * may name its columns unqualified, `id` included, as the pick's own
 * statements read them.
 */
const walkStepText = (
  target: PendingRowWalkTarget,
  owed: string,
  walk: WalkCursor,
) => {
  const { relation, pick, set } = target;
  const keyed = pendingRowKeyOf(pick) !== undefined;
  // The window's last row in its own order, whose null keys come last.
  const last = keyed ? "walk_key DESC NULLS FIRST, id DESC" : "id DESC";
  return `
  WITH ${pendingRowPickSql({
    relation,
    owed,
    pick,
    bound: windowStartOf(walk).bound,
    skipLocked: walk.mode === "pass",
  })},
  written AS (
    UPDATE ${relation} AS walked
       SET ${set}
     WHERE walked.id IN (SELECT id FROM pending_picked)
       AND ${pendingRowsSql(target)}
    RETURNING walked.id
  )
  SELECT (SELECT id::text FROM pending_window ORDER BY ${last} LIMIT 1) AS last_id,
         (SELECT count(*)::int FROM pending_window) AS read,
         (SELECT count(*)::int FROM written) AS written,
         (SELECT id::text FROM pending_passed) AS passed,${
           keyed
             ? `
         (SELECT walk_key FROM pending_window ORDER BY ${last} LIMIT 1) AS last_key,
         (SELECT walk_key FROM pending_passed) AS passed_key,`
             : ""
         }
         ${prefixValuesSql(pick)} AS prefix_values`;
};

/** The statement of one step of a pick walk from `cursor`, and its values. */
export const pendingRowWalkStatement = ({
  target,
  owed,
  size,
  cursor,
}: {
  target: PendingRowWalkTarget;
  owed: string;
  size: number;
  cursor: string | null;
}): { text: string; params: OnlineMigrationParam[] } => {
  const walk = readWalkCursor(cursor, target.pick);
  return {
    text: walkStepText(target, owed, walk),
    params: [size, ...windowStartOf(walk).params],
  };
};

/** Where the rows whose key is null start, after every row that has one. */
const NULL_KEYS_START: WalkKeyedPlace = { key: null, id: null };

/**
 * One step of a pick walk: one window, its owed rows written. A window that
 * read nothing after a key moves a keyed walk on to the rows whose key is
 * null; any other empty window ends the walk: the pass is done when it
 * passed over nothing, or it walks again from the first row it passed over,
 * waiting for each held row under the batch's lock timeout; that second walk
 * passes over none.
 */
export const pendingRowWalkStep = async ({
  tx,
  size,
  cursor,
  owed,
  target,
}: {
  tx: Pick<OnlineMigrationConnection, "query">;
  size: number;
  cursor: string | null;
  owed: string;
  target: PendingRowWalkTarget;
}): Promise<{ cursor: string | null; done: boolean; value: number }> => {
  const walk = readWalkCursor(cursor, target.pick);
  const keyed = pendingRowKeyOf(target.pick) !== undefined;
  const placeOf = (id: string | null, key: string | null): WalkPlace | null =>
    id === null || !keyed ? id : { key, id };
  const { text, params } = pendingRowWalkStatement({
    target,
    owed,
    size,
    cursor,
  });
  const [row] = await tx.query(text, params);
  const step = v.parse(WalkStepRow, row);
  if (step.prefix_values > 1) {
    // Thrown inside the batch's transaction, so its writes roll back.
    panic(`${target.relation} walk prefix selects more than one value`);
  }
  if (step.read > 0 && step.last_id !== null) {
    const next: WalkCursor = {
      mode: walk.mode,
      bound: placeOf(step.last_id, step.last_key),
      from: false,
      passed:
        walk.mode === "pass"
          ? firstOf(walk.passed, placeOf(step.passed, step.passed_key))
          : null,
    };
    return { cursor: JSON.stringify(next), done: false, value: step.written };
  }
  if (
    walk.bound !== null &&
    typeof walk.bound === "object" &&
    walk.bound.key !== null
  ) {
    const nullKeys: WalkCursor = {
      ...walk,
      bound: NULL_KEYS_START,
      from: false,
    };
    return { cursor: JSON.stringify(nullKeys), done: false, value: 0 };
  }
  if (walk.mode === "pass" && walk.passed !== null) {
    const again: WalkCursor = {
      mode: "wait",
      bound: walk.passed,
      from: true,
      passed: null,
    };
    return { cursor: JSON.stringify(again), done: false, value: 0 };
  }
  return { cursor: null, done: true, value: 0 };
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
  /** What the pending rows wait for, as the phase reports it. */
  reason: string;
  batchSize: number;
  /**
   * Probe only rows changed since the repair was last seen complete:
   * `changedSince(at)` is a predicate over `tableName` given `at`, a
   * full-precision SQL `timestamptz` literal already held back by
   * `WATERMARK_LAG`, and must hold for every row a writer can leave pending
   * after `at`. A constant bound lets the planner seek an index on it.
   */
  watermark?: {
    changedSince: (at: string) => string;
    /**
     * The index `changedSince` seeks and its key `order`: once a watermark
     * is recorded, the probe reads owed rows in that order, so the index
     * yields them already sorted and no other path can.
     */
    seek?: { index: string; order: string };
  };
} & (
  | {
      /** A predicate over `tableName` that holds for a row still to write. */
      pending: string;
      walk: PendingRowPickWalk<PendingRowWindowPick>;
      batch?: undefined;
    }
  | {
      /** The pick states which rows are pending (`PendingRowIndexPick`). */
      pending?: undefined;
      walk: PendingRowPickWalk<PendingRowIndexPick>;
      batch?: undefined;
    }
  | { pending: string; walk: PendingRowWalk; batch: PendingRowBatch }
);

/** What a pick walk writes, or null for a repair that runs its own batches. */
const walkTargetOf = (
  config: PendingRowBackfill,
): PendingRowWalkTarget | null => {
  if (config.batch !== undefined) {
    return null;
  }
  const relation = `public.${config.tableName}`;
  return config.pending === undefined
    ? { relation, set: config.walk.set, pick: config.walk.pick }
    : {
        relation,
        set: config.walk.set,
        pick: config.walk.pick,
        pending: config.pending,
      };
};

/** A predicate over the repair's table that holds for a row still to write. */
const pendingOf = (
  config: PendingRowBackfill,
  target: PendingRowWalkTarget | null,
): string =>
  target === null
    ? (config.pending ?? panic(`${config.name} states no pending rows`))
    : pendingRowsSql(target);

/** The page index a corpus walk reads, or none for a workspace-sized one. */
const pageIndexOf = (walk: PendingRowPickWalk | PendingRowWalk) => {
  if ("pick" in walk) {
    return walk.pick.pageIndex;
  }
  return "pageIndex" in walk ? walk.pageIndex : null;
};

/**
 * The watermark of a `case_law_decisions` backfill whose owed rows a writer
 * can only leave behind with a content write: `content_changed_at` is stamped
 * on every insert and metadata write, and indexed per source. The sources
 * are read as a set so that index serves the bound across all of them: the
 * probe then reads only the rows changed since, never the table.
 */
export const CASE_LAW_DECISION_CONTENT_WATERMARK = {
  changedSince: (at: string) =>
    // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- `at` is a timestamptz literal printed by the database to its microseconds, compared in the database; no JS Date is involved.
    `source_id = ANY (ARRAY(SELECT source.id FROM public.case_law_sources AS source)) AND content_changed_at >= ${at}`,
  seek: {
    index: "case_law_decisions_source_content_changed_idx",
    order: "source_id, content_changed_at, id",
  },
} as const;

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

/**
 * Every step of a pick walk until it is done, without the runtime's
 * governor: for a test that needs every pending row written. Returns the
 * rows written.
 */
export const runPendingRowWalk = async ({
  tx,
  target,
  size,
}: {
  tx: Pick<OnlineMigrationConnection, "query">;
  target: PendingRowWalkTarget;
  size: number;
}): Promise<number> => {
  /** The walk from `cursor`, each window after the one before. */
  const walkFrom = async (cursor: string | null): Promise<number> => {
    const step = await pendingRowWalkStep({
      tx,
      size,
      cursor,
      owed: pendingRowsSql(target),
      target,
    });
    return step.done ? step.value : step.value + (await walkFrom(step.cursor));
  };
  return await walkFrom(null);
};

/** A pick walk's statements: its batch step and its first page. */
const pickWalkOf = (target: PendingRowWalkTarget) => {
  const batch: PendingRowBatch = async (options) =>
    await pendingRowWalkStep({ ...options, target });
  return { batch, firstPage: firstPageOf(target) };
};

/** The statement of a pick walk's first window, over every pending row. */
const firstPageOf = (target: PendingRowWalkTarget): string =>
  pendingRowWindowSql({
    relation: target.relation,
    pick: target.pick,
    owed: pendingRowsSql(target),
    bound: windowStartOf(WALK_START).bound,
  });

/**
 * A pick walk a scheduler task runs, outside the online phase: one pass over
 * a fixed set of owed rows (`pending`, which no later write can leave owed),
 * read and written by the same statements as a registered repair's walk, so
 * the query-plan registry checks its first page the same way. Its completion
 * is the task's own, so it has no probe.
 */
export const scheduledPendingRowWalk = ({
  name,
  tableName,
  pending,
  pick,
  set,
  batchSize,
}: {
  name: string;
  tableName: string;
  pending: string;
  pick: PendingRowWindowPick;
  set: string;
  /** The most rows one batch reads; the task's runtime never grows past it. */
  batchSize: number;
}) => {
  const target: PendingRowWalkTarget = {
    relation: `public.${tableName}`,
    pending,
    pick,
    set,
  };
  const plan: PendingRowWalkPlan = {
    name,
    tableName,
    pending,
    probeIndex: null,
    pageIndex: pick.pageIndex,
    batchSize,
    pick,
    firstPage: firstPageOf(target),
    probe: null,
  };
  return {
    target,
    plan,
    batchSize,
    /** One window from `cursor`, its owed rows written. */
    step: async (options: {
      tx: Pick<OnlineMigrationConnection, "query">;
      size: number;
      cursor: string | null;
    }) => await pendingRowWalkStep({ ...options, owed: pending, target }),
  };
};

/**
 * The state rows a pending-row repair keeps beside its cursor: the pass it
 * has open and the watermark recording when it was last seen complete.
 */
const pendingRowBackfillStates = ({
  name,
  pending,
  watermark,
}: {
  name: string;
  pending: string;
  watermark: PendingRowBackfill["watermark"];
}) => {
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
  return {
    watermarkName,
    passName,
    openPass,
    closePass,
    readWatermark,
    owedSince,
    recordWatermark,
  };
};

export const createPendingRowBackfill = (
  config: PendingRowBackfill,
  { readVerdict, sleep = Bun.sleep, clock, log }: PendingRowBackfillOptions,
) => {
  const { name, introducedBy, tableName, reason, batchSize, walk } = config;
  const { watermark } = config;
  const target = walkTargetOf(config);
  const pending = pendingOf(config, target);
  const pickWalk = target === null ? null : pickWalkOf(target);
  const batch =
    pickWalk?.batch ?? config.batch ?? panic(`${name} has no batch`);
  /** Where the runtime keeps this pass's cursor. */
  const checkpointName =
    pickWalk === null ? name : pendingRowWalkCheckpointName(name);
  if ("ownPick" in walk && walk.ownPick !== name) {
    panic(`${name} is not the own-pick walk ${walk.ownPick}`);
  }
  if (!SQL_NAME.test(name)) {
    panic(`Backfill name ${name} is not a plain SQL literal`);
  }
  const {
    watermarkName,
    passName,
    openPass,
    closePass,
    readWatermark,
    owedSince,
    recordWatermark,
  } = pendingRowBackfillStates({ name, pending, watermark });
  const resumable = {
    type: "pending",
    reason,
    cursor: null,
    holdUntil: null,
    heldSince: null,
  } as const satisfies OnlineRepairCompletion;
  const corpusWalk = "workspaceSized" in walk ? null : walk;
  /**
   * One owed row: before a watermark is recorded, read the way the walk
   * reads its pages; after, in the order of the index the watermark's bound
   * seeks, so the first owed row ends it and with none owed it reads only
   * the rows changed since.
   */
  const probeSql = (at: string | null): string => {
    const owed = owedSince(at);
    if (at !== null && watermark?.seek !== undefined) {
      return `SELECT 1 FROM public.${tableName} WHERE ${owed} ORDER BY ${watermark.seek.order} LIMIT 1`;
    }
    return corpusWalk === null
      ? `SELECT 1 FROM public.${tableName} WHERE ${owed} LIMIT 1`
      : corpusWalk.probe(owed);
  };
  const pendingRowWalk: PendingRowWalkPlan = {
    name,
    tableName,
    pending,
    pageIndex: pageIndexOf(walk),
    batchSize,
    pick: "pick" in walk ? walk.pick : null,
    firstPage:
      pickWalk?.firstPage ??
      (corpusWalk !== null && "firstPage" in corpusWalk
        ? corpusWalk.firstPage(pending)
        : null),
    probeIndex: watermark?.seek?.index ?? pageIndexOf(walk),
    // The probe every migrate run reads: bounded by a recorded watermark
    // when the walk has one, over every pending row when it has none.
    probe:
      corpusWalk === null
        ? null
        : probeSql(watermark === undefined ? null : PLANNED_WATERMARK),
  };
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
      const left = await connection.query(probeSql(at));
      if (left.length === 0) {
        return { type: "complete" };
      }
      const checkpoint =
        watermark === undefined
          ? await connection.query(
              "SELECT 1 FROM public.database_backfill_states WHERE name = $1",
              [checkpointName],
            )
          : await connection.query(
              "SELECT 1 FROM public.database_backfill_states WHERE name IN ($1, $2)",
              [checkpointName, watermarkName],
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
      // The batch size is the most a batch reads (the query-plan registry
      // plans the first page at it), so the runtime starts there and never
      // grows past it: the size it records and logs is the size that runs.
      const runtime = createBackfillRuntime({
        slotPriority: { kind: "backfill" },
        name: checkpointName,
        tableName,
        initialSize: batchSize,
        config: { ...loadGateHealthConfig(), maxSize: batchSize },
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
                await batch({ tx, size, cursor, owed }),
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
