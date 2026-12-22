import { panic } from "better-result";
import { setSystemTime } from "bun:test";
import { and, eq } from "drizzle-orm";

import { REVIEW_FLAG } from "@stll/api-contract";

import { auditLogs, cellMetadata } from "@/api/db/schema";
import update from "@/api/handlers/fields/column-flag/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "verifying a column locks only the editable document's current cell and records who verified it",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        organizationId,
        userId,
        scopedDb,
        propertyIds,
        target,
        read,
        before,
      }) => {
        const propertyId = propertyIds.at(0) ?? panic("Missing review column");
        const entityVersionId = target.currentVersionId;
        const flag = REVIEW_FLAG.VERIFIED;
        const input = (id: SafeId<"property">) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/fields/${workspaceId}/metadata-batch`,
                { method: "PATCH" },
              ),
              "/v1/fields/:workspaceId/metadata-batch",
            ),
            body: { propertyId: id, flag, filters: [], set: true },
          });
        const addedAt = "2026-01-03T10:00:00.000Z";
        setSystemTime(new Date(addedAt));
        try {
          await verify({
            read: async () => ({
              documents: await read(),
              ...(await scopedDb(async (tx) => ({
                marks: await tx
                  .select({
                    entityVersionId: cellMetadata.entityVersionId,
                    propertyId: cellMetadata.propertyId,
                    metadata: cellMetadata.metadata,
                  })
                  .from(cellMetadata)
                  .where(eq(cellMetadata.workspaceId, workspaceId)),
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
                      eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.FIELD),
                    ),
                  ),
              }))),
            }),
            before: { documents: before, marks: [], events: [] },
            refused: input(createSafeId<"property">()),
            refusal: {
              code: 404,
              response: { message: "Property not found in workspace" },
            },
            retry: input(propertyId),
            success: { success: true, updatedCount: 1, addedAt },
            after: {
              documents: before,
              marks: [
                {
                  entityVersionId,
                  propertyId,
                  metadata: {
                    version: 1,
                    manualFlags: [flag],
                    flagProvenance: { [flag]: { addedBy: userId, addedAt } },
                    locked: true,
                    lockProvenance: {
                      lockedBy: userId,
                      lockedAt: addedAt,
                      reason: "explicit",
                    },
                  },
                },
              ],
              events: [
                {
                  action: AUDIT_ACTION.UPDATE,
                  resourceId: `${entityVersionId}:${propertyId}`,
                  userId,
                },
              ],
            },
          });
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
