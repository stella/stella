import { describe, expect, test } from "bun:test";

import { openGatedTestDatabase } from "@/api/tests/gated-test-database";

import { testRefusalOracle } from "./refusal-oracle-suite";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("the watch over a test run (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("on a server", () => {
    const { cleanUp, db, sql } = openGatedTestDatabase(databaseUrl);
    const commit = async (statement: string) =>
      await sql.begin(async (tx) => await tx.unsafe(statement));
    cleanUp(async () => {
      await commit("DROP TABLE IF EXISTS public.oracle_probe");
    });
    testRefusalOracle({
      buildHere: async (statement) => await db.execute(statement),
      commit,
      engine: "postgres",
      file: "tests/helpers/refusal-oracle.postgres.test.ts",
    });
  });
}
