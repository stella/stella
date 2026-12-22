import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { auditLogs, workspaceViews } from "@/api/db/schema";
import updateView from "@/api/handlers/views/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { ViewLayout } from "@/api/lib/views-schema";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateView,
  "one person filtering a shared view while another sorts it keeps the filter and the sort",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, workspaceId, actorUserId, context, pending }) => {
        const viewId = createSafeId<"workspaceView">();
        const layout = {
          type: "filesystem",
          version: 1,
          filters: [],
          sorts: [],
          hiddenProperties: ["_kind"],
          calculations: [],
        } as const satisfies ViewLayout;
        await db.insert(workspaceViews).values({
          id: viewId,
          workspaceId,
          name: "Shared files",
          layout,
          position: 0,
        });

        type Context = Parameters<typeof updateView.handler>[0];
        const input = (
          body: Context["body"],
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Context>({
            ...context(
              "owner",
              compete,
              new Request(
                `https://example.test/v1/views/${workspaceId}/view/${viewId}`,
                { method: "POST" },
              ),
            ),
            workspaceId,
            params: { workspaceId, viewId },
            route: "/v1/views/:workspaceId/view/:viewId",
            body,
          });
        const filters = [
          {
            type: "predicate" as const,
            operand: { type: "kind" as const },
            op: "in" as const,
            value: ["document"],
          },
        ];
        const sorts = [{ propertyId: "_name", desc: true }];
        const filtered = { ...layout, filters };
        const both = { ...filtered, sorts };
        const event = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: viewId,
          userId: actorUserId,
        };

        await verify({
          read: async () => {
            await Promise.all(pending);
            return {
              views: await db
                .select({
                  name: workspaceViews.name,
                  layout: workspaceViews.layout,
                })
                .from(workspaceViews)
                .where(eq(workspaceViews.workspaceId, workspaceId)),
              events: await db
                .select({
                  action: auditLogs.action,
                  resourceId: auditLogs.resourceId,
                  userId: auditLogs.userId,
                  changes: auditLogs.changes,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.workspaceId, workspaceId),
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.VIEW),
                  ),
                )
                .orderBy(auditLogs.createdAt, auditLogs.id),
            };
          },
          before: { views: [{ name: "Shared files", layout }], events: [] },
          refused: input({ layout: { type: "table", sorts } }),
          refusal: {
            code: 400,
            response: { message: "Cannot change view type" },
          },
          retry: input(
            { layout: { type: "filesystem", filters } },
            async () =>
              await updateView.handler(
                input({ layout: { type: "filesystem", sorts } }),
              ),
          ),
          success: {},
          after: {
            views: [{ name: "Shared files", layout: both }],
            events: [
              { ...event, changes: { layout: { old: layout, new: filtered } } },
              { ...event, changes: { layout: { old: filtered, new: both } } },
            ],
          },
        });
        deepStrictEqual(await Promise.all(pending), [{}]);
      },
      "matter",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
