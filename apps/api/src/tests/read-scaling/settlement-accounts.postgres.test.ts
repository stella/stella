import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { apiApp } from "@/api/server";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { readScalingViolations } from "./measurement";
import {
  seedSettlementAccountScaling,
  settlementAccountScalingScenarios,
} from "./settlement-accounts";

const testState = createTestState({ file: import.meta.path, config: env });

const measureAt = async (db: GatedTestDb, size: number) => {
  const fixture = await seedSettlementAccountScaling(db, size);
  try {
    const measurements = [];
    for (const scenario of settlementAccountScalingScenarios) {
      measurements.push(await scenario.measure(fixture));
    }
    return measurements;
  } finally {
    await fixture.cleanup();
  }
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "settlement account scaling",
  () => {
    test("settlement account list keeps its database work and response size fixed at 10 and 200 accounts", async () => {
      testState.setConfig("FEATURE_TIME_BILLING", true);
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const small = await measureAt(db, 10);
        const large = await measureAt(db, 200);
        for (const [
          index,
          scenario,
        ] of settlementAccountScalingScenarios.entries()) {
          expect(
            apiApp.routes.some(
              ({ definition }) => definition === scenario.definition,
            ),
          ).toBe(true);
          const at10 = small.at(index) ?? panic(`${scenario.name}: unmeasured`);
          const at200 =
            large.at(index) ?? panic(`${scenario.name}: unmeasured`);
          console.info(
            "handler-scaling",
            JSON.stringify({ name: scenario.name, at10, at200 }),
          );
          expect(at10.rows).toBe(scenario.expectedRows);
          expect(at200.rows).toBe(scenario.expectedRows);
          expect(at10.statements).toBeGreaterThan(0);
          expect(at10.transactionRoundTrips).toBeGreaterThan(0);
          expect(
            readScalingViolations({
              small: at10,
              large: at200,
              budget: { maxStatements: 6, maxTransactionRoundTrips: 2 },
            }),
          ).toEqual([]);
        }
      });
    }, 120_000); // timeout: seeds and exercises scoped settlement account list against two real PostgreSQL populations
  },
);
