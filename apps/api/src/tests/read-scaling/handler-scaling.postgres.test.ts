import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { apiApp } from "@/api/server";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  prepareEntityReadScalingTables,
  seedEntityReadScaling,
} from "@/api/tests/read-scaling/entity-fixture";
import {
  readScalingViolations,
  type ScalingAbsoluteBudget,
  writeScalingViolations,
} from "@/api/tests/read-scaling/measurement";
import { organizationCreateScalingScenario } from "@/api/tests/read-scaling/organization-create";
import { readScalingScenarios } from "@/api/tests/read-scaling/scenarios";
import { writeScalingScenarios } from "@/api/tests/read-scaling/write-scenarios";

const testState = createTestState({ file: import.meta.path, config: env });

const scenarioBudget = (scenario: {
  name: string;
  budget?: ScalingAbsoluteBudget | undefined;
}): ScalingAbsoluteBudget | undefined => scenario.budget;

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "registered handler scaling",
  () => {
    test("organization creation keeps the same work as receipt history and memberships grow", async () => {
      const small = await organizationCreateScalingScenario.measure({
        size: 10,
      });
      const large = await organizationCreateScalingScenario.measure({
        size: 200,
      });
      expect(small.rows).toBe(1);
      expect(large.rows).toBe(1);
      expect(small.statements).toBeGreaterThan(0);
      expect(small.transactionRoundTrips).toBeGreaterThan(0);
      expect(writeScalingViolations({ small, large })).toEqual([]);
    });

    test("every registered case measures production handlers at both cardinalities", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        await prepareEntityReadScalingTables(db);
        const small = await seedEntityReadScaling(db, 10);
        const large = await seedEntityReadScaling(db, 200);
        try {
          testState.setConfig("FEATURE_TIME_BILLING", true);
          for (const scenario of readScalingScenarios) {
            expect(
              apiApp.routes.some(
                ({ definition }) => definition === scenario.definition,
              ),
            ).toBe(true);
            const at10 = await scenario.measure(small);
            const at200 = await scenario.measure(large);
            console.info(
              "handler-scaling",
              JSON.stringify({ name: scenario.name, at10, at200 }),
            );
            expect(at10.rows).toBe(scenario.expectedRows);
            expect(at200.rows).toBe(scenario.expectedRows);
            expect(at10.statements).toBeGreaterThan(0);
            if ("opensNoTransaction" in scenario) {
              expect(at10.transactionRoundTrips).toBe(0);
            } else {
              expect(at10.transactionRoundTrips).toBeGreaterThan(0);
            }
            expect(
              readScalingViolations({
                small: at10,
                large: at200,
                budget: scenarioBudget(scenario),
              }),
            ).toEqual([]);
          }
        } finally {
          await small.cleanup();
          await large.cleanup();
        }
      });
    }, 120_000);

    test("every registered write pays the same round trips at both data sizes", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        for (const scenario of writeScalingScenarios) {
          expect(
            apiApp.routes.some(
              ({ definition }) => definition === scenario.definition,
            ),
          ).toBe(true);
          await scenario.prepare?.(db);
          const small = await scenario.seed(db, 10);
          const large = await scenario.seed(db, 200);
          try {
            const at10 = await scenario.measure(small);
            const at200 = await scenario.measure(large);
            console.info(
              "handler-scaling",
              JSON.stringify({ name: scenario.name, at10, at200 }),
            );
            expect(
              writeScalingViolations({ small: at10, large: at200 }),
            ).toEqual([]);
          } finally {
            await small.cleanup();
            await large.cleanup();
          }
        }
      });
    }, 120_000);
  },
);
