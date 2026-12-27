import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { workspaceViews } from "@/api/db/schema";
import reorder from "@/api/handlers/views/reorder";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { grantedFeatureSnapshot } from "@/api/tests/helpers/feature-grants";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { orderScenario } from "@/api/tests/helpers/order-stale-write";
import { LAYOUT } from "@/api/tests/helpers/saved-view-workflow";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  reorder,
  "views/reorder compares the original order while holding the rows",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const { database, context, workspaceId } = fixture;
      const items = Array.from({ length: 6 }, (_, index) => {
        const name = `item${index}`;
        return {
          id: createSafeId<"workspaceView">(),
          position: index,
          workspaceId,
          name,
          layout: LAYOUT.files,
        };
      });
      await database.insert(workspaceViews).values(items);
      const rows = async () =>
        await database
          .select({ id: workspaceViews.id, position: workspaceViews.position })
          .from(workspaceViews)
          .where(eq(workspaceViews.workspaceId, workspaceId))
          .orderBy(workspaceViews.position);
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
                    "https://example.test/v1/views/:workspaceId/reorder",
                    { method: "POST" },
                  ),
                  "/v1/views/:workspaceId/reorder",
                ),
                featureAccessSnapshot: grantedFeatureSnapshot(fixture, []),
                params: { workspaceId },
                body: v.parse(reorder.config.body, {
                  expectedOrder,
                  viewIds: ids,
                }),
              }),
            ),
        ),
      );
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
