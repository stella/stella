import { panic } from "better-result";
import { sql } from "drizzle-orm";

import {
  pendingRowWalkStep,
  type PendingRowWalkTarget,
} from "@/api/db/pending-row-backfill";
import type { TransactionOf } from "@/api/db/scoped";
import {
  buildReplayPageQuery,
  CASE_LAW_REPLAY_SCOPE,
} from "@/api/handlers/case-law/ingestion/replay";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { applyPlannerSettings } from "./settings";
import {
  type SkewedFixture,
  type SkewScale,
  TAIL_ROWS,
} from "./skewed-fixture";
import { capturedStatementQuery } from "./statement-measurement";
import { measureWork, type RelationWork } from "./work-meter";

/**
 * Rows a bounded read may touch per row of its unit budget: an index entry
 * and a heap fetch for each row it returns, with room for the dead versions
 * a walk passes and the lookups of its boundary rows.
 */
const WORK_PER_UNIT = 4;
/**
 * At four times the rows a bounded read touches what it touched at one
 * time, up to this growth plus `SCALE_SLACK_ROWS`: room for a page that
 * passes more dead versions, or a boundary lookup more, at one scale.
 */
const SCALE_GROWTH = 1.2;
const SCALE_SLACK_ROWS = 16;

/**
 * A read that must stay bounded however large the set it reads from grows:
 * a page, a preflight, a completion probe.
 */
type BoundedReadCase = {
  id: string;
  /**
   * The high-volume table the read walks, schema-qualified. The read must
   * touch it, through the table or one of its indexes.
   */
  relation: string;
  /** The read, against the skewed fixture; its rows prove it did its work. */
  run: (
    tx: TransactionOf<GatedTestDb>,
    fixture: SkewedFixture,
  ) => Promise<readonly unknown[]>;
  /** Rows it returns, at every scale. */
  expectedRows: number;
  /** Rows the read needs, whatever the table holds: its page size. */
  unitBudget: number;
};

export type BoundedReadWork = {
  id: string;
  scale: SkewScale;
  rows: number;
  touched: number;
  relations: RelationWork[];
};

/**
 * The read in a rolled-back transaction, under production planner settings
 * without parallel workers, whose reads the meter cannot see.
 */
export const measureBoundedRead = async (
  database: Pick<GatedTestDb, "transaction">,
  { id, run }: BoundedReadCase,
  fixture: SkewedFixture,
): Promise<BoundedReadWork> => {
  const measured = await measureWork(database, async (tx) => {
    await applyPlannerSettings(tx, { max_parallel_workers_per_gather: "0" });
    return await run(tx, fixture);
  });
  return {
    id,
    scale: fixture.scale,
    rows: measured.value.length,
    touched: measured.touched,
    relations: measured.relations,
  };
};

/**
 * Both assertions on one read: it touches at most `WORK_PER_UNIT` rows per
 * unit of its budget at each scale, and at four times the rows no more than
 * it touched at one time (within `SCALE_GROWTH` and `SCALE_SLACK_ROWS`).
 * Elapsed time is not a measure here. A measurement that saw no work, or no
 * work on the declared relation, fails: it measured something else.
 */
export const boundedReadViolations = (
  { id, relation, expectedRows, unitBudget }: BoundedReadCase,
  { base, scaled }: { base: BoundedReadWork; scaled: BoundedReadWork },
): string[] => {
  const ceiling = WORK_PER_UNIT * unitBudget;
  return [
    ...[base, scaled].flatMap(({ scale, rows, touched, relations }) => [
      ...(rows === expectedRows
        ? []
        : [
            `${id} at ${String(scale)}x returned ${String(rows)} rows, not ${String(expectedRows)}`,
          ]),
      ...(touched > 0 ? [] : [`${id} at ${String(scale)}x touched no rows`]),
      ...(relations.some(({ table }) => table === relation)
        ? []
        : [
            relations.length === 0
              ? `${id} at ${String(scale)}x touched nothing of ${relation}`
              : `${id} at ${String(scale)}x touched nothing of ${relation}, only ${relations.map(({ relation: name }) => name).join(", ")}`,
          ]),
      ...(touched <= ceiling
        ? []
        : [
            `${id} at ${String(scale)}x touched ${String(touched)} rows, over ${String(ceiling)}`,
          ]),
    ]),
    ...(scaled.touched <= base.touched * SCALE_GROWTH + SCALE_SLACK_ROWS
      ? []
      : [
          `${id} touched ${String(scaled.touched)} rows at ${String(scaled.scale)}x against ${String(base.touched)} at ${String(base.scale)}x`,
        ]),
  ];
};

const REPLAY_PAGE_LIMIT = 100;

/**
 * A pending-row walk's connection over the measured transaction: its `$n`
 * placeholders bound as parameters.
 */
const walkConnection = (tx: TransactionOf<GatedTestDb>) => ({
  query: async (text: string, params: readonly unknown[] = []) =>
    executedRows(await tx.execute(capturedStatementQuery({ text, params }))),
});

const WALK_WINDOW = 100;

/**
 * A walk over decisions where nothing is owed, as a table looks once a pass
 * is nearly done: every inserted decision has its `listing_only` derived.
 */
const decisionWalk = (sourceId: string | null): PendingRowWalkTarget => ({
  relation: "public.case_law_decisions",
  pending: "listing_only IS NULL",
  pick:
    sourceId === null
      ? { kind: "window", pageIndex: "case_law_decisions_pkey" }
      : {
          kind: "window",
          pageIndex: "case_law_decisions_source_id_page_idx",
          prefix: { column: "source_id", query: `SELECT '${sourceId}'::uuid` },
        },
  set: "listing_only = case_law_listing_only(metadata)",
});

/**
 * The decision `rows` before the last in id order (the walk's order), of one
 * source or of all, or the last itself when `rows` is 0.
 */
const decisionFromEnd = async (
  tx: TransactionOf<GatedTestDb>,
  rows: number,
  sourceId: string | null,
) => {
  // Measured with the walk, so read from the key's own end: a constant
  // limit keeps the planner on the key, never a sort.
  const [row] = executedRows(
    await tx.execute(
      sql`SELECT id::text AS id FROM (
            SELECT id FROM public.case_law_decisions
            ${sourceId === null ? sql`` : sql`WHERE source_id = ${sourceId}::uuid`}
             ORDER BY id DESC LIMIT ${sql.raw(String(rows + 1))}) AS tail
          ORDER BY id LIMIT 1`,
    ),
  );
  return isRecord(row) && typeof row["id"] === "string"
    ? row["id"]
    : panic("The skewed fixture holds no decisions");
};

/**
 * One step of the walk from `bound`: it reads one window, never the table,
 * whatever the table's size. A step that continues the walk is one row; the
 * step that ends it, none.
 */
const walkStep = async (
  tx: TransactionOf<GatedTestDb>,
  sourceId: string | null,
  bound: string | null,
) => {
  const step = await pendingRowWalkStep({
    tx: walkConnection(tx),
    size: WALK_WINDOW,
    cursor:
      bound === null
        ? null
        : JSON.stringify({ mode: "pass", bound, from: false, passed: null }),
    owed: "listing_only IS NULL",
    target: decisionWalk(sourceId),
  });
  return step.done ? [] : [step];
};

/** Bounded reads that page through the large parent. */
export const BOUNDED_READ_CASES = [
  {
    id: "caseLaw.replay.firstPage",
    relation: "public.case_law_decisions",
    run: async (tx, fixture) =>
      await buildReplayPageQuery(tx, {
        sourceId: fixture.sources.large,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        after: null,
        until: fixture.largeWalk.last,
        limit: REPLAY_PAGE_LIMIT,
      }),
    expectedRows: REPLAY_PAGE_LIMIT,
    unitBudget: REPLAY_PAGE_LIMIT,
  },
  {
    id: "caseLaw.replay.tailPage",
    relation: "public.case_law_decisions",
    run: async (tx, fixture) =>
      await buildReplayPageQuery(tx, {
        sourceId: fixture.sources.large,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        after: fixture.largeWalk.tailAfter,
        until: fixture.largeWalk.last,
        limit: REPLAY_PAGE_LIMIT,
      }),
    expectedRows: TAIL_ROWS,
    unitBudget: REPLAY_PAGE_LIMIT,
  },
  {
    id: "repair.pendingRowWalk.firstWindow",
    relation: "public.case_law_decisions",
    run: async (tx) => await walkStep(tx, null, null),
    expectedRows: 1,
    unitBudget: WALK_WINDOW,
  },
  {
    // The last, partial window in id order.
    id: "repair.pendingRowWalk.lastWindow",
    relation: "public.case_law_decisions",
    run: async (tx) =>
      await walkStep(tx, null, await decisionFromEnd(tx, TAIL_ROWS, null)),
    expectedRows: 1,
    unitBudget: WALK_WINDOW,
  },
  {
    // The empty window after the last decision, which ends the walk.
    id: "repair.pendingRowWalk.endWindow",
    relation: "public.case_law_decisions",
    run: async (tx) =>
      await walkStep(tx, null, await decisionFromEnd(tx, 0, null)),
    expectedRows: 0,
    unitBudget: WALK_WINDOW,
  },
  {
    id: "repair.pendingRowWalk.sourceFirstWindow",
    relation: "public.case_law_decisions",
    run: async (tx, fixture) => await walkStep(tx, fixture.sources.large, null),
    expectedRows: 1,
    unitBudget: WALK_WINDOW,
  },
  {
    // The empty window after the source's last decision.
    id: "repair.pendingRowWalk.sourceEndWindow",
    relation: "public.case_law_decisions",
    run: async (tx, fixture) =>
      await walkStep(
        tx,
        fixture.sources.large,
        await decisionFromEnd(tx, 0, fixture.sources.large),
      ),
    expectedRows: 0,
    unitBudget: WALK_WINDOW,
  },
] as const satisfies readonly BoundedReadCase[];
