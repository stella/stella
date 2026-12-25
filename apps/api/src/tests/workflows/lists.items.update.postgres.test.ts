import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import type { ListItemType } from "@stll/api-contract/entity-options";
import { withTestConfig } from "@stll/test-state";

import {
  auditLogs,
  entities,
  legalListFactDetails,
  legalListItems,
  legalListSections,
  legalLists,
} from "@/api/db/schema";
import { env } from "@/api/env";
import updateFactDetails from "@/api/handlers/lists/items/fact-details/update";
import updateItem from "@/api/handlers/lists/items/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withListItemWrite } from "@/api/tests/helpers/list-item-write-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateItem,
  "after a task is refused a date, a fact dated while a colleague notes it keeps the date, the note and its other details",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({
        db,
        organizationId,
        workspaceId,
        actorUserId,
        context,
        pending,
      }) => {
        // Row policies hide fact items from a scope without the feature.
        await withTestConfig(env, async ({ setConfig }) => {
          setConfig("FEATURE_LEGAL_LISTS", true);
          setConfig(
            "API_FEATURE_ACCESS_GRANTS",
            organizationFeatureGrants(organizationId, [
              LEGAL_LISTS_FEATURE_ID,
              LIST_VERIFICATION_FEATURE_ID,
            ]),
          );
          const listId = createSafeId<"legalList">();
          await db.insert(legalLists).values({
            id: listId,
            workspaceId,
            name: "Chronology",
            createdBy: actorUserId,
          });
          const seedItem = async (
            position: string,
            listItemType: ListItemType,
            description: string,
          ) => {
            const id = createSafeId<"entity">();
            await db.insert(entities).values({
              id,
              workspaceId,
              kind: "task",
              listItemType,
              name: description,
              createdBy: actorUserId,
              agendaKind: "task",
              status: "open",
              priority: "none",
              agendaSource: "manual",
            });
            const item = { entityId: id, listId, position, description };
            await db
              .insert(legalListItems)
              .values({ ...item, workspaceId, addedBy: actorUserId });
            return item;
          };
          const fact = await seedItem(
            "a",
            LIST_ITEM_TYPE.FACT,
            "Invoice disputed",
          );
          const task = await seedItem(
            "b",
            LIST_ITEM_TYPE.TASK,
            "Reply to the supplier",
          );
          const described = {
            itemEntityId: fact.entityId,
            occurredOn: null,
            occurredOnPrecision: null,
            evidenceKind: "record",
            medium: "ledger",
            confidence: "low",
            interpretationNote: null,
            scoring: "held",
          } as const;
          await db.insert(legalListFactDetails).values({
            ...described,
            workspaceId,
            listId,
            updatedBy: actorUserId,
          });

          type Context = Parameters<typeof updateItem.handler>[0];
          type NoteContext = Parameters<typeof updateFactDetails.handler>[0];
          const route = "/v1/lists/:workspaceId/items";
          const request = () =>
            new Request(`https://example.test/v1/lists/${workspaceId}/items`, {
              method: "PATCH",
            });
          const input = (
            item: Pick<Context["body"], "itemEntityId" | "description">,
            compete?: () => Promise<unknown>,
          ) =>
            createTestHandlerContext<Context>({
              ...context("owner", compete, request()),
              workspaceId,
              params: { workspaceId },
              route,
              body: {
                listId,
                ...item,
                occurredOn: { date: "2024-03-01", precision: "month" },
              },
            });
          const interpretationNote = "The invoice date is disputed.";
          const addNote = async () =>
            await updateFactDetails.handler(
              createTestHandlerContext<NoteContext>({
                ...context("owner", undefined, request()),
                workspaceId,
                params: { workspaceId },
                route,
                body: {
                  listId,
                  itemEntityId: fact.entityId,
                  interpretationNote,
                },
              }),
            );
          const dated = {
            occurredOn: "2024-03-01",
            occurredOnPrecision: "month",
          };
          const event = {
            action: AUDIT_ACTION.UPDATE,
            resourceId: fact.entityId,
            userId: actorUserId,
          };

          await verify({
            read: async () => {
              await Promise.all(pending);
              return {
                items: await db
                  .select({
                    entityId: legalListItems.entityId,
                    listId: legalListItems.listId,
                    position: legalListItems.position,
                    description: legalListItems.description,
                  })
                  .from(legalListItems)
                  .where(eq(legalListItems.workspaceId, workspaceId))
                  .orderBy(legalListItems.position),
                details: await db
                  .select({
                    itemEntityId: legalListFactDetails.itemEntityId,
                    occurredOn: legalListFactDetails.occurredOn,
                    occurredOnPrecision:
                      legalListFactDetails.occurredOnPrecision,
                    evidenceKind: legalListFactDetails.evidenceKind,
                    medium: legalListFactDetails.medium,
                    confidence: legalListFactDetails.confidence,
                    interpretationNote: legalListFactDetails.interpretationNote,
                    scoring: legalListFactDetails.scoring,
                  })
                  .from(legalListFactDetails)
                  .where(eq(legalListFactDetails.workspaceId, workspaceId)),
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
                      eq(
                        auditLogs.resourceType,
                        AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
                      ),
                    ),
                  )
                  .orderBy(auditLogs.createdAt, auditLogs.id),
              };
            },
            before: {
              items: [fact, task],
              details: [described],
              events: [],
            },
            refused: input({
              itemEntityId: task.entityId,
              description: "Not stored",
            }),
            refusal: {
              code: 422,
              response: {
                code: "list_item_date_type_unsupported",
                message:
                  "Only fact and event items have a date they happened on; set `dueDate` with tasks.update for any other item.",
              },
            },
            retry: input({ itemEntityId: fact.entityId }, addNote),
            success: { id: fact.entityId },
            after: {
              items: [fact, task],
              details: [{ ...described, ...dated, interpretationNote }],
              events: [
                {
                  ...event,
                  changes: {
                    occurredOn: { old: null, new: dated.occurredOn },
                    occurredOnPrecision: {
                      old: null,
                      new: dated.occurredOnPrecision,
                    },
                  },
                },
                {
                  ...event,
                  changes: {
                    interpretationNote: { old: null, new: interpretationNote },
                  },
                },
              ],
            },
          });
          deepStrictEqual(await Promise.all(pending), [
            { ...described, ...dated, interpretationNote },
          ]);
        });
      },
      "matter",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);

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
