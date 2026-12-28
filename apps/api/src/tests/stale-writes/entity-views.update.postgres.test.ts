import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, entityViews } from "@/api/db/schema";
import update from "@/api/handlers/entity-views/update";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LAYOUT } from "@/api/tests/helpers/saved-view-workflow";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  update,
  "a personal view edit cannot replace another edit to the same view",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database, context, organizationId, userId }) => {
        const id = createSafeId<"workspaceView">();
        await database.insert(entityViews).values({
          id,
          organizationId,
          userId,
          name: "Original",
          position: 0,
          layout: LAYOUT.table,
        });
        const read = async () =>
          (
            await database
              .select()
              .from(entityViews)
              .where(eq(entityViews.id, id))
          ).at(0) ?? panic("View disappeared");
        const countWrites = async () =>
          await database.$count(auditLogs, eq(auditLogs.resourceId, id));
        await verify({
          read: async () => ({
            row: await read(),
            writes: await countWrites(),
          }),
          countWrites,
          open: async () => (await read()).updatedAt.toISOString(),
          write: async (name, expectedUpdatedAt) =>
            await update.handler(
              createTestHandlerContext<Parameters<typeof update.handler>[0]>({
                ...context(
                  new Request(`https://example.test/v1/entity-views/${id}`, {
                    method: "PATCH",
                  }),
                  "/v1/entity-views/:viewId",
                ),
                params: { viewId: id },
                body: v.parse(update.config.body, { name, expectedUpdatedAt }),
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
