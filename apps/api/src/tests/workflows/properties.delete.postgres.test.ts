import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { auditLogs, properties } from "@/api/db/schema";
import deleteProperty from "@/api/handlers/properties/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteProperty,
  "deleting a custom column removes its historical values while preserving the system column",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        organizationId,
        workspaceId,
        userId,
        propertyIds,
        scopedDb,
        read,
        before,
      }) => {
        const systemId = propertyIds.at(0) ?? panic("Missing system column");
        const customId = propertyIds.at(1) ?? panic("Missing custom column");
        await scopedDb(async (tx) => {
          await tx
            .update(properties)
            .set({ system: true })
            .where(eq(properties.id, systemId));
        });
        const input = (propertyId: SafeId<"property">) =>
          createTestHandlerContext<
            Parameters<typeof deleteProperty.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/properties/${workspaceId}/property/${propertyId}`,
                {
                  method: "DELETE",
                },
              ),
              "/v1/properties/:workspaceId/property/:propertyId",
            ),
            params: { workspaceId, propertyId },
          });
        const system = { id: systemId, system: true };
        await verify({
          read: async () => ({
            ...(await read()),
            ...(await scopedDb(async (tx) => ({
              columns: new Set(
                await tx
                  .select({ id: properties.id, system: properties.system })
                  .from(properties)
                  .where(eq(properties.workspaceId, workspaceId)),
              ),
              deletions: await tx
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
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.PROPERTY),
                  ),
                ),
            }))),
          }),
          before: {
            ...before,
            columns: new Set([system, { id: customId, system: false }]),
            deletions: [],
          },
          refused: input(systemId),
          refusal: {
            code: 400,
            response: { message: "System properties cannot be deleted" },
          },
          retry: input(customId),
          success: {},
          after: {
            ...before,
            columns: new Set([system]),
            fields: new Set(
              [...before.fields].filter(
                (field) => field.propertyId !== customId,
              ),
            ),
            deletions: [
              { action: AUDIT_ACTION.DELETE, resourceId: customId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
