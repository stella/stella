import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { apiRoutes } from "@/api/api-routes";
import { clipboardPinEnvelopes } from "@/api/db/schema";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createScalingTempTables } from "@/api/tests/read-scaling/entity-fixture";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import { pinSyncScalingScenario } from "@/api/tests/read-scaling/pin-sync";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "clipboard pin sync scaling",
  () => {
    test("the mounted read stays bounded as colleagues publish envelopes", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      const scenario = pinSyncScalingScenario;
      expect(
        apiRoutes.filter(
          ({ definition }) => definition === scenario.definition,
        ),
      ).toHaveLength(1);
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        // Each size owns a separate session-local table, dropped on close.
        const measureAt = async (size: number) => {
          const { db } = openClient({ max: 1 });
          await createScalingTempTables(db, [clipboardPinEnvelopes]);
          return await scenario.measure(db, size);
        };
        const at10 = await measureAt(10);
        const at200 = await measureAt(200);
        console.info(
          "handler-scaling",
          JSON.stringify({ name: scenario.name, at10, at200 }),
        );
        expect(at10.statements).toBeGreaterThan(0);
        expect(at10.transactionRoundTrips).toBeGreaterThan(0);
        expect(
          readScalingViolations({
            small: at10,
            large: at200,
            budget: { maxStatements: 3, maxTransactionRoundTrips: 2 },
          }),
        ).toEqual([]);
      });
    });
  },
);
