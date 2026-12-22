import deleteEntities from "@/api/handlers/entities/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteEntities,
  "a read-only selection blocks document deletion until retry removes only the writable document and its history",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        read,
        target,
        sibling,
        before,
      }) => {
        const input = (entityIds: SafeId<"entity">[]) =>
          createTestHandlerContext<
            Parameters<typeof deleteEntities.handler>[0]
          >({
            ...context(
              new Request(`https://example.test/v1/entities/${workspaceId}`, {
                method: "DELETE",
              }),
              "/v1/entities/:workspaceId",
            ),
            body: { entityIds },
          });
        await verify({
          read,
          before,
          refused: input([target.id, sibling.id]),
          refusal: { code: 409, response: { message: "Entity is read-only" } },
          retry: input([target.id]),
          success: {},
          after: {
            entities: new Set([sibling]),
            versions: new Set(
              [...before.versions].filter(
                (version) => version.entityId === sibling.id,
              ),
            ),
            fields: new Set(
              [...before.fields].filter(
                (field) => field.entityVersionId === sibling.currentVersionId,
              ),
            ),
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: target.id, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
