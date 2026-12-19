import { panic } from "better-result";
import { and, eq, isNotNull } from "drizzle-orm";

import { auditLogs, entities, entityVersions } from "@/api/db/schema";
import deleteVersion from "@/api/handlers/entities/versions/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteVersion,
  "the only version cannot be withdrawn and deleting a current version promotes its live predecessor",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        scopedDb,
        read,
        target,
        sibling,
        before,
      }) => {
        // Isolate the last-version rule from the read-only rule.
        const sole = { ...sibling, readOnly: false };
        await scopedDb(async (tx) => {
          await tx
            .update(entities)
            .set({ readOnly: false })
            .where(
              and(
                eq(entities.id, sole.id),
                eq(entities.workspaceId, workspaceId),
              ),
            );
        });
        const prior =
          [...before.versions]
            .filter(
              (row) =>
                row.entityId === target.id &&
                row.id !== target.currentVersionId,
            )
            .toSorted((left, right) => right.versionNumber - left.versionNumber)
            .at(0) ?? panic("Expected document history");
        const input = ({
          id: entityId,
          currentVersionId: versionId,
        }: typeof target) =>
          createTestHandlerContext<Parameters<typeof deleteVersion.handler>[0]>(
            {
              ...context(
                new Request(
                  `https://example.test/v1/entities/${workspaceId}/entity/${entityId}/versions/${versionId}`,
                  { method: "DELETE" },
                ),
                "/v1/entities/:workspaceId/entity/:entityId/versions/:versionId",
              ),
              params: { workspaceId, entityId, versionId },
            },
          );
        const retry = input(target);
        await verify({
          read: async () => ({
            ...(await read()),
            ...(await scopedDb(async (tx) => ({
              tombstones: await tx
                .select({
                  id: entityVersions.id,
                  actor: entityVersions.deletedBy,
                })
                .from(entityVersions)
                .where(
                  and(
                    eq(entityVersions.workspaceId, workspaceId),
                    isNotNull(entityVersions.deletedAt),
                  ),
                ),
              withdrawals: await tx
                .select({
                  action: auditLogs.action,
                  resourceId: auditLogs.resourceId,
                  userId: auditLogs.userId,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(
                      auditLogs.organizationId,
                      retry.session.activeOrganizationId,
                    ),
                    eq(auditLogs.workspaceId, workspaceId),
                    eq(
                      auditLogs.resourceType,
                      AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
                    ),
                  ),
                ),
            }))),
          }),
          before: {
            ...before,
            entities: new Set([target, sole]),
            tombstones: [],
            withdrawals: [],
          },
          refused: input(sole),
          refusal: {
            code: 400,
            response: { message: "Cannot delete the only remaining version" },
          },
          retry,
          success: { deleted: true },
          after: {
            ...before,
            entities: new Set([
              { ...target, currentVersionId: prior.id },
              sole,
            ]),
            tombstones: [{ id: target.currentVersionId, actor: userId }],
            withdrawals: [
              {
                action: AUDIT_ACTION.DELETE,
                resourceId: target.currentVersionId,
                userId,
              },
            ],
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
