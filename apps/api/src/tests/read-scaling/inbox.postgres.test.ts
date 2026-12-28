import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { apiRoutes } from "@/api/api-routes";
import { withInboxFirm } from "@/api/tests/helpers/inbox-firm";
import {
  inboxScalingScenarios,
  seedInboxScaling,
} from "@/api/tests/read-scaling/inbox";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";

// timeout: seeds two firms, the larger with 400 tasks one after another
setDefaultTimeout(60_000);

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "inbox scaling",
  () => {
    test("the list and its count do fixed work as the tasks grow", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      const measureAt = async (size: number) => {
        const measured = new Map<
          string,
          Awaited<ReturnType<(typeof inboxScalingScenarios)[number]["measure"]>>
        >();
        await withInboxFirm(databaseUrl, async (firm) => {
          await seedInboxScaling(firm, size);
          for (const { name, measure } of inboxScalingScenarios) {
            measured.set(name, await measure(firm));
          }
        });
        return measured;
      };
      const at10 = await measureAt(10);
      const at200 = await measureAt(200);
      for (const { name, definition } of inboxScalingScenarios) {
        expect(
          apiRoutes.filter((route) => route.definition === definition),
        ).toHaveLength(1);
        const small = at10.get(name) ?? panic(`${name} was not measured`);
        const large = at200.get(name) ?? panic(`${name} was not measured`);
        console.info(
          "handler-scaling",
          JSON.stringify({ name, at10: small, at200: large }),
        );
        expect(small.statements).toBeGreaterThan(0);
        expect(
          readScalingViolations({
            small,
            large,
            budget: { maxStatements: 8, maxTransactionRoundTrips: 6 },
          }),
        ).toEqual([]);
      }
    });
  },
);
