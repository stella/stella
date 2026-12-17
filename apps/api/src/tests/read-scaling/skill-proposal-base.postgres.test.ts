import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { withGatedTestClients } from "@/api/tests/gated-test-database";

import { writeScalingViolations } from "./measurement";
import { skillProposalBaseScenario } from "./skill-proposal-base";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "proposal base update scaling",
  () => {
    test("updating a proposal has fixed work at 10 and 200 proposals", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          const small = await skillProposalBaseScenario.measure(db, 10);
          const large = await skillProposalBaseScenario.measure(db, 200);
          expect(small.statements).toBeGreaterThan(0);
          expect(small.transactionRoundTrips).toBeGreaterThan(0);
          expect(
            writeScalingViolations({
              small,
              large,
              budget: { maxStatements: 6, maxTransactionRoundTrips: 2 },
            }),
          ).toEqual([]);
        },
      );
    });
  },
);
