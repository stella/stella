import { eq } from "drizzle-orm";

import {
  legalListItemSourceDecisions as decisions,
  legalListItemSources as sources,
} from "@/api/db/schema";
import verifySource from "@/api/handlers/lists/items/sources/verification/update";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withListItemWrite } from "@/api/tests/helpers/list-item-write-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  verifySource,
  "a rejected source keeps who rejected it and leaves the fact's other source open after another fact refuses it",
  async (verify, databaseUrl) => {
    await withListItemWrite(
      databaseUrl,
      async ({
        context,
        scopedDb,
        workspaceId,
        userId,
        listId,
        target,
        item,
        beside,
        items,
        itemEvents,
        itemEvent,
      }) => {
        const cited = (quote: string) => ({
          id: createSafeId<"legalListItemSource">(),
          itemEntityId: item.entityId,
          quote,
          verificationStatus: "unverified" as const,
          verifiedBy: null,
        });
        const source = cited("Signed on Monday");
        const other = cited("Signed on Tuesday");
        await scopedDb(async (tx) => {
          await tx.insert(sources).values(
            [source, other].map((row) => ({
              ...row,
              workspaceId,
              listId,
              sourceEntityId: target.id,
              sourceEntityVersionId: target.currentVersionId,
              locator: { type: "document" as const },
              createdBy: userId,
            })),
          );
        });
        const status = "rejected";
        const input = (itemEntityId: typeof item.entityId) =>
          createTestHandlerContext<Parameters<typeof verifySource.handler>[0]>({
            ...context(),
            body: { id: source.id, listId, itemEntityId, status },
          });
        const unchanged = new Set([item, beside]);
        await verify({
          read: async () => ({
            items: await items(),
            ...(await scopedDb(async (tx) => ({
              sources: new Set(
                await tx
                  .select({
                    id: sources.id,
                    itemEntityId: sources.itemEntityId,
                    quote: sources.quote,
                    verificationStatus: sources.verificationStatus,
                    verifiedBy: sources.verifiedBy,
                  })
                  .from(sources)
                  .where(eq(sources.workspaceId, workspaceId)),
              ),
              history: await tx
                .select({
                  sourceId: decisions.sourceId,
                  decision: decisions.decision,
                  actorId: decisions.actorId,
                })
                .from(decisions)
                .where(eq(decisions.workspaceId, workspaceId)),
            }))),
            events: await itemEvents(),
          }),
          before: {
            items: unchanged,
            sources: new Set([source, other]),
            history: [],
            events: [],
          },
          refused: input(beside.entityId),
          refusal: {
            code: 404,
            response: { message: "List item source not found" },
          },
          retry: input(item.entityId),
          success: { id: source.id },
          after: {
            items: unchanged,
            sources: new Set([
              { ...source, verificationStatus: status, verifiedBy: userId },
              other,
            ]),
            history: [
              { sourceId: source.id, decision: status, actorId: userId },
            ],
            events: [itemEvent],
          },
        });
      },
      "/v1/lists/:workspaceId/item-sources",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
