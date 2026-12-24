import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { instrumentQueryOrigins } from "@/api/lib/db-query-counter";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { testRefusalOracle } from "./refusal-oracle-suite";

let client: PGlite;

beforeAll(async () => {
  client = await createTestPglite();
});

afterAll(async () => {
  await client.close();
});

testRefusalOracle({
  buildHere: async (statement) =>
    await instrumentQueryOrigins(drizzle({ client })).execute(statement),
  commit: async (statement) =>
    await client.transaction(async (tx) => await tx.exec(statement)),
  engine: "pglite",
  file: "tests/helpers/refusal-oracle.db.test.ts",
});
