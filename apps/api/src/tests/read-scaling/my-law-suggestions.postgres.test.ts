import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { createTestClock } from "@stll/test-kit";

import { apiRoutes } from "@/api/api-routes";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import {
  lawRunRow,
  readLawRun,
} from "@/api/lib/agent-skills/law-member-computers";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { explainAsStella } from "@/api/tests/explain-as-stella";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { indexedAccessPaths } from "@/api/tests/query-plans/plan-walker";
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

    test("what every page asks, whether the caller's suggestion runs, is one row by index", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const fixture = await seedMyLawSuggestionsScaling(db, 200);
        try {
          const { organizationId, safeDb, userId } = fixture;
          const member = { organizationId, userId };
          const now = new Date(createTestClock().now());
          await runWithMeasuredQueryCounter(async (counter) => {
            const run = await safeDb(
              async (tx) => await readLawRun(tx, member, now),
            );
            expect(run.unwrap()).toBe("idle");
            // The transaction's row security setup, then the row.
            expect(counter.count).toBeLessThanOrEqual(2);
            // One transaction: its begin and its end.
            expect(counter.transactions).toBe(2);
          });
          const [plan] = await explainAsStella({
            database: db,
            organizationId,
            userId,
            workspaceScope: {
              type: WORKSPACE_ACCESS_MODE.explicit,
              workspaceIds: [],
            },
            featureIds: [],
            jit: "off",
            query: lawRunRow(db, member),
          });
          // Through the key or the member's index, whichever is cheaper: the
          // caller's row is the only one touched among 200 colleagues.
          const paths = indexedAccessPaths(
            plan?.Plan ?? panic("The read has no plan"),
            "agent_skill_law_member_settings",
          );
          expect(paths).toHaveLength(1);
          expect(paths.at(0)).toMatchObject({
            actualLoops: 1,
            actualRows: 1,
            node: { "Rows Removed by Filter": 0 },
          });
        } finally {
          await fixture.cleanup();
        }
      });
    });
  },
);
