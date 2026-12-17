import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { withGatedTestClients } from "@/api/tests/gated-test-database";

import { readScalingViolations, writeScalingViolations } from "./measurement";
import { seedMemberBillingScaling } from "./member-billing-access";
import {
  organizationGroupScalingScenarios,
  seedGroupScaling,
} from "./organization-groups";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "organization group scaling",
  () => {
    test("group operations keep round trips and bytes per row bounded at 10 and 200 groups", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const fixtures = [];
        try {
          const first = await seedMemberBillingScaling(db, 10);
          fixtures.push(first);
          const second = await seedMemberBillingScaling(db, 200);
          fixtures.push(second);
          const small = await seedGroupScaling(first, 10);
          const large = await seedGroupScaling(second, 200);
          for (const scenario of organizationGroupScalingScenarios) {
            const at10 = await scenario.measure(small);
            const at200 = await scenario.measure(large);
            expect(at10.statements, scenario.name).toBeGreaterThan(0);
            const violations =
              scenario.definition.config.effect === "write"
                ? writeScalingViolations
                : readScalingViolations;
            expect(
              violations({ small: at10, large: at200 }),
              scenario.name,
            ).toEqual([]);
          }
        } finally {
          for (const fixture of fixtures) {
            await fixture.cleanup();
          }
        }
      });
    });
  },
);
