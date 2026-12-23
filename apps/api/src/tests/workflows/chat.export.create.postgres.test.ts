import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import { auditLogs, chatMessages, chatThreads } from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import create from "@/api/handlers/chat/export/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "exporting an assistant message delivers one audited Word document after a missing thread is refused",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ context, scopedDb, organizationId, workspaceId, userId }) => {
        const threadId = createSafeId<"chatThread">();
        const messageId = createSafeId<"chatMessage">();
        const request = (id: typeof threadId) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context(
              new Request(`https://example.test/v1/chat/threads/${id}/export`, {
                method: "POST",
              }),
              "/v1/chat/threads/:threadId/export",
            ),
            params: { threadId: id },
            query: { workspaceId },
            getWorkspaceAccess: async (candidate) =>
              candidate === workspaceId
                ? { id: workspaceId, status: "active" }
                : null,
            body: { messageId, format: "docx", citationStyle: "footnotes" },
          });
        const store = startFakeS3();
        try {
          await scopedDb(async (tx) => {
            await tx.insert(chatThreads).values({
              id: threadId,
              organizationId,
              workspaceId,
              userId,
              title: "Lease review",
              titleSource: "ai",
            });
            await tx.insert(chatMessages).values({
              id: messageId,
              threadId,
              workspaceId,
              userId,
              role: "assistant",
              content: toPersistedChatMessageContentV3({
                data: [{ type: "text", content: "Rent is due on Monday." }],
              }),
            });
          });
          const read = async () => {
            const events = await scopedDb(
              async (tx) =>
                await tx
                  .select({
                    action: auditLogs.action,
                    resourceType: auditLogs.resourceType,
                    userId: auditLogs.userId,
                  })
                  .from(auditLogs)
                  .where(eq(auditLogs.resourceId, messageId)),
            );
            return { events, files: store.objects.size };
          };
          await verify({
            read,
            before: { events: [], files: 0 },
            refused: request(createSafeId<"chatThread">()),
            refusal: {
              code: 404,
              response: { message: "Chat thread not found" },
            },
            retry: request(threadId),
            delivery: {
              readContents: async (bytes) => {
                const zip = await ZipArchive.read(bytes);
                const xml = await zip.entry("word/document.xml")?.text();
                return xml?.match(/Rent is due on Monday\./u)?.at(0);
              },
              expectedContents: "Rent is due on Monday.",
              metadata: {
                userId,
                rights: {
                  permissions: { chat: ["create"] },
                  featureId: null,
                  scopes: ["stella:chat"],
                },
                organizationId,
                fileName: "Lease review.docx",
                contentType: DOCX_MIME_TYPE,
                source: {
                  type: "stored",
                  workspaceId,
                  requiredWorkspaceIds: [],
                  keyspace: "exports",
                  keyPrefix: `exports/${organizationId}/${workspaceId}/chat/${threadId}/${messageId}-`,
                },
              },
            },
            after: {
              files: 1,
              events: [
                {
                  action: AUDIT_ACTION.DOWNLOAD,
                  resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
                  userId,
                },
              ],
            },
          });
        } finally {
          store.stop();
          // Thread deletion cascades to its messages. Both restrict matter deletion.
          await scopedDb(async (tx) => {
            await tx.delete(chatThreads).where(eq(chatThreads.id, threadId));
          });
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
