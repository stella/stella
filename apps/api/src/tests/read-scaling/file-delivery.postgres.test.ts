import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { withGatedTestClients } from "@/api/tests/gated-test-database";

import { fileDeliveryScalingScenario } from "./file-delivery";
import { readScalingViolations } from "./measurement";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "file delivery scaling",
  () => {
    test("redeems one file delivery grant at a fixed cost as other grants grow", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const measure = async (outstandingGrants: number) =>
          await fileDeliveryScalingScenario.measure({
            outstandingGrants,
            db: openClient().db,
          });
        const small = await measure(10);
        const large = await measure(200);
        for (const measured of [small, large]) {
          expect(measured.rows).toBe(1);
          expect(measured.statements).toBeGreaterThan(0);
          expect(measured.transactionRoundTrips).toBeGreaterThan(0);
        }
        expect(large.statements).toBe(small.statements);
        expect(readScalingViolations({ small, large })).toEqual([]);
      });
    });
  },
);
