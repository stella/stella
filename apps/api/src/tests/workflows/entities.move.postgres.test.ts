import { and, eq } from "drizzle-orm";

import { auditLogs, entities } from "@/api/db/schema";
import moveEntity, {
  DESCENDANT_MOVE_MESSAGE,
} from "@/api/handlers/entities/move";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { TREE_PARENT_CYCLE_ERROR_CODE } from "@/api/lib/db/tree-parent-guard";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  moveEntity,
  "moving a folder under its grandchild is refused and retry reparents only the subtree root",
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
        const folder = (name: string, parentId: SafeId<"entity"> | null) => ({
          id: createSafeId<"entity">(),
          workspaceId,
          kind: "folder" as const,
          name,
          parentId,
        });
        const source = folder("Negotiations", null);
        const destination = folder("Executed agreements", null);
        const moving = folder("Distribution agreement", source.id);
        const child = folder("Schedules", moving.id);
        const grandchild = folder("Territories", child.id);
        const folders = [source, destination, moving, child, grandchild];
        await scopedDb(async (tx) => {
          await tx.insert(entities).values([source, destination]);
          await tx.insert(entities).values(moving);
          await tx.insert(entities).values(child);
          await tx.insert(entities).values(grandchild);
          await tx
            .update(entities)
            .set({ parentId: grandchild.id })
            .where(
              and(
                eq(entities.workspaceId, workspaceId),
                eq(entities.id, target.id),
              ),
            );
        });
        const input = (parentId: SafeId<"entity">) =>
          createTestHandlerContext<Parameters<typeof moveEntity.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/entities/${workspaceId}/move`,
                { method: "PATCH" },
              ),
              "/v1/entities/:workspaceId/move",
            ),
            body: { entityId: moving.id, parentId },
          });
        const retry = input(destination.id);
        const seeded = {
          ...before,
          entities: new Set([
            ...before.entities,
            ...folders.map(({ id, kind }) => ({
              id,
              kind,
              currentVersionId: null,
              readOnly: false,
            })),
          ]),
        };
        const parents = (parentId: SafeId<"entity">) =>
          new Set([
            ...folders.map((row) => ({
              id: row.id,
              parentId: row.id === moving.id ? parentId : row.parentId,
            })),
            { id: target.id, parentId: grandchild.id },
            { id: sibling.id, parentId: null },
          ]);
        await verify({
          read: async () => ({
            ...(await read()),
            ...(await scopedDb(async (tx) => ({
              parents: new Set(
                await tx
                  .select({ id: entities.id, parentId: entities.parentId })
                  .from(entities)
                  .where(eq(entities.workspaceId, workspaceId)),
              ),
              moves: await tx
                .select({ changes: auditLogs.changes })
                .from(auditLogs)
                .where(
                  and(
                    eq(
                      auditLogs.organizationId,
                      retry.session.activeOrganizationId,
                    ),
                    eq(auditLogs.workspaceId, workspaceId),
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
                    eq(auditLogs.resourceId, moving.id),
                    eq(auditLogs.userId, userId),
                  ),
                ),
            }))),
          }),
          before: { ...seeded, parents: parents(source.id), moves: [] },
          refused: input(grandchild.id),
          refusal: {
            code: 400,
            response: {
              code: TREE_PARENT_CYCLE_ERROR_CODE,
              message: DESCENDANT_MOVE_MESSAGE,
              retryable: false,
            },
          },
          retry,
          success: {},
          after: {
            ...seeded,
            parents: parents(destination.id),
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: moving.id, userId },
            ],
            moves: [
              {
                changes: { parentId: { old: source.id, new: destination.id } },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
