import { eq } from "drizzle-orm";

import {
  entities,
  legalListItemComments as comments,
  legalListItems,
  legalLists,
} from "@/api/db/schema";
import create from "@/api/handlers/lists/items/comments/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withMatterWrite } from "@/api/tests/helpers/matter-write-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "a comment belongs only to the selected item after a different list refuses it",
  async (verify, databaseUrl) => {
    await withMatterWrite(
      databaseUrl,
      async ({ context, scopedDb, listId, userId, workspaceId, audits }) => {
        const itemEntityId = createSafeId<"entity">();
        const sibling = createSafeId<"entity">();
        const otherList = createSafeId<"legalList">();
        await scopedDb(async (tx) => {
          await tx.insert(legalLists).values({
            id: otherList,
            workspaceId,
            name: "Rent schedule",
            createdBy: userId,
          });
          await tx.insert(entities).values([
            {
              id: itemEntityId,
              workspaceId,
              kind: "task",
              name: "Verify delivery",
            },
            { id: sibling, workspaceId, kind: "task", name: "Confirm rent" },
          ]);
          await tx.insert(legalListItems).values(
            [itemEntityId, sibling].map((entityId, i) => ({
              entityId,
              workspaceId,
              listId: entityId === itemEntityId ? listId : otherList,
              position: String(i),
              addedBy: userId,
            })),
          );
        });
        const body =
          "@anna@northquay.test The courier confirmed delivery on 12 May.";
        const input = (target: typeof listId) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context(),
            body: { listId: target, itemEntityId, body },
          });
        await verify({
          read: async () => ({
            rows: await scopedDb(
              async (tx) =>
                await tx
                  .select({
                    id: comments.id,
                    listId: comments.listId,
                    itemEntityId: comments.itemEntityId,
                    authorId: comments.authorId,
                    body: comments.body,
                  })
                  .from(comments)
                  .where(eq(comments.workspaceId, workspaceId)),
            ),
            events: await audits(AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM),
          }),
          before: { rows: [], events: [] },
          refused: input(otherList),
          refusal: { code: 404, response: { message: "List item not found" } },
          retry: input(listId),
          seededIds: [itemEntityId, sibling, listId, otherList],
          created: (id) => ({
            rows: [{ id, listId, itemEntityId, authorId: userId, body }],
            events: [{ id: itemEntityId, action: AUDIT_ACTION.UPDATE, userId }],
          }),
        });
      },
      "/v1/lists/:workspaceId/item-comments",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
