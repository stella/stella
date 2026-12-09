import type { TransactionOf } from "@/api/db/scoped";
import {
  buildReplayPageQuery,
  CASE_LAW_REPLAY_SCOPE,
} from "@/api/handlers/case-law/ingestion/replay";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { applyPlannerSettings } from "./settings";
import {
  type SkewedFixture,
  type SkewScale,
  TAIL_ROWS,
} from "./skewed-fixture";
import { measureWork, type RelationWork } from "./work-meter";

/**
 * Rows a bounded read may touch per row of its unit budget: an index entry
 * and a heap fetch for each row it returns, with room for the dead versions
 * a walk passes and the lookups of its boundary rows.
 */
export const WORK_PER_UNIT = 4;
/**
 * At four times the rows a bounded read touches what it touched at one
 * time, up to this growth (a deeper index) plus `SCALE_SLACK_ROWS`.
 */
export const SCALE_GROWTH = 1.2;
export const SCALE_SLACK_ROWS = 16;

/**
 * A read that must stay bounded however large the set it reads from grows:
 * a page, a preflight, a completion probe.
 */
export type BoundedReadCase = {
  id: string;
  /** The high-volume table the read walks. */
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

/** The read in a rolled-back transaction, under production planner settings. */
export const measureBoundedRead = async (
  database: Pick<GatedTestDb, "transaction">,
  { id, run }: BoundedReadCase,
  fixture: SkewedFixture,
): Promise<BoundedReadWork> => {
  const measured = await measureWork(database, async (tx) => {
    await applyPlannerSettings(tx);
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
 * Elapsed time is not a measure here.
 */
export const boundedReadViolations = (
  { id, expectedRows, unitBudget }: BoundedReadCase,
  { base, scaled }: { base: BoundedReadWork; scaled: BoundedReadWork },
): string[] => {
  const ceiling = WORK_PER_UNIT * unitBudget;
  return [
    ...[base, scaled].flatMap(({ scale, rows, touched }) => [
      ...(rows === expectedRows
        ? []
        : [
            `${id} at ${String(scale)}x returned ${String(rows)} rows, not ${String(expectedRows)}`,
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

/** Bounded reads that page through the large parent. */
export const BOUNDED_READ_CASES = [
  {
    id: "caseLaw.replay.firstPage",
    relation: "case_law_decisions",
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
    relation: "case_law_decisions",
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
] as const satisfies readonly BoundedReadCase[];
