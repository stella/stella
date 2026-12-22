import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import { withTestConfig } from "@stll/test-state";

import {
  auditLogs,
  entities,
  legalListFactDetails,
  legalListItems,
  legalLists,
} from "@/api/db/schema";
import { env } from "@/api/env";
import updateFactDetails from "@/api/handlers/lists/items/fact-details/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateFactDetails,
  "two people first describing one fact at the same time keep the note and the hold",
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
          const otherListId = createSafeId<"legalList">();
          const itemEntityId = createSafeId<"entity">();
          await db.insert(legalLists).values(
            [listId, otherListId].map((id) => ({
              id,
              workspaceId,
              name: "Chronology",
              createdBy: actorUserId,
            })),
          );
          await db.insert(entities).values({
            id: itemEntityId,
            workspaceId,
            kind: "task",
            listItemType: LIST_ITEM_TYPE.FACT,
            name: "Invoice disputed",
            createdBy: actorUserId,
            agendaKind: "task",
            status: "open",
            priority: "none",
            agendaSource: "manual",
          });
          await db.insert(legalListItems).values({
            entityId: itemEntityId,
            workspaceId,
            listId,
            position: "a",
            addedBy: actorUserId,
          });

          type Context = Parameters<typeof updateFactDetails.handler>[0];
          const input = (
            body: Omit<Context["body"], "itemEntityId">,
            compete?: () => Promise<unknown>,
          ) =>
            createTestHandlerContext<Context>({
              ...context(
                "owner",
                compete,
                new Request(
                  `https://example.test/v1/lists/${workspaceId}/item-fact-details`,
                  { method: "PUT" },
                ),
              ),
              workspaceId,
              params: { workspaceId },
              route: "/v1/lists/:workspaceId/item-fact-details",
              body: { itemEntityId, ...body },
            });
          const note = "The invoice date is disputed.";
          const undescribed = {
            occurredOn: null,
            occurredOnPrecision: null,
            evidenceKind: null,
            medium: null,
            confidence: null,
          };
          const event = {
            action: AUDIT_ACTION.UPDATE,
            resourceId: itemEntityId,
            userId: actorUserId,
          };

          await verify({
            read: async () => {
              await Promise.all(pending);
              return {
                details: await db
                  .select({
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
            before: { details: [], events: [] },
            refused: input({ listId: otherListId, interpretationNote: note }),
            refusal: {
              code: 404,
              response: { message: "List item not found" },
            },
            retry: input(
              { listId, interpretationNote: note },
              async () =>
                await updateFactDetails.handler(
                  input({ listId, scoring: "held" }),
                ),
            ),
            success: {
              itemEntityId,
              ...undescribed,
              interpretationNote: note,
              scoring: "included",
            },
            after: {
              details: [
                { ...undescribed, interpretationNote: note, scoring: "held" },
              ],
              events: [
                {
                  ...event,
                  changes: {
                    interpretationNote: { old: null, new: note },
                    scoring: { old: null, new: "included" },
                  },
                },
                {
                  ...event,
                  changes: { scoring: { old: "included", new: "held" } },
                },
              ],
            },
          });
          deepStrictEqual(await Promise.all(pending), [
            {
              itemEntityId,
              ...undescribed,
              interpretationNote: note,
              scoring: "held",
            },
          ]);
        });
      },
      "matter",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
