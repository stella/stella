import { eq, inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { SHAREPOINT_WRITE_RUN_KIND } from "@stll/api-contract/sharepoint";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  chatThreads,
  entities,
  expenses,
  sharepointWriteRuns,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import remove from "@/api/handlers/workspaces/delete";
import { unwrapStatus } from "@/api/http/status";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

testPostgresWriteWorkflow(
  remove,
  "matter removal preserves unbilled work, clears the active selection and hands only the deleted matter's writes to recovery",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const {
        db,
        organizationId,
        actorUserId: userId,
        cleanup,
      } = await seedMemberBillingScaling(openClient().db, 1);
      try {
        const matter = (name: string) => {
          const id = createSafeId<"workspace">();
          const documentId = createSafeId<"entity">();
          return {
            workspace: { id, name, status: WORKSPACE_STATUS.active },
            document: { id: documentId, workspaceId: id, name },
            sharepointWrite: {
              id: createSafeId<"sharepointWriteRun">(),
              workspaceId: id,
              entityId: documentId,
            },
            thread: {
              id: createSafeId<"chatThread">(),
              workspaceId: id,
              contextMatterIds: [],
            },
            intent: {
              id: createSafeId<"pendingUpload">(),
              workspaceId: id,
              status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
              objectKey: createFileKey({
                organizationId,
                workspaceId: id,
                fileId: Bun.randomUUIDv7(),
                mimeType: DOCX_MIME_TYPE,
              }),
            },
          };
        };
        const target = matter("Agreement");
        const retained = matter("Filing");
        const pair = [target, retained];
        const ids = pair.map((row) => row.workspace.id);
        await db.insert(workspaces).values(
          pair.map(({ workspace }) => ({
            ...workspace,
            organizationId,
            reference: workspace.id,
          })),
        );
        await db
          .insert(workspaceMembers)
          .values(ids.map((workspaceId) => ({ userId, workspaceId })));
        await db
          .update(member)
          .set({ lastActiveWorkspaceId: target.workspace.id })
          .where(eq(member.organizationId, organizationId));
        await db.insert(entities).values(
          pair.map(({ document }) => ({
            ...document,
            kind: "document" as const,
          })),
        );
        await db.insert(sharepointWriteRuns).values(
          pair.map(({ sharepointWrite }) => ({
            ...sharepointWrite,
            organizationId,
            entityVersionId: createSafeId<"entityVersion">(),
            kind: SHAREPOINT_WRITE_RUN_KIND.update,
            requestedBy: userId,
          })),
        );
        const expense = {
          id: createSafeId<"expense">(),
          workspaceId: retained.workspace.id,
          matterId: retained.document.id,
          amount: cents(1500),
        };
        await db.insert(expenses).values({
          ...expense,
          organizationId,
          userId,
          dateIncurred: "2026-01-02",
          currency: "EUR",
          category: "filing_fee",
          description: "Unbilled filing fee",
        });
        const contextOnly = {
          id: createSafeId<"chatThread">(),
          workspaceId: null,
          contextMatterIds: ids,
        };
        const threads = [target.thread, retained.thread, contextOnly];
        await db.insert(chatThreads).values(
          threads.map((row) => ({
            ...row,
            organizationId,
            userId,
            title: "Review",
          })),
        );
        await db.insert(bufferObjectCleanupIntents).values(
          pair.map(({ intent }) => ({
            ...intent,
            organizationId,
            writerUserId: userId,
          })),
        );
        const database = markRlsDatabase(db);
        const input = ({ workspace: { id: workspaceId } }: typeof target) => {
          const request = new Request(
            `https://example.test/v1/workspaces/${workspaceId}`,
            { method: "DELETE" },
          );
          return createTestHandlerContext<Parameters<typeof remove.handler>[0]>(
            {
              workspaceId,
              params: { workspaceId },
              session: { activeOrganizationId: organizationId },
              user: { id: userId },
              memberRole: sessionMemberRole("owner"),
              request,
              safeDb: createSafeDb(database, ids, organizationId, userId),
              scopedDb: createScopedDb(database, ids, organizationId, userId),
              audit: createAuditRecorder({
                organizationId,
                userId,
                workspaceId,
                request,
                server: null,
              }),
            },
          );
        };
        const read = async () => ({
          matters: new Set(
            await db
              .select({
                id: workspaces.id,
                name: workspaces.name,
                status: workspaces.status,
              })
              .from(workspaces)
              .where(eq(workspaces.organizationId, organizationId)),
          ),
          documents: new Set(
            await db
              .select({
                id: entities.id,
                name: entities.name,
                workspaceId: entities.workspaceId,
              })
              .from(entities)
              .where(inArray(entities.workspaceId, ids)),
          ),
          sharepointWrites: new Set(
            await db
              .select({
                id: sharepointWriteRuns.id,
                workspaceId: sharepointWriteRuns.workspaceId,
                entityId: sharepointWriteRuns.entityId,
              })
              .from(sharepointWriteRuns)
              .where(eq(sharepointWriteRuns.organizationId, organizationId)),
          ),
          active: await db
            .select({ id: member.lastActiveWorkspaceId })
            .from(member)
            .where(eq(member.organizationId, organizationId)),
          expenses: await db
            .select({
              id: expenses.id,
              workspaceId: expenses.workspaceId,
              matterId: expenses.matterId,
              amount: expenses.amount,
            })
            .from(expenses)
            .where(eq(expenses.organizationId, organizationId)),
          chats: new Set(
            await db
              .select({
                id: chatThreads.id,
                workspaceId: chatThreads.workspaceId,
                contextMatterIds: chatThreads.contextMatterIds,
              })
              .from(chatThreads)
              .where(eq(chatThreads.organizationId, organizationId)),
          ),
          intents: new Set(
            await db
              .select({
                id: bufferObjectCleanupIntents.id,
                workspaceId: bufferObjectCleanupIntents.workspaceId,
                status: bufferObjectCleanupIntents.status,
                objectKey: bufferObjectCleanupIntents.objectKey,
              })
              .from(bufferObjectCleanupIntents)
              .where(
                eq(bufferObjectCleanupIntents.organizationId, organizationId),
              ),
          ),
          events: await db
            .select({
              userId: auditLogs.userId,
              workspaceId: auditLogs.workspaceId,
              action: auditLogs.action,
              resourceType: auditLogs.resourceType,
              resourceId: auditLogs.resourceId,
            })
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId)),
        });
        const before = {
          matters: new Set([target.workspace, retained.workspace]),
          documents: new Set([target.document, retained.document]),
          sharepointWrites: new Set([
            target.sharepointWrite,
            retained.sharepointWrite,
          ]),
          active: [{ id: target.workspace.id }],
          expenses: [expense],
          chats: new Set(threads),
          intents: new Set([target.intent, retained.intent]),
          events: [],
        };
        const after = {
          matters: new Set([retained.workspace]),
          documents: new Set([retained.document]),
          sharepointWrites: new Set([retained.sharepointWrite]),
          active: [{ id: null }],
          expenses: [expense],
          chats: new Set([
            retained.thread,
            { ...contextOnly, contextMatterIds: [retained.workspace.id] },
          ]),
          intents: new Set([
            {
              ...target.intent,
              status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
            },
            retained.intent,
          ]),
          events: [
            {
              userId,
              workspaceId: target.workspace.id,
              action: AUDIT_ACTION.DELETE,
              resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
              resourceId: target.workspace.id,
            },
          ],
        };
        await verify({
          read,
          before,
          refused: input(retained),
          refusal: {
            code: 409,
            response: {
              message:
                "This matter has time, expenses or invoices and cannot be deleted. Archive it to keep its billing records intact.",
            },
          },
          retry: input(target),
          success: {},
          after,
        });
        deepStrictEqual(unwrapStatus(await remove.handler(input(target))), {
          code: 404,
          value: { message: "Workspace not found" },
        });
        deepStrictEqual(await read(), after);
      } finally {
        await db
          .delete(bufferObjectCleanupIntents)
          .where(eq(bufferObjectCleanupIntents.organizationId, organizationId));
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
