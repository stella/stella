import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { apiApp } from "@/api/server";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { readScalingViolations } from "./measurement";
import { memoryGetScalingScenario } from "./memory-get";

const measureAt = async (db: GatedTestDb, size: number) => {
  const fixture = await memoryGetScalingScenario.seed(db, size);
  try {
    return await memoryGetScalingScenario.measure(fixture);
  } finally {
    await fixture.cleanup();
  }
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "memory get read scaling",
  () => {
    test("reading one memory by id keeps database work and response size fixed at 10 and 200 memories", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });

        expect(
          apiApp.routes.some(
            ({ definition }) =>
              definition === memoryGetScalingScenario.definition,
          ),
        ).toBe(true);
        const at10 = await measureAt(db, 10);
        const at200 = await measureAt(db, 200);
        expect(at10.rows).toBe(1);
        expect(at200.rows).toBe(1);
        expect(at10.statements).toBeGreaterThan(0);
        expect(at10.transactionRoundTrips).toBeGreaterThan(0);
        expect(
          readScalingViolations({
            small: at10,
            large: at200,
            budget: { maxStatements: 5, maxTransactionRoundTrips: 2 },
          }),
        ).toEqual([]);
      });
    }, 120_000); // timeout: seeds and reads memory rows at two cardinalities in real PostgreSQL
  },
);
