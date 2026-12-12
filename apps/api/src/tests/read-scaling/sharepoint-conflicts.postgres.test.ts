import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { apiRoutes } from "@/api/api-routes";
import {
  entities,
  organizationSettings,
  sharepointFileLinks,
  sharepointSyncConflicts,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createScalingTempTables } from "@/api/tests/read-scaling/entity-fixture";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  seedSharepointConflictScaling,
  sharepointConflictScalingScenario as scenario,
} from "@/api/tests/read-scaling/sharepoint-conflicts";

const testState = createTestState({ file: import.meta.path, config: env });

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "sharepoint conflict scaling",
  () => {
    test("a document's conflict list stays bounded as a matter's conflicts grow", async () => {
      testState.setConfig("FEATURE_SHAREPOINT", true);
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        await createScalingTempTables(db, [
          entities,
          organizationSettings,
          sharepointFileLinks,
          sharepointSyncConflicts,
        ]);
        const small = await seedSharepointConflictScaling(db, 10);
        const large = await seedSharepointConflictScaling(db, 200);
        try {
          expect(
            apiRoutes.filter(
              ({ definition }) => definition === scenario.definition,
            ),
          ).toHaveLength(1);
          const at10 = await scenario.measure(small);
          const at200 = await scenario.measure(large);
          expect(at10.statements).toBeGreaterThan(0);
          expect(
            readScalingViolations({
              small: at10,
              large: at200,
              budget: { maxStatements: 20, maxTransactionRoundTrips: 4 },
            }),
          ).toEqual([]);
        } finally {
          await small.cleanup();
          await large.cleanup();
        }
      });
    });
  },
);
