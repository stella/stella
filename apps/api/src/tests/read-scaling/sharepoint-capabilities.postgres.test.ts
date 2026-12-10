import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { apiApp } from "@/api/server";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { withScratchDatabase } from "@/api/tests/scratch-database";

import { writeScalingViolations } from "./measurement";
import { sharepointCapabilitiesScalingScenario as scenario } from "./sharepoint-capabilities";

const testState = createTestState({ file: import.meta.path, config: env });

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "SharePoint capability scaling",
  () => {
    test("delegated capability writes stay bounded as stored connections grow", async () => {
      testState.setConfig("FEATURE_SHAREPOINT", true);
      expect(
        apiApp.routes.some(
          ({ definition }) => definition === scenario.definition,
        ),
      ).toBe(true);
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      // An empty database of its own: the fixture's tables are created in
      // its public schema, as the policy's row locks name them.
      await withScratchDatabase(
        databaseUrl,
        "capability_scaling",
        async (scratchUrl) => {
          await withGatedTestClients(scratchUrl, async ({ openClient }) => {
            const { db } = openClient({ max: 1 });
            await scenario.prepare(db);
            const small = await scenario.seed(db, 10);
            const large = await scenario.seed(db, 200);
            try {
              const at10 = await scenario.measure(small);
              const at200 = await scenario.measure(large);
              expect(at10.statements).toBeGreaterThan(0);
              expect(at10.transactionRoundTrips).toBeGreaterThan(0);
              expect(
                writeScalingViolations({ small: at10, large: at200 }),
              ).toEqual([]);
            } finally {
              await small.cleanup();
              await large.cleanup();
            }
          });
        },
      );
    });
  },
);
