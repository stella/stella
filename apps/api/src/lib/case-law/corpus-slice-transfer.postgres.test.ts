/**
 * The export through the door its script opens, on a real Postgres: the
 * isolation level has to be set before the schema lane's own query, which
 * only the server can refuse.
 */
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { exportCorpusSliceFromDatabase } from "@/api/lib/case-law/corpus-slice-transfer-execution";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { executedRows } from "@/api/lib/db/executed-rows";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("corpus slice export (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("corpus slice export (postgres)", () => {
    test("both handles of a session open their transactions at its isolation level", async () => {
      const guards = {
        laneWaitMs: 5000,
        statementTimeoutMs: 5000,
        transactionTimeoutMs: 10_000,
        idleInTransactionTimeoutMs: 5000,
        lockTimeoutMs: 1000,
      };
      for (const [isolationLevel, boundedRead] of [
        [undefined, undefined],
        ["repeatable read", undefined],
        ["repeatable read", guards],
      ] as const) {
        // db-await-in-loop: one session after the other
        const { rootDb, ingestionDb } = await openCaseLawReadOnlySession({
          reads: "interactive",
          ...(isolationLevel === undefined ? {} : { isolationLevel }),
          ...(boundedRead === undefined ? {} : { boundedRead }),
        });
        const question = sql`SHOW transaction_isolation`;
        const expected = [
          { transaction_isolation: isolationLevel ?? "read committed" },
        ];
        expect(executedRows(await rootDb.execute(question))).toEqual(expected);
        expect(
          executedRows(
            await ingestionDb(async (tx) => await tx.execute(question)),
          ),
        ).toEqual(expected);
      }
    });

    test("the export's session gives it one snapshot under the schema lane", async () => {
      const { rootDb } = await openCaseLawReadOnlySession({
        reads: { listedFor: "src/scripts/export-corpus-slice.ts" },
        isolationLevel: "repeatable read",
      });
      const written: string[] = [];
      const { manifestKey } = await exportCorpusSliceFromDatabase({
        database: rootDb,
        prefix: "round",
        // Before every decision a test database holds.
        asOf: new Date("1800-01-01T00:00:00.000Z"),
        batchSize: 1,
        storage: {
          write: async (key) => {
            written.push(key);
            await Promise.resolve();
          },
          openWriter: async () =>
            await Promise.resolve({
              write: async () => await Promise.resolve(),
              close: async () => await Promise.resolve(),
            }),
        },
      });
      expect(written).toContain(manifestKey);
    });
  });
}
