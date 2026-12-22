import remove from "@/api/handlers/view-templates/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withViewRemovalWorkflow } from "@/api/tests/helpers/view-removal-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "concurrent personal template removals succeed once and replay silently while the matter copy survives",
  async (verify, databaseUrl) => {
    await withViewRemovalWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        actorUserId,
        workspaceId,
        template,
        otherTemplate,
        colleagueTemplate,
      }) => {
        const input = (
          role: "intern" | "owner",
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context(role, compete),
            workspaceId,
            params: { workspaceId, templateId: template.id },
          });
        await verify({
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input(
            "owner",
            async () => await remove.handler(input("owner")),
          ),
          success: {},
          after: {
            ...before,
            templates: new Set([otherTemplate, colleagueTemplate]),
            audits: [
              {
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.VIEW_TEMPLATE,
                resourceId: template.id,
                userId: actorUserId,
              },
            ],
          },
        });
      },
      "template",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
