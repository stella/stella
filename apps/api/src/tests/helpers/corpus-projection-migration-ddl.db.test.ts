/**
 * The projection migration replay and the test database build agree: every
 * function the replay creates without OR REPLACE is one the build left out,
 * so a new installer in `pglite-schema.ts` that installs a projection
 * function must also register it with the replay, or this fails here
 * instead of in every suite that replays the migrations.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { corpusProjectionMigrationDdl } from "@/api/tests/helpers/corpus-projection-migration-ddl";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const PLAIN_CREATE_FUNCTION =
  /(?:^|\n)\s*CREATE FUNCTION\s+(?:public\.)?"?([a-z0-9_]+)"?\s*\(/u;

let client: PGlite;

beforeAll(async () => {
  client = await createTestPglite();
});

afterAll(async () => {
  await client.close();
});

const builtFunctions = async (): Promise<Set<string>> => {
  const { rows } = await client.query<{ name: string }>(`
    SELECT p.proname AS name
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
  `);
  return new Set(rows.map(({ name }) => name));
};

test("the replay creates no function the test database build installs already", async () => {
  const built = await builtFunctions();
  const created = (await corpusProjectionMigrationDdl()).flatMap((ddl) => {
    const name = PLAIN_CREATE_FUNCTION.exec(ddl)?.[1];
    return name === undefined ? [] : [name];
  });
  expect(created.length).toBeGreaterThan(0);
  // Register a function the build installs in the replay's
  // OBJECTS_INSTALLED_BY_TEST_DATABASE_BUILD, or leave it out of the build.
  expect(created.filter((name) => built.has(name))).toEqual([]);
});

test("the whole replay applies over the test database build", async () => {
  const ddl = await corpusProjectionMigrationDdl();
  await client.exec("BEGIN");
  try {
    for (const statement of ddl) {
      // db-await-in-loop: DDL applies in migration order
      await client.exec(statement);
    }
  } finally {
    await client.exec("ROLLBACK");
  }
});
