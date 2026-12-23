import { and, eq } from "drizzle-orm";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";

import {
  auditLogs,
  entities,
  entityVersions,
  legalListItems,
  legalListItemSources,
  legalLists,
  legalListSourceDocuments,
} from "@/api/db/schema";
import updateSourceDocumentKind from "@/api/handlers/lists/source-documents/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  LIST_OR_DOCUMENT_NOT_FOUND,
  readFactTiers,
} from "@/api/lib/lists/fact-tiers";
import { withClaimComments } from "@/api/tests/helpers/claim-comment-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSourceDocumentKind,
  "marking a statement as testimony moves the fact that rests on it alone",
  async (verify, databaseUrl) => {
    await withClaimComments(databaseUrl, async ({ createContext }) => {
      const { scopedDb, user, workspaceId } = createContext();
      const listId = createSafeId<"legalList">();
      const statement = createSafeId<"entity">();
      const statementVersion = createSafeId<"entityVersion">();
      const minutes = createSafeId<"entity">();
      const minutesVersion = createSafeId<"entityVersion">();
      const told = createSafeId<"entity">();
      const recorded = createSafeId<"entity">();
      const versions = [
        { id: statementVersion, workspaceId, entityId: statement },
        { id: minutesVersion, workspaceId, entityId: minutes },
      ];
      const facts = [told, recorded];
      await scopedDb(async (tx) => {
        await tx.insert(legalLists).values({
          id: listId,
          workspaceId,
          name: "Chronology",
          createdBy: user.id,
        });
        await tx.insert(entities).values([
          ...facts.map((id) => ({
            id,
            workspaceId,
            kind: "task" as const,
            listItemType: LIST_ITEM_TYPE.FACT,
            name: "The ward was told on 3 May",
            createdBy: user.id,
            agendaKind: "task" as const,
            status: "open" as const,
            priority: "none" as const,
            agendaSource: "manual" as const,
          })),
          ...versions.map(({ entityId }) => ({
            id: entityId,
            workspaceId,
            kind: "document" as const,
            name: "Record.docx",
            createdBy: user.id,
          })),
        ]);
        await tx.insert(entityVersions).values(versions);
        await tx.insert(legalListItems).values(
          facts.map((entityId, index) => ({
            entityId,
            workspaceId,
            listId,
            position: String.fromCodePoint(97 + index),
            addedBy: user.id,
          })),
        );
        await tx.insert(legalListItemSources).values(
          [
            [told, statement, statementVersion] as const,
            [recorded, statement, statementVersion] as const,
            [recorded, minutes, minutesVersion] as const,
          ].map(([itemEntityId, sourceEntityId, sourceEntityVersionId]) => ({
            itemEntityId,
            sourceEntityId,
            sourceEntityVersionId,
            id: createSafeId<"legalListItemSource">(),
            workspaceId,
            listId,
            locator: { type: "document" as const },
            quote: null,
            createdBy: user.id,
          })),
        );
      });
      const input = (namedListId: typeof listId) =>
        createTestHandlerContext<
          Parameters<typeof updateSourceDocumentKind.handler>[0]
        >({
          ...createContext(),
          body: {
            listId: namedListId,
            documentEntityId: statement,
            sourceKind: "testimony",
          },
        });
      const unknown = createSafeId<"legalList">();

      await verify({
        read: async () =>
          await scopedDb(async (tx) => ({
            kinds: await tx
              .select({
                documentEntityId: legalListSourceDocuments.documentEntityId,
                sourceKind: legalListSourceDocuments.sourceKind,
              })
              .from(legalListSourceDocuments)
              .where(eq(legalListSourceDocuments.listId, listId)),
            tiers: await readFactTiers({
              tx,
              workspaceId,
              listId,
              factIds: facts,
            }),
            audited: await tx
              .select({ action: auditLogs.action, changes: auditLogs.changes })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.LEGAL_LIST),
                  eq(auditLogs.resourceId, listId),
                ),
              ),
          })),
        before: {
          kinds: [],
          tiers: new Map([
            [told, "document"],
            [recorded, "document"],
          ]),
          audited: [],
        },
        refused: input(unknown),
        refusal: {
          code: 404,
          response: {
            code: LIST_OR_DOCUMENT_NOT_FOUND,
            message: `No list ${unknown} with a document ${statement} in this matter.`,
          },
        },
        retry: input(listId),
        success: {
          listId,
          documentEntityId: statement,
          sourceKind: "testimony",
        },
        after: {
          kinds: [{ documentEntityId: statement, sourceKind: "testimony" }],
          // The minutes still record the second fact.
          tiers: new Map([
            [told, "testimony"],
            [recorded, "document"],
          ]),
          audited: [
            {
              action: AUDIT_ACTION.UPDATE,
              changes: { sourceKind: { old: "document", new: "testimony" } },
            },
          ],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
