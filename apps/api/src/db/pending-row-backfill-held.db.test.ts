/**
 * A pending-row backfill's completion follows its own walk: a pass that
 * stopped on the way reads pending until a pass walks to its end, also when
 * the stop came after the last owed row was written (the pass held on the
 * scan proving nothing is left). The migrate run resumes such a repair and
 * never takes a hold for a finished one. Its runtime sizes batches within the
 * walk's own batch size, so what it records is what runs.
 */

import type { PGlite } from "@electric-sql/pglite";
import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { defaultConfig, type Verdict } from "@stll/db-load-gate/health";
import { createTestClock } from "@stll/test-kit";

import { isRecord } from "@/api/lib/type-guards";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { BackfillHeldError } from "./backfill-runtime";
import { createCaseLawUohsInstanceBackfill } from "./case-law-uohs-instance-backfill";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import { watchWalkedCheckpoints } from "./walked-checkpoints";

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const STOP = { kind: "stop", signals: [] } satisfies Verdict;
const FIRST = "https://uohs.gov.cz/cs/ciselniky/instance/1.html";

let client: PGlite;
// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
}, 60_000);
afterAll(async () => {
  await client.close();
});

const connectionOf = (database: PGlite): OnlineMigrationConnection => ({
  query: async (query, params = []) =>
    (await database.query(query, [...params])).rows,
  execute: async (query, params = []) => {
    await database.query(query, [...params]);
  },
  release: () => undefined,
});

/** Past any hold's back-off, so a later run is admitted. */
const LATER = 24 * 60 * 60 * 1000;
const testClock = createTestClock();

const backfill = (verdict: Verdict, offsetMs = 0) =>
  createCaseLawUohsInstanceBackfill({
    readVerdict: async () => verdict,
    clock: () => testClock.now() + offsetMs,
    sleep: async () => {},
    log: () => undefined,
    batchSize: 2,
  });

const reset = async (owed: number) => {
  await client.exec(
    `TRUNCATE database_backfill_states;
     DELETE FROM case_law_decisions;
     DELETE FROM case_law_sources;`,
  );
  await client.query(
    `INSERT INTO case_law_sources (id, adapter_key, name)
     VALUES (gen_random_uuid(), $1, 'ÚOHS')`,
    [ADAPTER_KEYS.CZ_UOHS],
  );
  for (let index = 0; index < owed; index += 1) {
    await client.query(
      `INSERT INTO case_law_decisions
         (id, source_id, country, language, court, case_number, content_hash, metadata)
       SELECT gen_random_uuid(), source.id, 'CZE', 'cs', 'ÚOHS', $1::text, md5($1::text), $2::text::jsonb
         FROM case_law_sources AS source WHERE source.adapter_key = $3`,
      [
        `owed ${index}`,
        JSON.stringify({
          instance: [FIRST],
          _stellaPartialObservation: { isListingOnly: true },
        }),
        ADAPTER_KEYS.CZ_UOHS,
      ],
    );
  }
};

const heldRepair = async (verdict: Verdict) => {
  const connection = connectionOf(client);
  const attempt = await Result.tryPromise({
    try: async () => await backfill(verdict).repair(connection),
    catch: (cause: unknown) => cause,
  });
  return attempt.isErr() ? attempt.error : attempt.value;
};

test.each([0, 3])(
  "a held pass reads pending, with %i rows owed",
  async (owed) => {
    await reset(owed);
    const connection = connectionOf(client);
    expect(await heldRepair(STOP)).toBeInstanceOf(BackfillHeldError);
    // Nothing owed is no proof the pass ended: it may have held on the scan
    // after its last write.
    expect(await backfill(NORMAL).readCompletion(connection)).toMatchObject({
      type: "pending",
    });

    // The next run walks to the end, and only then the repair is complete.
    expect(await backfill(NORMAL, LATER).repair(connection)).toEqual({
      type: "complete",
    });
    expect(await backfill(NORMAL).readCompletion(connection)).toEqual({
      type: "complete",
    });
  },
);

test("a repair never started reads its owed rows", async () => {
  await reset(0);
  const connection = connectionOf(client);
  expect(await backfill(NORMAL).readCompletion(connection)).toEqual({
    type: "complete",
  });
  await reset(1);
  expect(await backfill(NORMAL).readCompletion(connection)).toMatchObject({
    type: "incomplete",
  });
});

test("a held walk moved its checkpoint only when a batch of it was kept", async () => {
  await reset(5);
  /** One walk, held once `admitted` verdicts let it run. */
  const walk = async (admitted: number, offsetMs: number) => {
    let asked = 0;
    const repair = createCaseLawUohsInstanceBackfill({
      readVerdict: async () => {
        asked += 1;
        return asked > admitted ? STOP : NORMAL;
      },
      clock: () => testClock.now() + offsetMs,
      sleep: async () => {},
      log: () => undefined,
      batchSize: 2,
    });
    const checkpoints = await watchWalkedCheckpoints(connectionOf(client));
    // Another session's checkpoint moves meanwhile.
    await client.query(
      `INSERT INTO database_backfill_states (name, cursor, batch)
       VALUES ('another-walk', $1, '{}'::jsonb)
       ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor`,
      [`at ${String(offsetMs)}`],
    );
    const attempt = await Result.tryPromise({
      try: async () => await repair.repair(checkpoints.connection),
      catch: (cause: unknown) => cause,
    });
    expect(attempt.isErr() ? attempt.error : attempt.value).toBeInstanceOf(
      BackfillHeldError,
    );
    return await checkpoints.haveMoved();
  };
  expect(await walk(0, 0)).toBe(false);
  expect(await walk(1, LATER)).toBe(true);
  expect(await walk(0, 2 * LATER)).toBe(false);
  expect(await walk(1, 3 * LATER)).toBe(true);
});

/** A runtime decision that ran a batch: its size and the size it keeps. */
const runSizes = (record: unknown) =>
  isRecord(record) &&
  record["action"] === "run" &&
  typeof record["size"] === "number" &&
  isRecord(record["state"]) &&
  typeof record["state"]["size"] === "number"
    ? [{ size: record["size"], kept: record["state"]["size"] }]
    : [];

test("the runtime never sizes a batch past the walk's batch size", async () => {
  await reset(10);
  const runs: { size: number; kept: number }[] = [];
  let ticks = 0;
  const repair = createCaseLawUohsInstanceBackfill({
    readVerdict: async () => NORMAL,
    // Every batch measures a millisecond or so, far under its target, so the
    // controller would grow after its stable batches if the walk's size did
    // not bound it.
    clock: () => {
      ticks += 1;
      return testClock.now() + LATER + ticks;
    },
    sleep: async () => {},
    log: (record) => {
      runs.push(...runSizes(record));
    },
    batchSize: 2,
  });
  expect(await repair.repair(connectionOf(client))).toEqual({
    type: "complete",
  });
  // The fixture reaches growth: more stable batches than it waits for.
  expect(runs.length).toBeGreaterThan(defaultConfig.stableBatchesBeforeGrow);
  expect(runs.filter(({ size, kept }) => size > 2 || kept > 2)).toEqual([]);
});
