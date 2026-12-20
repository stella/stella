import { panic } from "better-result";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { legalListColumns, properties } from "@/api/db/schema";
import createColumn from "@/api/handlers/lists/columns/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withListWrites } from "@/api/tests/helpers/list-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createColumn,
  "concurrent bindings of the same property share one column and leave its other list unchanged",
  async (verify, databaseUrl) => {
    await withListWrites(
      databaseUrl,
      async ({
        context,
        target,
        others,
        actorUserId,
        pending,
        read,
        before,
      }) => {
        const { scopedDb, workspaceId } = context("owner");
        const adjacent = others.at(0) ?? panic("Missing adjacent list");
        const propertyId = createSafeId<"property">();
        const neighbor = {
          id: createSafeId<"legalListColumn">(),
          listId: adjacent.id,
          propertyId,
          workspaceId,
          required: false,
          position: 0,
        };
        await scopedDb(async (tx) => {
          await tx.insert(properties).values({
            id: propertyId,
            workspaceId,
            name: "Assignment conditions",
            status: "fresh",
            content: { version: 1, type: "text" },
            tool: { version: 1, type: "manual-input" },
          });
          await tx.insert(legalListColumns).values(neighbor);
        });
        const readState = async () => ({
          ...(await read()),
          columns: new Set(
            await scopedDb(
              async (tx) =>
                await tx
                  .select({
                    id: legalListColumns.id,
                    listId: legalListColumns.listId,
                    propertyId: legalListColumns.propertyId,
                    workspaceId: legalListColumns.workspaceId,
                    required: legalListColumns.required,
                    position: legalListColumns.position,
                  })
                  .from(legalListColumns)
                  .where(eq(legalListColumns.workspaceId, workspaceId)),
            ),
          ),
        });
        const body = {
          listId: target.id,
          propertyId,
          position: 3,
          required: true,
        };
        const input = (
          binding: typeof body,
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof createColumn.handler>[0]>({
            ...context("owner", compete),
            request: new Request(
              `https://example.test/v1/lists/${workspaceId}/columns`,
              { method: "POST" },
            ),
            route: "/v1/lists/:workspaceId/columns",
            body: binding,
          });
        await verify({
          read: readState,
          before: { ...before, columns: new Set([neighbor]) },
          refused: input({ ...body, propertyId: createSafeId<"property">() }),
          refusal: {
            code: 404,
            response: { message: "List or property not found" },
          },
          retry: input(
            body,
            async () =>
              await createColumn.handler(
                input({ ...body, required: false, position: 1 }),
              ),
          ),
          seededIds: [neighbor.id],
          created: (id) => ({
            ...before,
            columns: new Set([neighbor, { id, workspaceId, ...body }]),
            events: [
              {
                userId: actorUserId,
                resourceId: target.id,
                action: AUDIT_ACTION.UPDATE,
                changes: null,
              },
            ],
          }),
        });
        const saved = await readState();
        const bound =
          Array.from(saved.columns).find(
            (column) => column.listId === target.id,
          ) ?? panic("Missing saved binding");
        deepStrictEqual(await Promise.all(pending), [{ id: bound.id }]);
      },
      "rename",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
