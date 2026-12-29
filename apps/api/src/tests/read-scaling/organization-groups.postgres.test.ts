import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { withGatedTestClients } from "@/api/tests/gated-test-database";

import { readScalingViolations, writeScalingViolations } from "./measurement";
import { seedMemberBillingScaling } from "./member-billing-access";
import { organizationGroupScalingScenarios } from "./organization-groups";
import {
  seedSkillAccessScaling,
  skillAccessScalingScenarios,
} from "./skill-access";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "organization group and skill access scaling",
  () => {
    test("group and grant operations keep round trips and bytes per row bounded at 10 and 200 groups and skills", async () => {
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
          const small = await seedSkillAccessScaling(first, 10);
          const large = await seedSkillAccessScaling(second, 200);
          for (const scenario of [
            ...organizationGroupScalingScenarios,
            ...skillAccessScalingScenarios,
          ]) {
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
