import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import {
  auditLogs,
  entities,
  entityVersions,
  fields,
  properties,
} from "@/api/db/schema";
import updateKanbanPlacement from "@/api/handlers/fields/kanban-placement/update";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateKanbanPlacement,
  "two moves of one card from the same reading keep only the first",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, workspaceId, actorUserId, context, pending }) => {
        const stage = (value: string) =>
          ({ version: 1, type: "single-select", value }) as const;
        const entityId = createSafeId<"entity">();
        const entityVersionId = createSafeId<"entityVersion">();
        const propertyId = createSafeId<"property">();
        await db.insert(entities).values({
          id: entityId,
          workspaceId,
          kind: "document",
          name: "Supply agreement",
        });
        await db
          .insert(entityVersions)
          .values({ id: entityVersionId, workspaceId, entityId });
        await db
          .update(entities)
          .set({ currentVersionId: entityVersionId })
          .where(eq(entities.id, entityId));
        await db.insert(properties).values({
          id: propertyId,
          workspaceId,
          name: "Stage",
          content: {
            version: 1,
            type: "single-select",
            fallback: null,
            options: [
              { value: "Draft", color: "gray" },
              { value: "Review", color: "amber" },
              { value: "Signed", color: "green" },
            ],
          },
          tool: { version: 1, type: "manual-input" },
          status: "fresh",
        });
        const expectedFieldId = createSafeId<"field">();
        await db.insert(fields).values({
          id: expectedFieldId,
          workspaceId,
          propertyId,
          entityVersionId,
          content: stage("Draft"),
        });

        type Context = Parameters<typeof updateKanbanPlacement.handler>[0];
        const input = (
          moves: Context["body"]["fields"],
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Context>({
            ...context(
              "owner",
              compete,
              new Request(
                `https://example.test/v1/fields/${workspaceId}/kanban-placement`,
                { method: "PATCH" },
              ),
            ),
            workspaceId,
            params: { workspaceId },
            route: "/v1/fields/:workspaceId/kanban-placement",
            body: {
              entityId,
              fields: moves,
              expectedUpdatedAt: new Date(0).toISOString(),
            },
          });
        const moveTo = (value: string) => [
          { propertyId, content: stage(value), expectedFieldId },
        ];
        const event = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: `${entityVersionId}:${propertyId}`,
          userId: actorUserId,
        };

        await verify({
          read: async () => {
            await Promise.all(pending);
            return {
              cells: await db
                .select({ content: fields.content })
                .from(fields)
                .where(eq(fields.workspaceId, workspaceId)),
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
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.FIELD),
                  ),
                )
                .orderBy(auditLogs.createdAt, auditLogs.id),
            };
          },
          before: { cells: [{ content: stage("Draft") }], events: [] },
          refused: input([]),
          refusal: {
            code: 400,
            response: { message: "Kanban move is empty" },
          },
          retry: input(
            moveTo("Review"),
            async () =>
              await updateKanbanPlacement.handler(input(moveTo("Signed"))),
          ),
          success: {},
          after: {
            cells: [{ content: stage("Review") }],
            events: [
              {
                ...event,
                changes: {
                  content: { old: stage("Draft"), new: stage("Review") },
                },
              },
            ],
          },
        });
        deepStrictEqual(
          (await Promise.all(pending)).map((answer) => unwrapStatus(answer)),
          [
            {
              code: 409,
              value: {
                code: "version_conflict",
                message: "The cell changed after it was read",
              },
            },
          ],
        );
      },
      "matter",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
