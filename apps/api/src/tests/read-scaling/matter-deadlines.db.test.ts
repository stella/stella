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
        const violations = READS.has(scenario.name)
          ? readScalingViolations({ small: at10, large: at200 })
          : writeScalingViolations({ small: at10, large: at200 });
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
