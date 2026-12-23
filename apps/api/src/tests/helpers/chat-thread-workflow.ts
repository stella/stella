import { panic } from "better-result";
import { eq, inArray } from "drizzle-orm";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";

import {
  auditLogs,
  CHAT_TITLE_SOURCE,
  chatMessages,
  chatThreadReaderStates,
  chatThreads,
  chatThreadShares,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  type DefinitionFixture,
  withOverlappingWrites,
} from "@/api/tests/helpers/definition-workflow";
import { NO_DB } from "@/api/tests/helpers/handler-context";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const insertThreads = async ({
  db,
  organizationId,
  actorUserId,
  readerId,
}: Pick<DefinitionFixture, "db" | "organizationId" | "actorUserId"> & {
  readerId: DefinitionFixture["internId"];
}) => {
  const thread = (title: string) => ({
    id: createSafeId<"chatThread">(),
    title,
    webSearchEnabled: false,
    titleSource: CHAT_TITLE_SOURCE.DEFAULT,
  });
  const target = thread("Lease review");
  const adjacent = thread("Appeal");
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
  const share = { threadId: target.id, userId: readerId };
  await db.insert(chatThreadShares).values({
    ...share,
    organizationId,
    invitedByUserId: actorUserId,
    targetKind: "member",
    role: "view",
  });
  return { target, adjacent, original, retained, share };
};

const seedThreads = async (fixture: DefinitionFixture) => {
  const { db, organizationId, actorUserId, context, pending } = fixture;
  const { target, adjacent, original, retained, share } = await insertThreads({
    ...fixture,
    readerId: fixture.internId,
  });
  const ids = [target.id, adjacent.id];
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
    db,
    organizationId,
    read,
    before,
    target,
    adjacent,
    retained,
    readerId: fixture.internId,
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

const seedReaderState = async ({
  db,
  organizationId,
  actorUserId,
  targetUserId: readerId,
  members,
}: Awaited<ReturnType<typeof seedMemberBillingScaling>>) => {
  const { target, adjacent } = await insertThreads({
    db,
    organizationId,
    actorUserId,
    readerId,
  });
  const peerId =
    members.find(({ userId }) => userId !== actorUserId && userId !== readerId)
      ?.userId ?? panic("Missing second chat reader");
  await db.insert(chatThreadShares).values({
    organizationId,
    threadId: target.id,
    userId: peerId,
    invitedByUserId: actorUserId,
    targetKind: "member",
    role: "view",
  });
  const ownerMarkers = {
    lastReadAt: new Date("2026-01-01T10:00:00Z"),
    pinnedAt: new Date("2026-01-01T11:00:00Z"),
    updatedAt: new Date("2026-01-01T12:00:00Z"),
  };
  await db
    .update(chatThreads)
    .set(ownerMarkers)
    .where(inArray(chatThreads.id, [target.id, adjacent.id]));
  const reader = {
    threadId: target.id,
    userId: readerId,
    lastReadAt: new Date("2026-01-02T10:00:00Z"),
    pinnedAt: new Date("2026-01-02T11:00:00Z"),
  };
  const peer = {
    threadId: target.id,
    userId: peerId,
    lastReadAt: new Date("2026-01-03T10:00:00Z"),
    pinnedAt: new Date("2026-01-03T11:00:00Z"),
  };
  await db
    .insert(chatThreadReaderStates)
    .values([reader, peer].map((row) => ({ ...row, organizationId })));
  const read = async () => ({
    threads: new Set(
      await db
        .select({
          id: chatThreads.id,
          userId: chatThreads.userId,
          lastReadAt: chatThreads.lastReadAt,
          pinnedAt: chatThreads.pinnedAt,
          updatedAt: chatThreads.updatedAt,
        })
        .from(chatThreads)
        .where(eq(chatThreads.organizationId, organizationId)),
    ),
    readers: new Set(
      await db
        .select({
          threadId: chatThreadReaderStates.threadId,
          userId: chatThreadReaderStates.userId,
          lastReadAt: chatThreadReaderStates.lastReadAt,
          pinnedAt: chatThreadReaderStates.pinnedAt,
        })
        .from(chatThreadReaderStates)
        .where(eq(chatThreadReaderStates.organizationId, organizationId)),
    ),
    events: await db
      .select({
        action: auditLogs.action,
        resourceType: auditLogs.resourceType,
        resourceId: auditLogs.resourceId,
        userId: auditLogs.userId,
        changes: auditLogs.changes,
      })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, organizationId)),
  });
  const input = (threadId: typeof target.id) => ({
    params: { threadId },
    query: {},
    user: { id: readerId },
    session: { activeOrganizationId: organizationId },
    memberRole: sessionMemberRole("member"),
    safeDb: createSafeDb(markRlsDatabase(db), [], organizationId, readerId),
    scopedDb: NO_DB,
    audit: createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId: readerId,
      request: new Request("https://example.test/chat", { method: "PATCH" }),
      server: null,
    }),
  });
  return {
    reader,
    peer,
    input,
    read,
    unshared: adjacent.id,
    refusal: {
      code: 404,
      response: {
        code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
        message: "Chat thread not found",
        hint: "List your chats with chat.threads.list and pass a matter chat's matterId with it.",
      },
    },
    before: {
      threads: new Set(
        [target, adjacent].map(({ id }) => ({
          id,
          userId: actorUserId,
          ...ownerMarkers,
        })),
      ),
      readers: new Set([reader, peer]),
      events: [],
    },
  };
};

export const withChatReaderWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedReaderState>>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const seed = await seedMemberBillingScaling(openClient().db, 3);
    try {
      await run(await seedReaderState(seed));
    } finally {
      await seed.cleanup();
    }
  });
