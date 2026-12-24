import { panic, Result } from "better-result";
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
          return {
            commit: async (statement: string) => {
              await sql.begin(async (tx) => await tx.unsafe(statement));
            },
            commitAlone: async (statement: string) => {
              await sql.unsafe(statement);
            },
            commitUnnamed: async (statement: string) => {
              await sql.unsafe(`WITH nothing AS (SELECT 1) ${statement}`);
            },
            rollBack: async (statement: string) => {
              await Result.tryPromise(
                async () =>
                  await sql.begin(async (tx) => {
                    await tx.unsafe(statement);
                    return panic("Rolls back");
                  }),
              );
            },
          };
        };
        const first = session();
        await run({ ...first, commitElsewhere: session().commit });
      }),
  });
}
