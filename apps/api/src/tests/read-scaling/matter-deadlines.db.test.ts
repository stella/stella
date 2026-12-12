import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { apiApp } from "@/api/server";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

import {
  matterDeadlineScalingScenarios,
  seedMatterDeadlineScaling,
} from "./matter-deadlines";
import { readScalingViolations, writeScalingViolations } from "./measurement";

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

const READS = new Set(["matter deadline list", "matter deadline preview"]);

const SCENARIO_BUDGETS = new Map<
  string,
  { maxStatements: number; maxTransactionRoundTrips: number }
>([
  ["matter deadline list", { maxStatements: 2, maxTransactionRoundTrips: 0 }],
  [
    "matter deadline preview",
    { maxStatements: 0, maxTransactionRoundTrips: 0 },
  ],
  [
    "matter deadline proposal",
    { maxStatements: 4, maxTransactionRoundTrips: 0 },
  ],
  [
    "matter deadline confirmation",
    { maxStatements: 16, maxTransactionRoundTrips: 0 },
  ],
  [
    "matter deadline dismissal",
    { maxStatements: 3, maxTransactionRoundTrips: 0 },
  ],
]);

describe("matter deadline scaling", () => {
  test("every deadline route does fixed work at 10 and 200 deadlines on the matter", async () => {
    const small = await seedMatterDeadlineScaling(testDb, 10);
    const large = await seedMatterDeadlineScaling(testDb, 200);
    try {
      for (const scenario of matterDeadlineScalingScenarios) {
        expect(
          apiApp.routes.some(
            ({ definition }) => definition === scenario.definition,
          ),
        ).toBe(true);
        const at10 = await scenario.measure(small);
        const at200 = await scenario.measure(large);
        const budget =
          SCENARIO_BUDGETS.get(scenario.name) ??
          panic(`missing scaling budget for ${scenario.name}`);
        const violations = READS.has(scenario.name)
          ? readScalingViolations({ small: at10, large: at200, budget })
          : writeScalingViolations({ small: at10, large: at200, budget });
        expect({ scenario: scenario.name, violations }).toEqual({
          scenario: scenario.name,
          violations: [],
        });
      }
    } finally {
      await small.cleanup();
      await large.cleanup();
    }
  });
});
