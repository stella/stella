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

beforeAll(async () => {
  testDb = await getTestDb();
  await setupRlsTestData(testDb, ids);
});

afterAll(releaseTestDb);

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

test("restores inserted, updated, deleted and cascaded rows, every time", async () => {
  const seeded = await rowDigests();
  const restore = await captureSeededRows(testDb);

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
