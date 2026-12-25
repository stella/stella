import { legalListSections } from "@/api/db/schema";
import updateItem from "@/api/handlers/lists/items/update";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withListItemWrite } from "@/api/tests/helpers/list-item-write-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateItem,
  "a fact moves to a section of its own list with its description after a section of another list refuses it",
  async (verify, databaseUrl) => {
    await withListItemWrite(
      databaseUrl,
      async ({
        context,
        scopedDb,
        workspaceId,
        listId,
        otherListId,
        item,
        beside,
        items,
        itemEvents,
        itemEvent,
      }) => {
        const sectionId = createSafeId<"legalListSection">();
        const elsewhere = createSafeId<"legalListSection">();
        await scopedDb(async (tx) => {
          await tx.insert(legalListSections).values([
            {
              id: sectionId,
              workspaceId,
              listId,
              name: "Payments",
              position: "a",
            },
            {
              id: elsewhere,
              workspaceId,
              listId: otherListId,
              name: "Payments",
              position: "a",
            },
          ]);
        });
        const description = "Signed by both parties";
        const input = (target: typeof sectionId) =>
          createTestHandlerContext<Parameters<typeof updateItem.handler>[0]>({
            ...context(),
            body: {
              listId,
              itemEntityId: item.entityId,
              sectionId: target,
              description,
            },
          });
        await verify({
          read: async () => ({
            items: await items(),
            events: await itemEvents(),
          }),
          before: { items: new Set([item, beside]), events: [] },
          refused: input(elsewhere),
          refusal: {
            code: 404,
            response: { message: "List item or section not found" },
          },
          retry: input(sectionId),
          success: { id: item.entityId },
          after: {
            items: new Set([{ ...item, sectionId, description }, beside]),
            events: [itemEvent],
          },
        });
      },
      "/v1/lists/:workspaceId/items",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
