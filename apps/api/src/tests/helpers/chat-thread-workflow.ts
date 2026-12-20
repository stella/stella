import { eq, inArray } from "drizzle-orm";

import {
  auditLogs,
  CHAT_TITLE_SOURCE,
  chatMessages,
  chatThreads,
  chatThreadShares,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type DefinitionFixture,
  withOverlappingWrites,
} from "@/api/tests/helpers/definition-workflow";

const seedThreads = async ({
  db,
  organizationId,
  actorUserId,
  internId,
  context,
  pending,
}: DefinitionFixture) => {
  const thread = (title: string) => ({
    id: createSafeId<"chatThread">(),
    title,
    webSearchEnabled: false,
    titleSource: CHAT_TITLE_SOURCE.DEFAULT,
  });
  const target = thread("Lease review");
  const adjacent = thread("Appeal");
  const ids = [target.id, adjacent.id];
  await db.insert(chatThreads).values(
    [target, adjacent].map((row) => ({
      ...row,
      organizationId,
      userId: actorUserId,
      workspaceId: null,
      dataWorkspaceIds: [],
    })),
  );
  const message = (threadId: typeof target.id) => ({
    threadId,
    id: createSafeId<"chatMessage">(),
  });
  const original = message(target.id);
  const retained = message(adjacent.id);
  await db.insert(chatMessages).values(
    [original, retained].map((row) => ({
      ...row,
      userId: actorUserId,
      workspaceId: null,
      role: "user" as const,
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Review terms" }],
      }),
    })),
  );
  const share = { threadId: target.id, userId: internId };
  await db.insert(chatThreadShares).values({
    ...share,
    organizationId,
    invitedByUserId: actorUserId,
    targetKind: "member",
    role: "view",
  });
  const read = async () => {
    await Promise.all(pending);
    return {
      threads: new Set(
        await db
          .select({
            id: chatThreads.id,
            title: chatThreads.title,
            titleSource: chatThreads.titleSource,
            webSearchEnabled: chatThreads.webSearchEnabled,
          })
          .from(chatThreads)
          .where(eq(chatThreads.organizationId, organizationId)),
      ),
      messages: new Set(
        await db
          .select({ threadId: chatMessages.threadId, id: chatMessages.id })
          .from(chatMessages)
          .where(inArray(chatMessages.threadId, ids)),
      ),
      shares: await db
        .select({
          threadId: chatThreadShares.threadId,
          userId: chatThreadShares.userId,
        })
        .from(chatThreadShares)
        .where(eq(chatThreadShares.organizationId, organizationId)),
      events: await db
        .select({
          action: auditLogs.action,
          resourceId: auditLogs.resourceId,
          userId: auditLogs.userId,
          changes: auditLogs.changes,
        })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, organizationId))
        .orderBy(auditLogs.createdAt),
    };
  };
  const before = {
    threads: new Set([target, adjacent]),
    messages: new Set([original, retained]),
    shares: [share],
    events: [],
  };
  const input = (
    role: "owner" | "intern",
    compete?: () => Promise<unknown>,
  ) => ({
    ...context(role, compete),
    params: { threadId: target.id },
    query: {},
  });
  return {
    read,
    before,
    target,
    adjacent,
    retained,
    input,
    actorUserId,
    pending,
  };
};
export const withChatThreadWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedThreads>>) => Promise<void>,
) =>
  await withOverlappingWrites(
    databaseUrl,
    async (fixture) => await run(await seedThreads(fixture)),
  );
