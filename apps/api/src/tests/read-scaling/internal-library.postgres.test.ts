import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { apiRoutes } from "@/api/api-routes";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  internalLibraryScalingScenarios,
  seedInternalLibraryScaling,
} from "@/api/tests/read-scaling/internal-library";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "internal library read scaling",
  () => {
    test("each internal library read stays bounded as stored organizations grow", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const fixtures = [];
        try {
          fixtures.push(await seedInternalLibraryScaling(db, 10));
          fixtures.push(await seedInternalLibraryScaling(db, 100));
          const small = fixtures.at(0) ?? panic("Small fixture required");
          const large = fixtures.at(1) ?? panic("Large fixture required");
          for (const scenario of internalLibraryScalingScenarios) {
            expect(
              apiRoutes.filter(
                ({ definition }) => definition === scenario.definition,
              ),
            ).toHaveLength(1);
            const at10 = await scenario.measure(small);
            const at100 = await scenario.measure(large);
            expect(at10.statements).toBeGreaterThan(0);
            expect(
              readScalingViolations({
                small: at10,
                large: at100,
                budget: {
                  maxStatements: 15,
                  maxTransactionRoundTrips: 6,
                },
              }),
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
