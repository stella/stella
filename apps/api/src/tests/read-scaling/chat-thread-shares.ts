import { panic } from "better-result";
import { eq, inArray } from "drizzle-orm";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  chatFileDocuments,
  chatMessageRewrites,
  chatMessages,
  chatThreads,
  chatThreadShares,
  comments,
  entities,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipScopedDb,
  createSafeDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import createThreadComment from "@/api/handlers/chat/comments/create";
import createSharingThreadComment from "@/api/handlers/chat/comments/create-sharing";
import deleteThreadComment from "@/api/handlers/chat/comments/delete";
import listThreadComments from "@/api/handlers/chat/comments/list";
import listThreadPeople from "@/api/handlers/chat/comments/people";
import updateThreadComment from "@/api/handlers/chat/comments/update";
import listChatFileDocuments from "@/api/handlers/chat/file-documents/list";
import getMessageRewrite from "@/api/handlers/chat/messages/rewrites/get";
import leaveChatThread from "@/api/handlers/chat/thread-shares/leave";
import listChatThreadShares from "@/api/handlers/chat/thread-shares/list";
import removeChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-remove";
import setChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-set";
import removeChatThreadParticipant from "@/api/handlers/chat/thread-shares/remove";
import shareChatThread from "@/api/handlers/chat/thread-shares/share";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { createUserFileKey } from "@/api/lib/file-key";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * One matter thread with two named shares, beside `size` other threads of a
 * colleague, each shared: the population a share read or change of the one
 * thread must not walk.
 */
export const seedChatThreadSharesScaling = async (
  db: GatedTestDb,
  size: number,
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const people = {
    owner: mintAuthProviderId<"user">(),
    colleague: mintAuthProviderId<"user">(),
    departing: mintAuthProviderId<"user">(),
    otherOwner: mintAuthProviderId<"user">(),
  };
  const workspaceId = createSafeId<"workspace">();
  const threadId = createSafeId<"chatThread">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Scaling organization",
    slug: organizationId,
    createdAt: new Date(),
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(user).values(
    Object.values(people).map((id) => ({
      id,
      name: "Scaling member",
      email: `${id}@shares.test`,
    })),
  );
  await db.insert(member).values(
    Object.values(people).map((userId) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "member",
      createdAt: new Date(),
    })),
  );
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Scaling matter",
    reference: workspaceId,
  });
  await db.insert(workspaceMembers).values(
    [people.owner, people.colleague, people.departing].map((userId) => ({
      workspaceId,
      userId,
    })),
  );
  const otherThreadIds = Array.from({ length: size }, () =>
    createSafeId<"chatThread">(),
  );
  await db.insert(chatThreads).values([
    {
      id: threadId,
      organizationId,
      userId: people.owner,
      workspaceId,
      dataWorkspaceIds: [workspaceId],
      title: "Scaling thread",
    },
    ...otherThreadIds.map((id) => ({
      id,
      organizationId,
      userId: people.otherOwner,
      title: "Other thread",
    })),
  ]);
  // The thread's question, and what a rewrite of it kept, beside the same
  // in every other thread.
  const questionId = createSafeId<"chatMessage">();
  const rewriteId = createSafeId<"chatMessageRewrite">();
  const otherQuestionIds = otherThreadIds.map(() =>
    createSafeId<"chatMessage">(),
  );
  const question = (text: string) =>
    toPersistedChatMessageContentV3({
      data: [{ content: text, type: "text" }],
    });
  await db.insert(chatMessages).values([
    {
      id: questionId,
      threadId,
      userId: people.owner,
      workspaceId,
      role: "user" as const,
      content: question("Jak dlouho běží lhůta?"),
    },
    ...otherThreadIds.map((id, index) => ({
      id: otherQuestionIds[index] ?? panic("A question id is missing"),
      threadId: id,
      userId: people.otherOwner,
      workspaceId: null,
      role: "user" as const,
      content: question("Jiná otázka"),
    })),
  ]);
  // The owner's comment on the question, beside one in every other thread.
  const commentId = createSafeId<"comment">();
  await db.insert(comments).values([
    {
      id: commentId,
      threadId,
      messageId: questionId,
      authorId: people.owner,
      body: "Check the date.",
    },
    // Its answer was replaced since.
    {
      id: createSafeId<"comment">(),
      threadId,
      messageId: createSafeId<"chatMessage">(),
      authorId: people.owner,
      body: "Too short.",
    },
    ...otherThreadIds.map((id, index) => ({
      id: createSafeId<"comment">(),
      threadId: id,
      messageId: otherQuestionIds[index] ?? panic("A question id is missing"),
      authorId: people.otherOwner,
      body: "Another matter.",
    })),
  ]);
  const keptAt = new Date("2026-12-01T09:00:00.000Z");
  await db.insert(chatMessageRewrites).values([
    {
      rewriteId,
      threadId,
      messageId: questionId,
      fate: "replaced" as const,
      kind: "edit" as const,
      role: "user" as const,
      authorUserId: people.owner,
      editorUserId: people.colleague,
      content: question("Jak dlouho?"),
      messageCreatedAt: keptAt,
    },
    ...otherThreadIds.map((id, index) => ({
      rewriteId: createSafeId<"chatMessageRewrite">(),
      threadId: id,
      messageId: otherQuestionIds[index] ?? panic("A question id is missing"),
      fate: "replaced" as const,
      kind: "edit" as const,
      role: "user" as const,
      authorUserId: people.otherOwner,
      editorUserId: people.otherOwner,
      content: question("Jiná"),
      messageCreatedAt: keptAt,
    })),
  ]);
  await db.insert(chatThreadShares).values([
    {
      threadId,
      organizationId,
      targetKind: "member" as const,
      userId: people.departing,
      role: "view" as const,
      invitedByUserId: people.owner,
    },
    ...otherThreadIds.map((id) => ({
      threadId: id,
      organizationId,
      targetKind: "member" as const,
      userId: people.colleague,
      role: "view" as const,
      invitedByUserId: people.otherOwner,
    })),
  ]);
  // One file of every thread, all saved as one document of the matter.
  const documentId = createSafeId<"entity">();
  await db.insert(entities).values({
    id: documentId,
    workspaceId,
    kind: "document" as const,
    name: "Scaling document",
    createdBy: people.owner,
  });
  const files = [
    { id: createSafeId<"userFile">(), threadId, userId: people.owner },
    ...otherThreadIds.map((id) => ({
      id: createSafeId<"userFile">(),
      threadId: id,
      userId: people.otherOwner,
    })),
  ];
  await db.insert(userFiles).values(
    files.map((file) => ({
      ...file,
      fileName: "scaling.txt",
      mimeType: PLAIN_TEXT_MIME_TYPE,
      sizeBytes: 1,
      sha256Hex: "0".repeat(64),
      s3Key: createUserFileKey({
        fileId: file.id,
        mimeType: PLAIN_TEXT_MIME_TYPE,
        organizationId,
      }),
    })),
  );
  await db.insert(chatFileDocuments).values(
    files.map(({ id }) => ({
      userFileId: id,
      workspaceId,
      entityId: documentId,
    })),
  );

  const contextOf = (userId: SafeId<"user">, input: Record<string, unknown>) =>
    asTestRaw<Record<string, unknown> & { request: Request; route: string }>({
      ...input,
      memberRole: sessionMemberRole("member"),
      recordAuditEvent: auditRecorderDouble(),
      request: new Request("https://example.test/v1/chat/threads/shares"),
      route: "/v1/chat/threads/:threadId/shares",
      safeDb: createSafeDb(
        markRlsDatabase(db),
        [workspaceId],
        organizationId,
        userId,
      ),
      // The receipt of a repeated create is claimed in a scope of its own.
      scopedDb: createMembershipScopedDb(markRlsDatabase(db), {
        organizationId,
        serverValidatedWorkspaceIds: [workspaceId],
        userId,
      }),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
    });

  return {
    commentId,
    contextOf,
    people,
    questionId,
    rewriteId,
    threadId,
    cleanup: async () => {
      await db.delete(userFiles).where(
        inArray(
          userFiles.id,
          files.map(({ id }) => id),
        ),
      );
      await db
        .delete(chatThreads)
        .where(inArray(chatThreads.id, [threadId, ...otherThreadIds]));
      await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(inArray(user.id, Object.values(people)));
    },
  };
};

type ChatThreadSharesFixture = Awaited<
  ReturnType<typeof seedChatThreadSharesScaling>
>;

const measureShareRequest = async (invoke: () => Promise<unknown>) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const response = await invoke();
    if (response instanceof HttpStatusResponse) {
      return panic("Chat thread share scaling requires success");
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response)),
    };
  });

/**
 * In this order against one fixture: each step leaves the state the next one
 * needs (the colleague's share exists before they leave it, the matter share
 * before it is removed).
 */
export const chatThreadShareScalingScenarios = [
  {
    name: "chat message rewrite read",
    definition: getMessageRewrite,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await getMessageRewrite.handler(
            asTestRaw<Parameters<typeof getMessageRewrite.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: {
                  threadId: fixture.threadId,
                  messageId: fixture.questionId,
                  rewriteId: fixture.rewriteId,
                },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat file document list",
    definition: listChatFileDocuments,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await listChatFileDocuments.handler(
            asTestRaw<Parameters<typeof listChatFileDocuments.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: { threadId: fixture.threadId },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat thread share list",
    definition: listChatThreadShares,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await listChatThreadShares.handler(
            asTestRaw<Parameters<typeof listChatThreadShares.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: { threadId: fixture.threadId },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat comment list",
    definition: listThreadComments,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await listThreadComments.handler(
            asTestRaw<Parameters<typeof listThreadComments.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: { threadId: fixture.threadId },
                query: {},
              }),
            ),
          ),
      ),
  },
  {
    name: "people a chat comment can name",
    definition: listThreadPeople,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await listThreadPeople.handler(
            asTestRaw<Parameters<typeof listThreadPeople.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: { threadId: fixture.threadId },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat comment create",
    definition: createThreadComment,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await createThreadComment.handler(
            asTestRaw<Parameters<typeof createThreadComment.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: {
                  threadId: fixture.threadId,
                  messageId: fixture.questionId,
                },
                body: {
                  body: "@Scaling member",
                  mentions: [
                    { userId: fixture.people.departing, start: 0, end: 15 },
                  ],
                },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat comment update",
    definition: updateThreadComment,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await updateThreadComment.handler(
            asTestRaw<Parameters<typeof updateThreadComment.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: {
                  threadId: fixture.threadId,
                  commentId: fixture.commentId,
                },
                body: { body: "Settled.", mentions: [] },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat comment delete",
    definition: deleteThreadComment,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await deleteThreadComment.handler(
            asTestRaw<Parameters<typeof deleteThreadComment.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: {
                  threadId: fixture.threadId,
                  commentId: fixture.commentId,
                },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat thread share create",
    definition: shareChatThread,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await shareChatThread.handler(
            asTestRaw<Parameters<typeof shareChatThread.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: { threadId: fixture.threadId },
                body: { userId: fixture.people.colleague, role: "view" },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat thread share leave",
    definition: leaveChatThread,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await leaveChatThread.handler(
            asTestRaw<Parameters<typeof leaveChatThread.handler>[0]>(
              fixture.contextOf(fixture.people.colleague, {
                params: { threadId: fixture.threadId },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat comment that shares its chat",
    definition: createSharingThreadComment,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await createSharingThreadComment.handler(
            asTestRaw<Parameters<typeof createSharingThreadComment.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: {
                  threadId: fixture.threadId,
                  messageId: fixture.questionId,
                },
                body: {
                  body: "@Scaling member",
                  mentions: [
                    { userId: fixture.people.colleague, start: 0, end: 15 },
                  ],
                  shareWith: [fixture.people.colleague],
                },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat thread member share remove",
    definition: removeChatThreadParticipant,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await removeChatThreadParticipant.handler(
            asTestRaw<
              Parameters<typeof removeChatThreadParticipant.handler>[0]
            >(
              fixture.contextOf(fixture.people.owner, {
                params: {
                  threadId: fixture.threadId,
                  userId: fixture.people.departing,
                },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat thread matter share set",
    definition: setChatThreadMatterShare,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await setChatThreadMatterShare.handler(
            asTestRaw<Parameters<typeof setChatThreadMatterShare.handler>[0]>(
              fixture.contextOf(fixture.people.owner, {
                params: { threadId: fixture.threadId },
                body: { role: "view" },
              }),
            ),
          ),
      ),
  },
  {
    name: "chat thread matter share remove",
    definition: removeChatThreadMatterShare,
    measure: async (fixture: ChatThreadSharesFixture) =>
      await measureShareRequest(
        async () =>
          await removeChatThreadMatterShare.handler(
            asTestRaw<
              Parameters<typeof removeChatThreadMatterShare.handler>[0]
            >(
              fixture.contextOf(fixture.people.owner, {
                params: { threadId: fixture.threadId },
              }),
            ),
          ),
      ),
  },
] as const;
