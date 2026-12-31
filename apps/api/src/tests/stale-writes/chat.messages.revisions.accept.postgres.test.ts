import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";

import { chatMessages, chatThreads } from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import accept from "@/api/handlers/chat/messages/revisions/accept";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  accept,
  "an answer edit matches both the revision and the selected text",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database, organizationId, userId, workspaceId, context }) => {
        const threadId = createSafeId<"chatThread">();
        const messageId = createSafeId<"chatMessage">();
        const content = (text: string) =>
          toPersistedChatMessageContentV3({
            data: [{ type: "text", content: text }],
          });
        await database.insert(chatThreads).values({
          id: threadId,
          organizationId,
          userId,
          workspaceId,
          title: "Terms",
        });
        try {
          await database.insert(chatMessages).values({
            id: messageId,
            threadId,
            userId,
            workspaceId,
            role: "assistant",
            content: content("Original"),
          });
          const read = async () =>
            (
              await database
                .select({
                  revision: chatMessages.revision,
                  content: chatMessages.content,
                })
                .from(chatMessages)
                .where(eq(chatMessages.id, messageId))
            ).at(0) ?? panic("Missing answer");
          await verify({
            read,
            countWrites: async () => (await read()).revision,
            open: async () => {
              const row = await read();
              const part = row.content.data.at(0);
              if (part?.type !== "text") {
                return panic("Missing selection");
              }
              return { baseRevision: row.revision, text: part.content };
            },
            write: async (value, { baseRevision, text }) =>
              await accept.handler(
                createTestHandlerContext<Parameters<typeof accept.handler>[0]>({
                  ...context(
                    new Request("https://example.test/revisions", {
                      method: "POST",
                    }),
                    "/v1/chat/threads/:threadId/messages/:messageId/revisions",
                  ),
                  getWorkspaceAccess: async (id) => ({ id, status: "active" }),
                  params: { threadId, messageId },
                  body: {
                    baseRevision,
                    selectedTextHash: sha256Hex(text),
                    content: content(value),
                    edit: {
                      type: "ai_span",
                      start: 0,
                      end: text.length,
                      instruction: "Revise the terms",
                      model: "test",
                      keySource: "instance",
                    },
                  },
                }),
              ),
          });
        } finally {
          await database
            .delete(chatThreads)
            .where(eq(chatThreads.id, threadId));
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
