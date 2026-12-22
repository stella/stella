import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { auditLogs, workspaceViews } from "@/api/db/schema";
import deleteView from "@/api/handlers/views/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { buildDefaultViewRows } from "@/api/lib/views";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteView,
  "the last overview survives while a duplicate files tab can be removed",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ workspaceId, organizationId, userId, context, scopedDb }) => {
        const defaults = buildDefaultViewRows({
          workspaceId,
          filePropertyId: null,
        });
        const tab = (layout: "overview" | "filesystem") => {
          const row =
            defaults.find(({ layout: stored }) => stored.type === layout) ??
            panic("Missing required view");
          return { ...row, id: createSafeId<"workspaceView">() };
        };
        const overview = tab("overview");
        const files = tab("filesystem");
        const extra = {
          ...tab("filesystem"),
          name: "Extra files",
          position: defaults.length,
        };
        await scopedDb(async (tx) => {
          await tx.insert(workspaceViews).values([overview, files, extra]);
        });
        const input = (viewId: SafeId<"workspaceView">) =>
          createTestHandlerContext<Parameters<typeof deleteView.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/views/${workspaceId}/view/${viewId}`,
                { method: "DELETE" },
              ),
              "/v1/views/:workspaceId/view/:viewId",
            ),
            params: { workspaceId, viewId },
          });
        await verify({
          read: async () =>
            await scopedDb(async (tx) => ({
              tabs: new Set(
                await tx
                  .select({
                    id: workspaceViews.id,
                    workspaceId: workspaceViews.workspaceId,
                    layout: workspaceViews.layout,
                    name: workspaceViews.name,
                    position: workspaceViews.position,
                  })
                  .from(workspaceViews)
                  .where(eq(workspaceViews.workspaceId, workspaceId)),
              ),
              events: await tx
                .select({
                  action: auditLogs.action,
                  resourceId: auditLogs.resourceId,
                  userId: auditLogs.userId,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.organizationId, organizationId),
                    eq(auditLogs.workspaceId, workspaceId),
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.VIEW),
                  ),
                ),
            })),
          before: { tabs: new Set([overview, files, extra]), events: [] },
          refused: input(overview.id),
          refusal: {
            code: 400,
            response: { message: "Cannot delete the last overview view" },
          },
          retry: input(extra.id),
          success: {},
          after: {
            tabs: new Set([overview, files]),
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: extra.id, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
