import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { apiRoutes } from "@/api/api-routes";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  myLawSuggestionsScalingScenario as scenario,
  seedMyLawSuggestionsScaling,
} from "@/api/tests/read-scaling/my-law-suggestions";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "own law suggestions answer scaling",
  () => {
    test("the mounted read costs the same however many colleagues agreed", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        expect(
          apiRoutes.filter(
            ({ definition }) => definition === scenario.definition,
          ),
        ).toHaveLength(1);
        const fixtures = [];
        try {
          const small = await seedMyLawSuggestionsScaling(db, 10);
          fixtures.push(small);
          const large = await seedMyLawSuggestionsScaling(db, 200);
          fixtures.push(large);
          const at10 = await scenario.measure(small);
          const at200 = await scenario.measure(large);
          expect(at10.statements).toBeGreaterThan(0);
          expect(at10.transactionRoundTrips).toBeGreaterThan(0);
          expect(
            readScalingViolations({
              small: at10,
              large: at200,
              // One optional feature read, one RLS setup, then the answer, the
              // organization's policy and the member's own agents setting.
              budget: { maxStatements: 5, maxTransactionRoundTrips: 2 },
            }),
          ).toEqual([]);
        } finally {
          for (const fixture of fixtures) {
            // db-await-in-loop: two fixtures are removed one after the other
            await fixture.cleanup();
          }
        }
      });
    });
  },
);
