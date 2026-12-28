import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { user } from "@/api/db/auth-schema";
import { clauses, workspaces } from "@/api/db/schema";
import { captureSeededRows } from "@/api/tests/helpers/seeded-rows";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
const ids = createTestIds();
let restore: () => Promise<void>;

beforeAll(async () => {
  testDb = await getTestDb();
  await setupRlsTestData(testDb, ids);
  await testDb.$client.exec(
    `CREATE TABLE seeded_rows_keyless (note text);
     INSERT INTO seeded_rows_keyless VALUES ('equal'), ('equal')`,
  );
  restore = await captureSeededRows(testDb);
});

afterAll(async () => {
  await testDb.$client.exec("DROP TABLE seeded_rows_keyless");
  await releaseTestDb();
});

/** Every public table's rows as one digest per table. */
const rowDigests = async () => {
  const { rows: tables } = await testDb.$client.query<{ name: string }>(
    `SELECT relname AS name FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
     ORDER BY name`,
  );
  const digests: Record<string, string> = {};
  for (const { name } of tables) {
    const { rows } = await testDb.$client.query<{ digest: string }>(
      `SELECT count(*) || ':' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest
       FROM "${name}" t`,
    );
    digests[name] = rows[0]?.digest ?? "";
  }
  return digests;
};

const sequencePositions = async () => {
  const { rows } = await testDb.$client.query<{
    name: string;
    position: string | null;
  }>(
    `SELECT sequencename AS name, last_value::text AS position FROM pg_sequences
     WHERE schemaname = 'public' ORDER BY name`,
  );
  return rows;
};

test("restores equal rows of a table without a primary key", async () => {
  const noteCount = async () => {
    const { rows } = await testDb.$client.query<{ notes: number }>(
      "SELECT count(*)::int AS notes FROM seeded_rows_keyless",
    );
    return rows;
  };
  await testDb.$client.exec(
    `DELETE FROM seeded_rows_keyless
     WHERE ctid = (SELECT min(ctid) FROM seeded_rows_keyless)`,
  );
  expect(await noteCount()).toEqual([{ notes: 1 }]);

  await restore();

  expect(await noteCount()).toEqual([{ notes: 2 }]);
});

test("leaves a row it does not have to restore in place", async () => {
  const placeOf = async () => {
    const { rows } = await testDb.$client.query<{ place: string }>(
      `SELECT ctid::text || ':' || xmin::text AS place FROM workspaces WHERE id = $1`,
      [ids.wsB1],
    );
    return rows;
  };
  const before = await placeOf();
  expect(before).toHaveLength(1);
  await testDb
    .update(workspaces)
    .set({ name: "Renamed" })
    .where(eq(workspaces.id, ids.wsA1));

  await restore();

  expect(await placeOf()).toEqual(before);
});

test("restores where every sequence stood, used or not", async () => {
  const seeded = await sequencePositions();
  expect(seeded.length).toBeGreaterThan(0);

  for (let round = 0; round < 2; round += 1) {
    await testDb.$client.exec(
      `SELECT setval(format('%I.%I', schemaname, sequencename)::regclass,
         coalesce(last_value, start_value) + 20000)
       FROM pg_sequences WHERE schemaname = 'public'`,
    );
    expect(await sequencePositions()).not.toEqual(seeded);

    await restore();

    expect(await sequencePositions()).toEqual(seeded);
  }
});

test("restores inserted, updated, deleted and cascaded rows, every time", async () => {
  const seeded = await rowDigests();

  for (let round = 0; round < 2; round += 1) {
    await testDb.insert(user).values({
      id: "seeded-rows-user",
      name: "Added",
      email: "seeded-rows@example.test",
    });
    await testDb
      .update(workspaces)
      .set({ name: "Renamed" })
      .where(eq(workspaces.id, ids.wsA1));
    await testDb.delete(clauses).where(eq(clauses.id, ids.clauseA));
    const written = await rowDigests();
    expect(written["workspaces"]).not.toBe(seeded["workspaces"]);
    expect(written["user"]).not.toBe(seeded["user"]);
    expect(written["clauses"]).not.toBe(seeded["clauses"]);
    expect(written["clause_variants"]).not.toBe(seeded["clause_variants"]);

    await restore();

    expect(await rowDigests()).toEqual(seeded);
  }
});
