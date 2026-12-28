import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_THREAD_PARTICIPANT_ROLE } from "@stll/api-contract/chat-thread-shares";

import type { SafeDb } from "@/api/db/safe-db";
import { chatMessages, chatThreads, chatThreadShares } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { loadResolvedThreadMessagePage } from "@/api/handlers/chat/file-thread-shared";
import getMessages from "@/api/handlers/chat/messages/list";
import getOlderMessages from "@/api/handlers/chat/older-messages/list";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { NO_STORED_CHAT_RUN_TARGET } from "@/api/lib/chat/run-target";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createOrganizationScopedTestDb,
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let database: TestDatabase;
let ids: TestIds;
const threads: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  database = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await database.delete(chatThreads).where(inArray(chatThreads.id, threads));
  await releaseRlsFixture();
});

const PAGE = LIMITS.chatMessagesPageSizeDefault;

/**
 * A thread of two pages whose share has ended: its former co-worker wrote one
 * message on each of `coworkerPages`, the owner the rest. Every message holds
 * what only its author is shown.
 */
const formerlySharedThread = async (
  coworkerPages: readonly ("oldest" | "newest")[],
) => {
  const threadId = createSafeId<"chatThread">();
  threads.push(threadId);
  await database.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Lease review",
  });
  await database.insert(chatThreadShares).values({
    threadId,
    organizationId: ids.orgA,
    invitedByUserId: ids.userA1,
    targetKind: "member",
    userId: ids.userA2,
    role: CHAT_THREAD_PARTICIPANT_ROLE.cowork,
  });
  const written = Array.from({ length: PAGE * 2 }, (_, index) => ({
    id: createSafeId<"chatMessage">(),
    // The second message of the page.
    userId:
      index % PAGE === 1 &&
      coworkerPages.includes(index < PAGE ? "oldest" : "newest")
        ? ids.userA2
        : ids.userA1,
    createdAt: new Date(Date.UTC(2026, 4, 1, 0, 0, index)),
  }));
  await database.insert(chatMessages).values(
    written.map((message) => ({
      ...message,
      threadId,
      role: "user" as const,
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Clause 4" }],
        metadata: { localRunNotices: [{ kind: "agent_notice" }] },
      }),
    })),
  );
  await database
    .delete(chatThreadShares)
    .where(eq(chatThreadShares.threadId, threadId));
  const byOwner = written.map(({ id, userId }) => ({
    id,
    whole: userId === ids.userA1,
  }));
  return {
    threadId,
    newest: byOwner.slice(PAGE),
    oldest: byOwner.slice(0, PAGE),
  };
};

/** Which of `messages` hold what only their author is shown. */
const wholeOf = (
  messages: readonly { id: string; metadata?: { localRunNotices?: unknown } }[],
) =>
  messages.map(({ id, metadata }) => ({
    id,
    whole: metadata?.localRunNotices !== undefined,
  }));

const ownerSafeDb = () =>
  asTestRaw<SafeDb>(createSafeDb(database, [], ids.orgA, ids.userA1));

const ownerContext = () => ({
  audit: NO_AUDIT,
  scopedDb: createOrganizationScopedTestDb(database, {
    organizationId: ids.orgA,
    userId: ids.userA1,
  }),
  getWorkspaceAccess: async () => await Promise.resolve(null),
  memberRole: sessionMemberRole("member"),
  safeDb: ownerSafeDb(),
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
});

/** The thread's newest and its older page, as its owner reads them. */
const pagesOf = async (threadId: SafeId<"chatThread">) => {
  const first = await getMessages.handler(
    createTestHandlerContext<Parameters<typeof getMessages.handler>[0]>({
      ...ownerContext(),
      route: "/v1/chat/threads/:threadId/messages",
      params: { threadId },
      query: {},
    }),
  );
  if (!("messages" in first) || first.olderCursor === null) {
    throw new TypeError("The thread's first page was not read");
  }
  const older = await getOlderMessages.handler(
    createTestHandlerContext<Parameters<typeof getOlderMessages.handler>[0]>({
      ...ownerContext(),
      route: "/v1/chat/threads/:threadId/messages/older",
      params: { threadId },
      query: { before: first.olderCursor },
    }),
  );
  if (!("messages" in older)) {
    throw new TypeError("The thread's older page was not read");
  }
  return { first, older };
};

test("a page keeps a former co-worker's messages as a reader sees them, and the owner's own whole", async () => {
  const { newest, oldest, threadId } = await formerlySharedThread([
    "oldest",
    "newest",
  ]);
  const { first, older } = await pagesOf(threadId);
  expect(wholeOf(first.messages)).toEqual(newest);
  expect(wholeOf(older.messages)).toEqual(oldest);
});

test("an older page names its authors when the newest is the owner's alone", async () => {
  const { newest, oldest, threadId } = await formerlySharedThread(["oldest"]);
  const { first, older } = await pagesOf(threadId);
  expect(first.access).toMatchObject({ sharing: "private" });
  expect(first.authorship).toEqual({ type: "owner" });
  expect(wholeOf(first.messages)).toEqual(newest);
  expect(older.authorship).toMatchObject({
    type: "members",
    authors: oldest.map(({ id, whole }) => ({
      messageId: id,
      author: { id: whole ? ids.userA1 : ids.userA2 },
    })),
  });
  expect(wholeOf(older.messages)).toEqual(oldest);
});

test("so does the page of a file's thread", async () => {
  const { newest, threadId } = await formerlySharedThread(["newest"]);
  const page = await ownerSafeDb()(
    async (tx) =>
      await loadResolvedThreadMessagePage({
        tx,
        userId: ids.userA1,
        organizationId: ids.orgA,
        orgAIConfig: null,
        webSearchAvailable: false,
        thread: {
          id: threadId,
          chatModel: null,
          chatReasoningEffort: null,
          ...NO_STORED_CHAT_RUN_TARGET,
          contextMatterIds: [],
          usedAnonymization: false,
          webSearchEnabled: false,
        },
      }),
  );
  expect(wholeOf(page.unwrap().messages)).toEqual(newest);
});
