import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { createTestPglite } from "../tests/pglite-test-db";
import {
  CORPUS_SCHEMA_LANE_LOCK_STATEMENTS,
  CORPUS_SCHEMA_LANE_SHARED_PG_LOCK_SQL,
  CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL,
  CORPUS_SCHEMA_LANE_UNLOCK_SQL,
  isCorpusSchemaLaneGranted,
} from "./corpus-schema-lane";

// What the lane's statements do to a session. Two sessions meeting on it is
// `corpus-schema-lane.postgres.test.ts`.

let client: PGlite;

beforeAll(async () => {
  client = await createTestPglite();
});

afterAll(async () => {
  await client.close();
});

type LaneQuery = Pick<PGlite, "query">;

const sharedHolders = async (session: LaneQuery): Promise<number> => {
  const { rows } = await session.query(
    `SELECT 1 FROM pg_locks WHERE ${CORPUS_SCHEMA_LANE_SHARED_PG_LOCK_SQL}`,
  );
  return rows.length;
};

const advisoryLocks = async (session: LaneQuery) => {
  const { rows } = await session.query<{ key: string; mode: string }>(
    `SELECT classid || '/' || objid AS key, mode
       FROM pg_locks WHERE locktype = 'advisory' ORDER BY mode`,
  );
  return rows;
};

test("a batch holds the lane shared until its transaction ends, and no longer", async () => {
  await client.transaction(async (tx) => {
    expect(await sharedHolders(tx)).toBe(0);
    expect(
      isCorpusSchemaLaneGranted(
        await tx.query(CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL),
      ),
    ).toBe(true);
    expect(await sharedHolders(tx)).toBe(1);
  });
  expect(await sharedHolders(client)).toBe(0);
});

test("a migration takes the batches' own lane exclusive, and its unlock frees it", async () => {
  await client.query(CORPUS_SCHEMA_LANE_LOCK_STATEMENTS.lock);
  const keys = await client.transaction(async (tx) => {
    await tx.query(CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL);
    return await advisoryLocks(tx);
  });
  expect(keys.map(({ mode }) => mode)).toEqual(["ExclusiveLock", "ShareLock"]);
  // One key: on two, a migration would run beside the batches it waits for.
  expect(new Set(keys.map(({ key }) => key)).size).toBe(1);
  // The migration's hold outlives a transaction and is not a batch's.
  expect((await advisoryLocks(client)).map(({ mode }) => mode)).toEqual([
    "ExclusiveLock",
  ]);
  expect(await sharedHolders(client)).toBe(0);

  await client.query(CORPUS_SCHEMA_LANE_UNLOCK_SQL);
  expect(await advisoryLocks(client)).toEqual([]);
});

test("the wait for the lane has no timeout, and the migration after it has the session's own", async () => {
  const timeouts = async () => {
    const { rows } = await client.query(
      `SELECT current_setting('statement_timeout') AS statement,
              current_setting('lock_timeout') AS lock`,
    );
    return rows;
  };
  const sessionDefaults = await timeouts();
  // The online phase leaves these behind, and a deferred run waits after it.
  await client.query("SET statement_timeout = '5s'");
  await client.query("SET lock_timeout = '1s'");

  const { lift, restore } = CORPUS_SCHEMA_LANE_LOCK_STATEMENTS;
  for (const statement of lift) {
    await client.query(statement);
  }
  expect(await timeouts()).toEqual([{ statement: "0", lock: "0" }]);

  await client.query("SET statement_timeout = '5s'");
  await client.query("SET lock_timeout = '1s'");
  for (const statement of restore) {
    await client.query(statement);
  }
  expect(await timeouts()).toEqual(sessionDefaults);
});
