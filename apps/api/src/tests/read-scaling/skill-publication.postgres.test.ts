import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { apiApp } from "@/api/server";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";
import { skillPublicationScalingScenarios } from "@/api/tests/read-scaling/skill-publication";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "skill publication scaling",
  () => {
    test("a draft of 200 files takes the statements of one of 10", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const small = await seedSkillExportScaling(db, 10);
        try {
          const large = await seedSkillExportScaling(db, 200);
          try {
            for (const scenario of skillPublicationScalingScenarios) {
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
              expect(at10.statements).toBeGreaterThan(0);
              expect(
                readScalingViolations({
                  small: at10,
                  large: at200,
                  budget: scenario.budget,
                }),
              ).toEqual([]);
            }
          } finally {
            await large.cleanup();
          }
        } finally {
          await small.cleanup();
        }
      });
    });
  },
);
