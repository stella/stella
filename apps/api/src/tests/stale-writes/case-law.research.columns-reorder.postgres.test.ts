import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { caseLawResearchColumns } from "@/api/db/schema";
import reorder from "@/api/handlers/case-law/research/columns-reorder";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { orderScenario } from "@/api/tests/helpers/order-stale-write";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  reorder,
  "case-law/research/columns-reorder compares the original order while holding the rows",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const { database, context, organizationId, userId } = fixture;
      const items = Array.from({ length: 6 }, (_, index) => {
        const name = `item${index}`;
        return {
          id: createSafeId<"caseLawResearchColumn">(),
          position: index + 1,
          organizationId,
          createdBy: userId,
          question: name,
          content: { version: 1 as const, type: "text" as const },
          tool: { version: 1 as const, task: "short-text" as const },
        };
      });
      await database.insert(caseLawResearchColumns).values(items);
      const rows = async () =>
        await database
          .select({
            id: caseLawResearchColumns.id,
            position: caseLawResearchColumns.position,
          })
          .from(caseLawResearchColumns)
          .where(eq(caseLawResearchColumns.organizationId, organizationId))
          .orderBy(caseLawResearchColumns.position);
      await verify(
        orderScenario(
          fixture,
          items.at(0)?.id ?? panic("No item seeded"),
          rows,
          async ({ expectedOrder, ids }) =>
            await reorder.handler(
              createTestHandlerContext<Parameters<typeof reorder.handler>[0]>({
                ...context(
                  new Request(
                    "https://example.test/v1/case/research/columns/order",
                    { method: "PUT" },
                  ),
                  "/v1/case/research/columns/order",
                ),
                body: v.parse(reorder.config.body, {
                  expectedOrder,
                  columnIds: ids,
                }),
              }),
            ),
        ),
      );
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
