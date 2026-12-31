import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, entityViews } from "@/api/db/schema";
import update from "@/api/handlers/entity-views/update";
import { createSafeId } from "@/api/lib/branded-types";
import {
  VERSION_CONFLICT_ERROR_CODE,
  versionConflictMessage,
} from "@/api/lib/optimistic-concurrency";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LAYOUT } from "@/api/tests/helpers/saved-view-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "renaming a personal view keeps its layout and invalidates the opening timestamp",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database, context, organizationId, userId }) => {
        const id = createSafeId<"workspaceView">();
        const original = {
          id,
          position: 2,
          layout: LAYOUT.table,
          name: "Original",
        };
        await database
          .insert(entityViews)
          .values({ ...original, organizationId, userId });
        const stored = async () =>
          (
            await database
              .select()
              .from(entityViews)
              .where(eq(entityViews.id, id))
          ).at(0) ?? panic("Missing view");
        const opened = await stored();
        const read = async () => {
          const { id: viewId, name, layout, position } = await stored();
          return {
            view: { id: viewId, name, layout, position },
            writes: await database.$count(
              auditLogs,
              eq(auditLogs.resourceId, id),
            ),
          };
        };
        const input = (expectedUpdatedAt: string) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...context(
              new Request(`https://example.test/v1/entity-views/${id}`, {
                method: "PATCH",
              }),
              "/v1/entity-views/:viewId",
            ),
            params: { viewId: id },
            body: v.parse(update.config.body, {
              name: "Leases",
              expectedUpdatedAt,
            }),
          });
        const refusal = {
          code: 409,
          response: {
            code: VERSION_CONFLICT_ERROR_CODE,
            message: versionConflictMessage({ resource: "View" }),
          },
        };
        const renamed = { ...original, name: "Leases" };
        await verify({
          read,
          before: { view: original, writes: 0 },
          refused: input(
            new Date(opened.updatedAt.getTime() - 1).toISOString(),
          ),
          refusal,
          retry: () => input(opened.updatedAt.toISOString()),
          replay: refusal,
          storedSuccess: async () => ({
            ...renamed,
            version: 1,
            createdAt: opened.createdAt.toISOString(),
            updatedAt: (await stored()).updatedAt.toISOString(),
          }),
          after: { view: renamed, writes: 1 },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
