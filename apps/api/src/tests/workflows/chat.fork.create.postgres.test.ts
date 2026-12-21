import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_FORK_STEP_CONTENT } from "@stll/api-contract/chat-local-run-step-content";
import { compareCodeUnit } from "@stll/collation";

import { auditLogs, chatMessages, chatThreads } from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import fork from "@/api/handlers/chat/fork/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  fork,
  "a private fork keeps history through the chosen answer exactly once and leaves the original intact",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ context, scopedDb, userId, organizationId }) => {
        const threadId = createSafeId<"chatThread">();
        const newThreadId = createSafeId<"chatThread">();
        const title = "Lease renewal";
        const source = {
          id: threadId,
          userId,
          title,
          workspaceId: null,
          dataWorkspaceIds: [],
          parentThreadId: null,
          forkedFromMessageId: null,
        };
        const message = (
          role: "user" | "assistant",
          text: string,
          minute: number,
        ) => ({
          id: createSafeId<"chatMessage">(),
          role,
          createdAt: new Date(Date.UTC(2026, 1, 1, 9, minute)),
          content: toPersistedChatMessageContentV3({
            data: [{ type: "text", content: text }],
          }),
        });
        const question = message("user", "When is notice due?", 1);
        const answer = message("assistant", "By 30 April.", 2);
        const history = [
          question,
          answer,
          message("user", "Who signs?", 3),
          message("assistant", "The tenant.", 4),
        ];
        await scopedDb(async (tx) => {
          await tx.insert(chatThreads).values({
            ...source,
            organizationId,
            titleSource: "user",
          });
          await tx.insert(chatMessages).values(
            history.map((row) => ({
              ...row,
              threadId,
              userId,
              workspaceId: null,
            })),
          );
        });
        const input = (upToMessageId: typeof answer.id) =>
          createTestHandlerContext<Parameters<typeof fork.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/chat/threads/${threadId}/fork`,
                { method: "POST" },
              ),
              "/v1/chat/threads/:threadId/fork",
            ),
            params: v.parse(fork.config.params, { threadId }),
            query: {},
            body: v.parse(fork.config.body, { newThreadId, upToMessageId }),
          });
        const read = async () =>
          await scopedDb(async (tx) => ({
            threads: new Set(
              await tx
                .select({
                  id: chatThreads.id,
                  userId: chatThreads.userId,
                  title: chatThreads.title,
                  workspaceId: chatThreads.workspaceId,
                  dataWorkspaceIds: chatThreads.dataWorkspaceIds,
                  parentThreadId: chatThreads.parentThreadId,
                  forkedFromMessageId: chatThreads.forkedFromMessageId,
                })
                .from(chatThreads)
                .where(eq(chatThreads.organizationId, organizationId)),
            ),
            messages: await tx
              .select({
                threadId: chatMessages.threadId,
                role: chatMessages.role,
                content: chatMessages.content,
                createdAt: chatMessages.createdAt,
              })
              .from(chatMessages)
              .where(inArray(chatMessages.threadId, [threadId, newThreadId]))
              .orderBy(chatMessages.createdAt, chatMessages.threadId),
            events: await tx
              .select({
                action: auditLogs.action,
                resourceId: auditLogs.resourceId,
              })
              .from(auditLogs)
              .where(eq(auditLogs.organizationId, organizationId)),
          }));
        const saved = (id: typeof threadId, rows: typeof history) =>
          rows.map(({ role, content, createdAt }) => ({
            threadId: id,
            role,
            content,
            createdAt,
          }));
        const original = saved(threadId, history);
        await verify({
          read,
          before: {
            threads: new Set([source]),
            messages: original,
            events: [],
          },
          refused: input(question.id),
          refusal: {
            code: 400,
            response: {
              message:
                "A chat thread can only be forked from an assistant message",
            },
          },
          retry: () => input(answer.id),
          replay: "same-success",
          success: {
            threadId: newThreadId,
            title,
            stepContent: CHAT_FORK_STEP_CONTENT.complete,
          },
          after: {
            threads: new Set([
              source,
              {
                id: newThreadId,
                userId,
                title,
                workspaceId: null,
                dataWorkspaceIds: [],
                parentThreadId: threadId,
                forkedFromMessageId: answer.id,
              },
            ]),
            messages: [
              ...original,
              ...saved(newThreadId, [question, answer]),
            ].toSorted(
              (a, b) =>
                a.createdAt.getTime() - b.createdAt.getTime() ||
                compareCodeUnit(a.threadId, b.threadId),
            ),
            events: [{ action: AUDIT_ACTION.CREATE, resourceId: newThreadId }],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
