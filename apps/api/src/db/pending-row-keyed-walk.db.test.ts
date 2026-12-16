/**
 * A walk of a partial index ordered by a key and then the id writes every
 * owed row exactly once, whatever the keys: runs of one key longer than a
 * window, rows with no key, and a stop after any window.
 *
 * Rows also arrive and move while the walk runs. A row that is owed ahead of
 * the cursor is written by the running pass. A row that becomes owed behind
 * the cursor is not: the repair then does not read complete once that pass
 * ends, and the next pass writes it. Both are checked after every pass, and
 * the fixtures are counted, so a run that reached neither case fails.
 *
 * Every property runs on PostgreSQL itself (PGlite). It has one session, so
 * a row another writer holds is modelled: the locking clause passes over the
 * held ids the way SKIP LOCKED passes over a locked row.
 */

import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import type { Verdict } from "@stll/db-load-gate/health";
import {
  assertProperty,
  propertyConfig,
  propertyTestTimeout,
} from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  type PendingRowIndexPick,
  pendingRowsSql,
} from "../lib/db/aggregate-lock/pending-row-locks";
import { BackfillHeldError } from "./backfill-runtime";
import type {
  OnlineMigrationConnection,
  OnlineMigrationParam,
} from "./online-migration-connection";
import {
  createPendingRowBackfill,
  pendingRowWalkCheckpointName,
  pendingRowWalkStatement,
  pendingRowWalkStep,
  type PendingRowWalkTarget,
} from "./pending-row-backfill";

const TABLE = "keyed_walk_rows";
const RELATION = `public.${TABLE}`;
const REPAIR = "keyed-walk-fixture";
const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const STOP = { kind: "stop", signals: [] } satisfies Verdict;
/** Past any hold's back-off, so the next run is admitted. */
const LATER = 24 * 60 * 60 * 1000;
const NUM_RUNS = 60;
const TIMEOUT_MS = propertyTestTimeout(120_000);
const testClock = createTestClock();

const PICK = {
  kind: "pendingIndex",
  pageIndex: "keyed_walk_rows_key_id_idx",
  indexed: "listed AND NOT retired",
  extra: "owed",
  key: "key",
} as const satisfies PendingRowIndexPick;

/** Leaves its rows owed, so a row a walk read twice is written twice. */
const COUNTING = {
  relation: RELATION,
  pick: PICK,
  set: "writes = walked.writes + 1",
} as const satisfies PendingRowWalkTarget;

/** Settles its rows, as a repair's write does. */
const SETTLING = {
  ...COUNTING,
  set: "writes = walked.writes + 1, owed = false",
} as const satisfies PendingRowWalkTarget;

let client: PGlite;
// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
  await client.exec(`
    CREATE TABLE ${RELATION} (
      id uuid PRIMARY KEY,
      key text,
      listed boolean NOT NULL,
      retired boolean NOT NULL DEFAULT false,
      owed boolean NOT NULL,
      writes integer NOT NULL DEFAULT 0
    );
    CREATE INDEX ${PICK.pageIndex}
      ON ${RELATION} (key, id) WHERE listed AND NOT retired;
    CREATE TABLE public.keyed_walk_held (row_id uuid PRIMARY KEY);
  `);
}, 60_000);
afterAll(async () => {
  await client.close();
});

type Query = (
  text: string,
  params?: readonly OnlineMigrationParam[],
) => Promise<unknown[]>;

const query: Query = async (text, params = []) =>
  (await client.query(text, [...params])).rows;

const idOf = (rank: number) =>
  `00000000-0000-4000-8000-${rank.toString(16).padStart(12, "0")}`;

/** Few keys, so one key's rows run past a window; some rows have none. */
const keyArbitrary = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom("a", "b") },
  { weight: 2, arbitrary: fc.constantFrom("", "B", "ž", "10", "9") },
  {
    weight: 2,
    arbitrary: fc
      .string({ unit: "grapheme", maxLength: 6 })
      .filter((key) => !key.includes("\0")),
  },
  { weight: 3, arbitrary: fc.constant(null) },
);

/** A row: where its id sorts is drawn apart from its key. */
const rowArbitrary = fc.record({
  rank: fc.nat({ max: 0xff_ff }),
  key: keyArbitrary,
  listed: fc.oneof(
    { weight: 8, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  owed: fc.oneof(
    { weight: 4, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
});
type FixtureRow = {
  rank: number;
  key: string | null;
  listed: boolean;
  owed: boolean;
};
const rowsArbitrary = fc.uniqueArray(rowArbitrary, {
  maxLength: 24,
  size: "max",
  selector: ({ rank }) => rank,
});
const sizeArbitrary = fc.integer({ min: 1, max: 4 });

const insertRow = async ({ rank, key, listed, owed }: FixtureRow) => {
  await query(
    `INSERT INTO ${RELATION} (id, key, listed, owed) VALUES ($1, $2, $3::text::boolean, $4::text::boolean)`,
    [idOf(rank), key, String(listed), String(owed)],
  );
};

const store = async (rows: readonly FixtureRow[]) => {
  await client.exec(
    `TRUNCATE ${RELATION}; TRUNCATE public.keyed_walk_held; TRUNCATE public.database_backfill_states`,
  );
  for (const row of rows) {
    // db-await-in-loop: at most 24 fixture rows, in one session
    await insertRow(row);
  }
};

const WritesRow = v.object({ id: v.string(), writes: v.number() });

/** How often each stored row was written. */
const writesById = async (): Promise<Record<string, number>> =>
  Object.fromEntries(
    (await query(`SELECT id::text AS id, writes FROM ${RELATION}`)).map(
      (row) => {
        const { id, writes } = v.parse(WritesRow, row);
        return [id, writes];
      },
    ),
  );

const isOwed = ({ listed, owed }: FixtureRow) => listed && owed;

/** Each owed row once, and every other row never. */
const oncePerOwedRow = (rows: readonly FixtureRow[]) =>
  Object.fromEntries(rows.map((row) => [idOf(row.rank), isOwed(row) ? 1 : 0]));

/**
 * Every step of a walk to its end, each from nothing but the cursor the one
 * before saved, so each window is also a stop and a resume.
 */
const walkToEnd = async ({
  target,
  sizes,
  rows,
  run,
}: {
  target: PendingRowWalkTarget;
  sizes: readonly number[];
  rows: readonly FixtureRow[];
  run: Query;
}) => {
  let cursor: string | null = null;
  // Each window reads a row or is one of the few empty ones that end a walk.
  const most = 2 * rows.length + 4;
  for (let at = 0; at < most; at += 1) {
    // db-await-in-loop: each step starts at the cursor of the one before
    const step = await pendingRowWalkStep({
      tx: {
        query: async (text, params = []) =>
          (await run(text, params)).map((row) =>
            v.parse(v.record(v.string(), v.unknown()), row),
          ),
      },
      size: sizes[at % sizes.length] ?? panic("A walk has a window size"),
      cursor,
      owed: pendingRowsSql(target),
      target,
    });
    if (step.done) {
      return;
    }
    cursor = step.cursor;
  }
  panic("The walk did not end");
};

/** The longest run of one key among the rows the index holds. */
const longestKeyRun = (rows: readonly FixtureRow[]) => {
  const runs = new Map<string | null, number>();
  for (const { key, listed } of rows) {
    if (listed) {
      runs.set(key, (runs.get(key) ?? 0) + 1);
    }
  }
  return Math.max(0, ...runs.values());
};

/** The walk over fixed rows, its statements run by `run`. */
const writesEveryOwedRowOnce = (
  run: Query,
  observe: (rows: readonly FixtureRow[], sizes: readonly number[]) => void,
) =>
  fc.asyncProperty(
    rowsArbitrary,
    fc.array(sizeArbitrary, { minLength: 1, maxLength: 5 }),
    async (rows, sizes) => {
      observe(rows, sizes);
      await store(rows);
      await walkToEnd({ target: COUNTING, sizes, rows, run });
      expect(await writesById()).toEqual(oncePerOwedRow(rows));
    },
  );

// timeout: 60 drawn tables, each stored and walked window by window on PGlite.
test(
  "a keyed walk writes every owed row exactly once, whatever the keys and windows",
  async () => {
    let runsPastWindow = 0;
    let withNullKeys = 0;
    await assertProperty(
      "a keyed walk writes every owed row exactly once, whatever the keys and windows",
      writesEveryOwedRowOnce(query, (rows, sizes) => {
        runsPastWindow += longestKeyRun(rows) > Math.max(...sizes) ? 1 : 0;
        withNullKeys += rows.some(({ key, listed }) => listed && key === null)
          ? 1
          : 0;
      }),
      { numRuns: NUM_RUNS },
    );
    expect(runsPastWindow).toBeGreaterThan(0);
    expect(withNullKeys).toBeGreaterThan(0);
  },
  TIMEOUT_MS,
);

// timeout: drawn tables walked on PGlite until one fails, then shrunk.
test(
  "the same property refuses a cursor that resumes after the id alone",
  async () => {
    const keyedBound = `(${PICK.key}, id) > ($3::text, $2::uuid)`;
    let rewritten = 0;
    const idOnly: Query = async (text, params) => {
      if (!text.includes(keyedBound)) {
        return await query(text, params);
      }
      rewritten += 1;
      return await query(
        text.replaceAll(
          keyedBound,
          () => "(id > $2::uuid AND $3::text IS NOT NULL)",
        ),
        params,
      );
    };
    const details = await fc.check(
      writesEveryOwedRowOnce(idOnly, () => undefined),
      propertyConfig({ numRuns: NUM_RUNS, verbose: false }),
    );
    expect(rewritten).toBeGreaterThan(0);
    expect(details.failed).toBe(true);
    expect(details.counterexample).not.toBeNull();
  },
  TIMEOUT_MS,
);

// timeout: 60 drawn tables, each walked twice window by window on PGlite.
test(
  "rows a writer holds are passed over and written once the pass waits for them",
  async () => {
    let passedOver = 0;
    let modelled = 0;
    // A held row reads owed in the window and is not picked, as under SKIP
    // LOCKED; the waiting walk's lock has no such clause and takes it.
    const besideHolder: Query = async (text, params) =>
      await query(
        text.replace(/ORDER BY id\s+FOR NO KEY UPDATE SKIP LOCKED/u, () => {
          modelled += 1;
          return "AND id NOT IN (SELECT held.row_id FROM public.keyed_walk_held AS held) ORDER BY id";
        }),
        params,
      );
    await assertProperty(
      "rows a writer holds are passed over and written once the pass waits for them",
      fc.asyncProperty(
        rowsArbitrary,
        fc.infiniteStream(fc.boolean()),
        fc.array(sizeArbitrary, { minLength: 1, maxLength: 5 }),
        async (rows, held, sizes) => {
          await store(rows);
          const holds = rows.filter(
            (row) => held.next().value === true && isOwed(row),
          );
          passedOver += holds.length;
          for (const { rank } of holds) {
            // db-await-in-loop: at most 24 held rows, in one session
            await query("INSERT INTO public.keyed_walk_held VALUES ($1)", [
              idOf(rank),
            ]);
          }
          await walkToEnd({ target: SETTLING, sizes, rows, run: besideHolder });
          expect(await writesById()).toEqual(oncePerOwedRow(rows));
        },
      ),
      { numRuns: NUM_RUNS },
    );
    expect(passedOver).toBeGreaterThan(0);
    expect(modelled).toBeGreaterThan(0);
  },
  TIMEOUT_MS,
);

const connection: OnlineMigrationConnection = {
  query: async (text, params = []) =>
    (await client.query(text, [...params])).rows,
  execute: async (text, params = []) => {
    await client.query(text, [...params]);
  },
  release: () => undefined,
};

const SavedPlace = v.object({
  bound: v.nullable(
    v.object({ key: v.nullable(v.string()), id: v.nullable(v.string()) }),
  ),
});

/**
 * Whether the walk has gone past a row of `key` and `rank`, by the cursor it
 * saved: PostgreSQL compares the keys, and a row with no key comes last.
 */
const isBehindCursor = async (
  key: string | null,
  rank: number,
): Promise<boolean> => {
  const [saved] = await query(
    "SELECT cursor::jsonb -> 'bound' AS bound FROM public.database_backfill_states WHERE name = $1",
    [pendingRowWalkCheckpointName(REPAIR)],
  );
  if (saved === undefined) {
    return false;
  }
  const { bound } = v.parse(SavedPlace, saved);
  if (bound === null) {
    return false;
  }
  if (bound.key === null || key === null) {
    return (
      bound.key === null &&
      (key !== null || (bound.id !== null && idOf(rank) <= bound.id))
    );
  }
  const [compared] = await query(
    "SELECT ($1::text, $2::uuid) <= ($3::text, $4::uuid) AS behind",
    [
      key,
      idOf(rank),
      bound.key,
      bound.id ?? panic("A keyed bound names its row"),
    ],
  );
  return v.parse(v.object({ behind: v.boolean() }), compared).behind;
};

/** What happens before a window: a row arrives, moves, or the run stops. */
const eventArbitrary = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ type: "none" } as const) },
  { weight: 2, arbitrary: fc.constant({ type: "stop" } as const) },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("arrive" as const),
      // Ranks apart from the stored rows', on both sides of them.
      rank: fc.oneof(
        fc.integer({ min: 0x1_00_00, max: 0x1_ff_ff }),
        fc.integer({ min: 0x2_00_00, max: 0x2_ff_ff }),
      ),
      key: keyArbitrary,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("move" as const),
      at: fc.nat({ max: 23 }),
      key: keyArbitrary,
    }),
  },
);

// timeout: 60 drawn tables, each repaired over several stopped runs on PGlite.
test(
  "rows that arrive or move during the walk are written once, by the running pass ahead of the cursor and by the next behind it",
  async () => {
    const seen = { ahead: 0, behind: 0, stopped: 0 };
    await assertProperty(
      "rows that arrive or move during the walk are written once, by the running pass ahead of the cursor and by the next behind it",
      fc.asyncProperty(
        rowsArbitrary,
        sizeArbitrary,
        fc.array(eventArbitrary, { maxLength: 16 }),
        async (stored, batchSize, events) => {
          const rows = stored.map((row) => ({
            ...row,
            rank: row.rank + 0x1_80_00,
          }));
          await store(rows);
          const owed = new Set(
            rows.filter(isOwed).map(({ rank }) => idOf(rank)),
          );
          /** Owed rows the running pass has gone past without writing. */
          const behind = new Set<string>();
          const place = async (rank: number, key: string | null) => {
            const id = idOf(rank);
            if (await isBehindCursor(key, rank)) {
              behind.add(id);
              seen.behind += 1;
            } else {
              behind.delete(id);
              seen.ahead += 1;
            }
          };
          const pending = [...events];
          const readVerdict = async (): Promise<Verdict> => {
            const event = pending.shift();
            switch (event?.type) {
              case undefined:
              case "none":
                return NORMAL;
              case "stop":
                seen.stopped += 1;
                return STOP;
              case "arrive": {
                const id = idOf(event.rank);
                if (Object.hasOwn(await writesById(), id)) {
                  return NORMAL;
                }
                await insertRow({ ...event, listed: true, owed: true });
                owed.add(id);
                await place(event.rank, event.key);
                return NORMAL;
              }
              case "move": {
                const row = rows[event.at];
                if (row === undefined) {
                  return NORMAL;
                }
                await query(`UPDATE ${RELATION} SET key = $2 WHERE id = $1`, [
                  idOf(row.rank),
                  event.key,
                ]);
                if (isOwed(row) && (await writesById())[idOf(row.rank)] === 0) {
                  await place(row.rank, event.key);
                }
                return NORMAL;
              }
              default:
                event satisfies never;
                return panic("Unknown walk event");
            }
          };
          let runs = 0;
          const repairNow = () => {
            runs += 1;
            const offset = runs * LATER;
            return createPendingRowBackfill(
              {
                name: REPAIR,
                introducedBy: "20261215000000_keyed_walk_fixture",
                tableName: TABLE,
                reason: "fixture rows await their write",
                batchSize,
                walk: {
                  pick: PICK,
                  set: SETTLING.set,
                  probe: (predicate) =>
                    `SELECT 1 FROM ${RELATION} WHERE ${predicate} ORDER BY ${PICK.key}, id LIMIT 1`,
                },
              },
              {
                readVerdict,
                clock: () => testClock.now() + offset,
                sleep: async () => {},
                log: () => undefined,
              },
            );
          };
          /** Runs until a pass ends, resuming after every stop. */
          const runPass = async (): Promise<void> => {
            const run = await Result.tryPromise({
              try: async () => await repairNow().repair(connection),
              catch: (cause: unknown) => cause,
            });
            if (run.isOk()) {
              return;
            }
            if (!(run.error instanceof BackfillHeldError)) {
              throw run.error;
            }
            // A stopped pass reads pending, whatever its rows show.
            expect(await repairNow().readCompletion(connection)).toMatchObject({
              type: "pending",
            });
            await runPass();
          };
          const completionOf = async () =>
            (await repairNow().readCompletion(connection)).type;
          const expected = () =>
            Object.fromEntries(
              [...owed].map((id) => [id, behind.has(id) ? 0 : 1]),
            );
          const written = async () => {
            const writes = await writesById();
            return Object.fromEntries([...owed].map((id) => [id, writes[id]]));
          };

          await runPass();
          // The pass wrote every owed row but those that came up behind it,
          // and with one of those left the repair is not complete.
          expect(await written()).toEqual(expected());
          expect((await completionOf()) === "complete").toBe(behind.size === 0);

          // Nothing arrives any more: one pass writes what was left behind.
          pending.length = 0;
          behind.clear();
          await runPass();
          expect(await written()).toEqual(expected());
          expect(await completionOf()).toBe("complete");
        },
      ),
      { numRuns: NUM_RUNS },
    );
    expect(seen.ahead).toBeGreaterThan(0);
    expect(seen.behind).toBeGreaterThan(0);
    expect(seen.stopped).toBeGreaterThan(0);
  },
  TIMEOUT_MS,
);

const planOf = async (target: PendingRowWalkTarget, cursor: string | null) => {
  const { text, params } = pendingRowWalkStatement({
    target,
    owed: pendingRowsSql(target),
    size: 2,
    cursor,
  });
  // The fixture is a few rows, which the planner would rather sort: without
  // a sort, only an index in the walk's order can serve it.
  await client.exec(
    "SET enable_seqscan = off; SET enable_bitmapscan = off; SET enable_sort = off",
  );
  try {
    return (await query(`EXPLAIN ${text}`, params))
      .map((row) => v.parse(v.object({ "QUERY PLAN": v.string() }), row))
      .map((row) => row["QUERY PLAN"])
      .join("\n");
  } finally {
    await client.exec(
      "RESET enable_seqscan; RESET enable_bitmapscan; RESET enable_sort",
    );
  }
};

test("the index serves the window whatever the order its predicate is stated in", async () => {
  const rows = ["b", "a", null, "a"].map((key, rank) => ({
    rank,
    key,
    listed: true,
    owed: true,
  }));
  const reordered = {
    ...COUNTING,
    pick: { ...PICK, indexed: "NOT retired AND listed" },
  } as const satisfies PendingRowWalkTarget;
  const cursor = JSON.stringify({
    mode: "pass",
    bound: { key: "a", id: idOf(1) },
    from: false,
    passed: null,
  });
  for (const target of [COUNTING, reordered]) {
    // db-await-in-loop: each statement of the predicate walks fresh rows
    await store(rows);
    expect(await planOf(target, null)).toContain(
      `Index Scan using ${PICK.pageIndex}`,
    );
    // The bound is the index's own condition, not a filter over it.
    expect(await planOf(target, cursor)).toMatch(
      /Index Scan using keyed_walk_rows_key_id_idx[^\n]*\n\s*Index Cond: \(ROW\(key, id\) > ROW\(/u,
    );
    await walkToEnd({ target, sizes: [2], rows, run: query });
    expect(await writesById()).toEqual(oncePerOwedRow(rows));
  }
});

test("the pending predicate may name the walked row's id unqualified", async () => {
  const rows = [1, 2, 3].map((rank) => ({
    rank,
    key: "a",
    listed: true,
    owed: true,
  }));
  await store(rows);
  await query("INSERT INTO public.keyed_walk_held VALUES ($1)", [idOf(2)]);
  // The subquery's table has no `id`, so the name is the walked row's.
  const correlated = {
    ...COUNTING,
    pick: {
      ...PICK,
      extra:
        "EXISTS (SELECT 1 FROM public.keyed_walk_held AS held WHERE held.row_id = id)",
    },
  } as const satisfies PendingRowWalkTarget;
  const { text, params } = pendingRowWalkStatement({
    target: correlated,
    owed: pendingRowsSql(correlated),
    size: 10,
    cursor: null,
  });
  // Joining the picked rows brings a second id into the predicate's scope.
  const subquery = "WHERE walked.id IN (SELECT id FROM pending_picked)";
  expect(text).toContain(subquery);
  const joined = text.replace(
    subquery,
    () => "FROM pending_picked WHERE walked.id = pending_picked.id",
  );
  expect(await rejectionOf(query(joined, params))).toMatchObject({
    message: 'column reference "id" is ambiguous',
  });

  await walkToEnd({ target: correlated, sizes: [10], rows, run: query });
  expect(await writesById()).toEqual({
    [idOf(1)]: 0,
    [idOf(2)]: 1,
    [idOf(3)]: 0,
  });
});
