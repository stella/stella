import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { apiRoutes } from "@/api/api-routes";
import { billingCodes, rateEntries, rateTables } from "@/api/db/schema";
import { env } from "@/api/env";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createScalingTempTables } from "@/api/tests/read-scaling/entity-fixture";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  rateCardScalingScenarios,
  seedRateCardScaling,
} from "@/api/tests/read-scaling/rate-cards";

const testState = createTestState({ file: import.meta.path, config: env });

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "rate card scaling",
  () => {
    test("firm card, line and code reads stay bounded as clients and other firms keep cards", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        await createScalingTempTables(db, [
          rateTables,
          rateEntries,
          billingCodes,
        ]);
        const fixtures = [];
        try {
          fixtures.push(await seedRateCardScaling(db, 10));
          fixtures.push(await seedRateCardScaling(db, 200));
          const small =
            fixtures.at(0) ?? panic("Small rate card fixture required");
          const large =
            fixtures.at(1) ?? panic("Large rate card fixture required");
          testState.patchConfig({
            FEATURE_ORG_ACCESS_STATE: true,
            FEATURE_CONFIGURED_ACCESS: false,
            FEATURE_FREE_TIER: false,
          });
          for (const scenario of rateCardScalingScenarios) {
            expect(
              apiRoutes.filter(
                ({ definition }) => definition === scenario.definition,
              ),
            ).toHaveLength(1);
            const at10 = await scenario.measure(small);
            const at200 = await scenario.measure(large);
            expect(at10.statements).toBeGreaterThan(0);
            expect(
              readScalingViolations({ small: at10, large: at200 }),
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
