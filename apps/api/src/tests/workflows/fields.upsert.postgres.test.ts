import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import {
  auditLogs,
  entities,
  entityVersions,
  fields,
  properties,
} from "@/api/db/schema";
import upsertField from "@/api/handlers/fields/upsert";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  upsertField,
  "two people changing one cell's options at the same time keep both changes",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, workspaceId, actorUserId, context, pending }) => {
        const tags = (...value: string[]) =>
          ({ version: 1, type: "multi-select", value }) as const;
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
          name: "Tags",
          content: {
            version: 1,
            type: "multi-select",
            fallback: null,
            options: [
              { value: "Draft", color: "gray" },
              { value: "Review", color: "amber" },
              { value: "Urgent", color: "red" },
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
          content: tags("Draft"),
        });

        type Context = Parameters<typeof upsertField.handler>[0];
        const input = (
          content: Context["body"]["content"],
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Context>({
            ...context(
              "owner",
              compete,
              new Request(`https://example.test/v1/fields/${workspaceId}`, {
                method: "POST",
              }),
            ),
            workspaceId,
            params: { workspaceId },
            route: "/v1/fields/:workspaceId",
            body: { entityId, propertyId, content, expectedFieldId },
          });
        const add = (option: string) => ({
          version: 1 as const,
          type: "multi-select-change" as const,
          added: [option],
          removed: [],
        });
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
          before: { cells: [{ content: tags("Draft") }], events: [] },
          refused: input({ version: 1, type: "text", value: "Review" }),
          refusal: {
            code: 400,
            response: { message: "Property content type mismatch" },
          },
          retry: input(
            add("Review"),
            async () => await upsertField.handler(input(add("Urgent"))),
          ),
          success: {},
          after: {
            cells: [{ content: tags("Draft", "Review", "Urgent") }],
            events: [
              {
                ...event,
                changes: {
                  content: { old: tags("Draft"), new: tags("Draft", "Review") },
                },
              },
              {
                ...event,
                changes: {
                  content: {
                    old: tags("Draft", "Review"),
                    new: tags("Draft", "Review", "Urgent"),
                  },
                },
              },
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
