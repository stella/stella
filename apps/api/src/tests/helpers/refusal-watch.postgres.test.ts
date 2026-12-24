import { describe, expect, test } from "bun:test";

import { withGatedTestClients } from "@/api/tests/gated-test-database";

import { testRefusalWatch } from "./refusal-watch-suite";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("refusal watch (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  testRefusalWatch({
    engine: "postgres",
    withDatabase: async (run) =>
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const session = () => {
          const { sql } = openClient({ max: 1 });
          return async (statement: string) => {
            await sql.unsafe(statement);
          };
        };
        await run({ commit: session(), commitElsewhere: session() });
      }),
  });
}
