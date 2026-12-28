import { eq } from "drizzle-orm";

import { legalListItemReviews as reviews } from "@/api/db/schema";
import reviewItem from "@/api/handlers/lists/items/reviews/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withListItemWrite } from "@/api/tests/helpers/list-item-write-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  reviewItem,
  "a decision marks only the reviewed fact and keeps its note after a different list refuses it",
  async (verify, databaseUrl) => {
    await withListItemWrite(
      databaseUrl,
      async ({
        context,
        scopedDb,
        workspaceId,
        userId,
        listId,
        otherListId,
        item,
        beside,
        items,
        itemEvents,
        itemEvent,
      }) => {
        const decision = "changes_requested";
        const note = "The second page is missing";
        const input = (target: typeof listId) =>
          createTestHandlerContext<Parameters<typeof reviewItem.handler>[0]>({
            ...context(),
            body: {
              listId: target,
              itemEntityId: item.entityId,
              decision,
              note,
            },
          });
        await verify({
          read: async () => ({
            items: await items(),
            history: await scopedDb(
              async (tx) =>
                await tx
                  .select({
                    id: reviews.id,
                    listId: reviews.listId,
                    itemEntityId: reviews.itemEntityId,
                    decision: reviews.decision,
                    note: reviews.note,
                    reviewerId: reviews.reviewerId,
                  })
                  .from(reviews)
                  .where(eq(reviews.workspaceId, workspaceId)),
            ),
            events: await itemEvents(),
          }),
          before: { items: new Set([item, beside]), history: [], events: [] },
          refused: input(otherListId),
          refusal: { code: 404, response: { message: "List item not found" } },
          retry: input(listId),
          seededIds: [item.entityId, beside.entityId, listId, otherListId],
          created: (id) => ({
            items: new Set([{ ...item, reviewStatus: decision }, beside]),
            history: [
              {
                id,
                listId,
                itemEntityId: item.entityId,
                decision,
                note,
                reviewerId: userId,
              },
            ],
            events: [itemEvent],
          }),
        });
      },
      "/v1/lists/:workspaceId/item-reviews",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
