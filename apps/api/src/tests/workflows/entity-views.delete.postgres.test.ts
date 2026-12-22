import remove from "@/api/handlers/entity-views/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withViewRemovalWorkflow } from "@/api/tests/helpers/view-removal-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "only one concurrent personal view removal succeeds while matter records and neighboring views survive",
  async (verify, databaseUrl) => {
    await withViewRemovalWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        actorUserId,
        target,
        sibling,
        colleague,
      }) => {
        const input = (
          role: "intern" | "owner",
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context(role, compete),
            params: { viewId: target.id },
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
            views: new Set([sibling, colleague]),
            audits: [
              {
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.VIEW,
                resourceId: target.id,
                userId: actorUserId,
              },
            ],
          },
        });
      },
      "entity-view",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
