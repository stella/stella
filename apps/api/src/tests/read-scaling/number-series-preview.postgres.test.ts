import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { withGatedTestClients } from "@/api/tests/gated-test-database";

import { readScalingViolations } from "./measurement";
import { seedMemberBillingScaling } from "./member-billing-access";
import {
  numberSeriesPreviewScalingScenario,
  seedNumberSeriesPreviewScaling,
} from "./number-series-preview";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "number series preview scaling",
  () => {
    test("a preview asks the same questions for 10 and 200 sellers", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const fixtures = [];
        try {
          const first = await seedMemberBillingScaling(db, 1);
          fixtures.push(first);
          const second = await seedMemberBillingScaling(db, 1);
          fixtures.push(second);
          const { measure } = numberSeriesPreviewScalingScenario;
          const small = await measure(
            await seedNumberSeriesPreviewScaling(first, 10),
          );
          const large = await measure(
            await seedNumberSeriesPreviewScaling(second, 200),
          );
          expect(small.statements).toBeGreaterThan(0);
          expect(
            readScalingViolations({
              small,
              large,
              budget: { maxStatements: 9, maxTransactionRoundTrips: 4 },
            }),
          ).toEqual([]);
        } finally {
          for (const fixture of fixtures) {
            await fixture.cleanup();
          }
        }
      });
    });
  },
);
