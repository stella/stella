import convertView from "@/api/handlers/views/convert";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { ViewLayout } from "@/api/lib/views-schema";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withViewConversion } from "@/api/tests/helpers/view-conversion-workflow";

testRlsWriteWorkflow(
  convertView,
  "a table turned into a board keeps its filter and sort and leaves its neighbor a table",
  async (verify, fixture) => {
    await withViewConversion(
      fixture,
      async ({ context, layout, neighbor, read, userId, view }) => {
        type Context = Parameters<typeof convertView.handler>[0];
        const input = (targetType: Context["body"]["targetType"]) =>
          createTestHandlerContext<Context>({
            ...context(),
            body: { targetType },
          });
        const unchanged = {
          code: 400,
          response: { message: "View is already this layout type" },
        };
        const board = {
          type: "kanban",
          version: 1,
          filters: layout.filters,
          sorts: layout.sorts,
          hiddenProperties: layout.hiddenProperties,
          calculations: [],
        } as const satisfies ViewLayout;
        await verify({
          read,
          before: { views: [view, neighbor], events: [] },
          refused: input("table"),
          refusal: unchanged,
          retry: () => input("kanban"),
          // The view is a board by then, so sending it again changes nothing.
          replay: unchanged,
          success: {
            version: 1,
            id: view.id,
            name: view.name,
            layout: board,
            position: view.position,
            createdAt: view.createdAt.toISOString(),
          },
          after: {
            views: [{ ...view, layout: board }, neighbor],
            events: [
              {
                userId,
                workspaceId: view.workspaceId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: view.id,
                changes: { layoutType: { old: "table", new: "kanban" } },
              },
            ],
          },
        });
      },
    );
  },
);
