import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { arrayContains, asc, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import type { ChatTurnIntent } from "@stll/api-contract/chat-turn-request";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatTurns,
  entityDeletionCleanupRequests,
  userFiles,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  chatMessageFromPersisted,
  getChatAttachmentUrl,
  isChatAttachmentPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import type { ChatSendRequest } from "@/api/handlers/chat/chat-schema";
import { urlsOfMessage } from "@/api/handlers/chat/latest-user-urls";
import { createSendMessage } from "@/api/handlers/chat/send-message";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { AnnounceChatCommentsChange } from "@/api/lib/chat/comment-announcement";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { toDataUrl } from "@/api/lib/data-url";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { createChatStreamMock } from "@/api/tests/helpers/chat-stream-mock";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  asTestConnectorTools,
  asTestRaw,
} from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const streamChatMock = createChatStreamMock();
const announceCommentsChangeMock = mock<AnnounceChatCommentsChange>(
  () => undefined,
);
const loadExternalMcpToolsForTest = async () => {
  const close = async () => undefined;
  return {
    close,
    connectors: [],
    source: externalMcpToolsModule.createStellaMcpToolSource({
      accounts: new Map(),
      closeClients: close,
      sourceTools: {},
    }),
    tools: asTestConnectorTools({}),
  };
};

const sendMessage = createSendMessage({
  compactMessagesForContext,
  createRefRegistry: createChatRefRegistry,
  announceCommentsChange: announceCommentsChangeMock,
  flushSearchRepairs: async () => undefined,
  loadExternalMcpTools: loadExternalMcpToolsForTest,
  loadWebSearchProviders: async () => ({
    urlFetcher: null,
    webSearchProvider: null,
  }),
  rollbackSideEffects: rollbackUnpersistedChatSideEffects,
  streamResponse: streamChatMock,
  uploadMessageFiles: uploadMessageFilesWithRollback,
});
type SendMessageCtx = Parameters<typeof sendMessage.handler>[0];

const orgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
let fakeS3: FakeS3;
const seededThreadIds: SafeId<"chatThread">[] = [];
const cleanupRequestIds: SafeId<"entityDeletionCleanupRequest">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
  fakeS3 = startFakeS3();
});

beforeEach(() => {
  announceCommentsChangeMock.mockClear();
});

afterAll(async () => {
  fakeS3.stop();
  if (cleanupRequestIds.length > 0) {
    await testDb
      .delete(entityDeletionCleanupRequests)
      .where(inArray(entityDeletionCleanupRequests.id, cleanupRequestIds));
  }
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(userFiles)
      .where(inArray(userFiles.threadId, seededThreadIds));
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const seedThread = async ({
  messages,
}: {
  messages: {
    id: SafeId<"chatMessage">;
    role: "assistant" | "user";
    text: string;
  }[];
}): Promise<SafeId<"chatThread">> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Regeneration integration test",
    userId: ids.userA1,
    workspaceId: null,
  });
  await testDb.insert(chatMessages).values(
    messages.map(({ id, role, text }, index) => ({
      content: toPersistedChatMessageContentV3({
        data: [{ content: text, type: "text" }],
      }),
      createdAt: new Date(Date.parse("2026-08-03T12:00:00.000Z") + index),
      id,
      role,
      threadId,
      userId: ids.userA1,
      workspaceId: null,
    })),
  );
  return threadId;
};

/** The turn intent each kind of send carries; a new message carries none. */
const SEND_TURN_INTENT = {
  edit: CHAT_TURN_INTENT.edit,
  newMessage: undefined,
  regenerate: CHAT_TURN_INTENT.regenerate,
} as const satisfies Record<string, ChatTurnIntent | undefined>;

const createContext = ({
  message,
  threadId,
  send = "regenerate",
}: {
  message: ChatSendRequest["message"];
  threadId: SafeId<"chatThread">;
  send?: keyof typeof SEND_TURN_INTENT;
}): SendMessageCtx => {
  const turnIntent = SEND_TURN_INTENT[send];
  const forwardedProps = {
    contextMatterIds: [],
    message,
    runId: `run-${message.id}`,
    sendMode: CHAT_SEND_MODE.rawOverride,
    threadId,
    // An edit names the message it rewrites; a regeneration names it only
    // as the message it carries.
    ...(turnIntent === CHAT_TURN_INTENT.edit
      ? { truncateAfterMessageId: message.id }
      : {}),
    ...(turnIntent === undefined ? {} : { turnIntent }),
  };
  return asTestRaw<SendMessageCtx>({
    body: {
      threadId,
      runId: forwardedProps.runId,
      state: {},
      messages: [message],
      tools: [],
      context: [],
      forwardedProps,
      data: forwardedProps,
    },
    createAuditRecorder: () => async () => {},
    getAccessibleWorkspaces: async () => [
      { id: ids.wsA1, status: "active" },
      { id: ids.wsA2, status: "active" },
    ],
    getActiveWorkspaceIds: async () => [ids.wsA1, ids.wsA2],
    getWorkspaceAccess: async () => null,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter({ orgAIConfig }),
    pinServerValidatedWorkspaceId: () => false,
    recordAuditEvent: async () => {},
    request: new Request("http://localhost/v1/chat"),
    route: "/v1/chat" satisfies ApiRoutePath,
    headers: {},
    safeDb,
    scopedDb,
    set: { headers: {}, status: 200 },
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
  });
};

describe("explicit chat regeneration", () => {
  test("replaces the stale assistant tail and claims a fresh turn", async () => {
    const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const staleAssistantMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const threadId = await seedThread({
      messages: [
        { id: userMessageId, role: "user", text: "Draft an NDA" },
        {
          id: staleAssistantMessageId,
          role: "assistant",
          text: "Old draft",
        },
      ],
    });

    streamChatMock.mockClear();
    const result = await sendMessage.handler(
      createContext({
        message: {
          id: userMessageId,
          parts: [{ content: "Draft an NDA", type: "text" }],
          role: "user",
        },
        threadId,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect(streamChatMock).toHaveBeenCalledTimes(1);
    // Comments on the removed answer stand elsewhere now.
    expect(announceCommentsChangeMock.mock.calls).toEqual([
      [{ organizationId: ids.orgA, threadId, userId: ids.userA1 }],
    ]);

    const messages = await testDb
      .select({ id: chatMessages.id, role: chatMessages.role })
      .from(chatMessages)
      .where(eq(chatMessages.threadId, threadId))
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));
    expect(messages).toEqual([{ id: userMessageId, role: "user" }]);

    const turns = await testDb
      .select({
        executionId: chatTurns.executionId,
        status: chatTurns.status,
        userMessageId: chatTurns.userMessageId,
      })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId));
    expect(turns).toHaveLength(1);
    expect(turns.at(0)).toMatchObject({
      status: "running",
      userMessageId,
    });
    expect(turns.at(0)?.executionId).not.toBeNull();
  });

  test("a plain send removes no message and announces no change of comments", async () => {
    const threadId = await seedThread({
      messages: [
        {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          role: "user",
          text: "Draft an NDA",
        },
        {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          role: "assistant",
          text: "First draft",
        },
      ],
    });

    const result = await sendMessage.handler(
      createContext({
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [{ content: "Shorten it", type: "text" }],
          role: "user",
        },
        send: "newMessage",
        threadId,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect(
      await testDb
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, threadId)),
    ).toHaveLength(3);
    expect(announceCommentsChangeMock).not.toHaveBeenCalled();
  });

  test("rejects regenerating an older user turn without deleting its tail", async () => {
    const olderUserMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const assistantMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const latestUserMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const threadId = await seedThread({
      messages: [
        { id: olderUserMessageId, role: "user", text: "First request" },
        { id: assistantMessageId, role: "assistant", text: "First answer" },
        { id: latestUserMessageId, role: "user", text: "Second request" },
      ],
    });

    streamChatMock.mockClear();
    const result = await sendMessage.handler(
      createContext({
        message: {
          id: olderUserMessageId,
          parts: [{ content: "First request", type: "text" }],
          role: "user",
        },
        threadId,
      }),
    );

    expect(result).toEqual({
      code: 409,
      response: { message: "Only the latest user turn can be regenerated" },
    });
    expect(streamChatMock).not.toHaveBeenCalled();
    expect(
      await testDb
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, threadId)),
    ).toHaveLength(3);
  });

  test("answers the stored message, whatever text the client sends with it", async () => {
    const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const storedText = "Shrň https://zadana-adresa.invalid/clanky/plne-moci";
    const threadId = await seedThread({
      messages: [
        { id: userMessageId, role: "user", text: storedText },
        {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          role: "assistant",
          text: "Old summary",
        },
      ],
    });

    streamChatMock.mockClear();
    const result = await sendMessage.handler(
      createContext({
        message: {
          id: userMessageId,
          parts: [
            {
              content: "Shrň https://vlozena-adresa.invalid/sber",
              type: "text",
            },
          ],
          role: "user",
        },
        threadId,
      }),
    );
    expect(result).toBeInstanceOf(Response);

    const stored = await testDb
      .select({
        content: chatMessages.content,
        id: chatMessages.id,
        role: chatMessages.role,
      })
      .from(chatMessages)
      .where(eq(chatMessages.id, userMessageId));
    const message = chatMessageFromPersisted(
      stored.at(0) ?? panic("The regenerated message stays stored"),
    );
    expect(message.parts).toEqual([{ content: storedText, type: "text" }]);
    // The links a later turn may read are still the ones the author wrote.
    expect(urlsOfMessage(message)).toEqual([
      "https://zadana-adresa.invalid/clanky/plne-moci",
    ]);
  });

  test("stores nothing from a file part the regenerated message carries", async () => {
    const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const threadId = await seedThread({
      messages: [
        { id: userMessageId, role: "user", text: "Summarize the lease" },
        {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          role: "assistant",
          text: "Old summary",
        },
      ],
    });
    const writesBefore = storedObjectWrites();

    streamChatMock.mockClear();
    await sendMessage.handler(
      createContext({
        message: {
          id: userMessageId,
          parts: [
            { content: "Summarize the lease", type: "text" },
            attachedTextFile("The tenant pays monthly."),
          ],
          role: "user",
        },
        threadId,
      }),
    );

    expect(storedObjectWrites()).toBe(writesBefore);
    expect(await storedFileIds(threadId)).toEqual([]);
    expect(await storedAttachmentUrls(userMessageId)).toEqual([]);
  });

  test("stores a file part an edit adds", async () => {
    const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const threadId = await seedThread({
      messages: [
        { id: userMessageId, role: "user", text: "Summarize the lease" },
        {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          role: "assistant",
          text: "Old summary",
        },
      ],
    });
    const writesBefore = storedObjectWrites();

    streamChatMock.mockClear();
    const result = await sendMessage.handler(
      createContext({
        message: {
          id: userMessageId,
          parts: [
            { content: "Summarize this lease", type: "text" },
            attachedTextFile("The tenant pays monthly."),
          ],
          role: "user",
        },
        threadId,
        send: "edit",
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect(storedObjectWrites()).toBe(writesBefore + 1);
    const fileIds = await storedFileIds(threadId);
    expect(fileIds).toHaveLength(1);
    expect(await storedAttachmentUrls(userMessageId)).toEqual(
      fileIds.map((id) => toUserFileUrl(id)),
    );
  });

  test("removes the files of a send that stores no message", async () => {
    const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const threadId = await seedThread({
      messages: [
        { id: userMessageId, role: "user", text: "Summarize the lease" },
      ],
    });
    const requestsBefore = fakeS3.requests.length;

    streamChatMock.mockClear();
    // A plain send of a message the thread already stores writes nothing.
    await sendMessage.handler(
      createContext({
        message: {
          id: userMessageId,
          parts: [
            { content: "Summarize the lease", type: "text" },
            attachedTextFile("The tenant pays monthly."),
          ],
          role: "user",
        },
        send: "newMessage",
        threadId,
      }),
    );

    // The send stored the file before it read the thread; its rollback
    // removed the row and handed the object to the deletion cleanup.
    const uploadedKeys = fakeS3.requests
      .slice(requestsBefore)
      .flatMap(({ key, method }) => (method === "PUT" ? [key] : []));
    expect(uploadedKeys).toHaveLength(1);
    expect(await storedFileIds(threadId)).toEqual([]);
    const cleanups = await testDb
      .select({ id: entityDeletionCleanupRequests.id })
      .from(entityDeletionCleanupRequests)
      .where(arrayContains(entityDeletionCleanupRequests.s3Keys, uploadedKeys));
    expect(cleanups).toHaveLength(1);
    cleanupRequestIds.push(...cleanups.map(({ id }) => id));
    expect(await storedAttachmentUrls(userMessageId)).toEqual([]);
  });
});

const storedObjectWrites = () =>
  fakeS3.requests.filter(({ method }) => method === "PUT").length;

const attachedTextFile = (text: string) =>
  ({
    type: "document",
    source: {
      type: "url",
      value: toDataUrl(new TextEncoder().encode(text), "text/plain"),
      mimeType: "text/plain",
    },
    metadata: { filename: "lease.txt" },
  }) as const;

const storedFileIds = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ id: userFiles.id })
      .from(userFiles)
      .where(eq(userFiles.threadId, threadId))
  ).map(({ id }) => id);

/** The attachment URLs of the stored message, as the thread reloads it. */
const storedAttachmentUrls = async (messageId: SafeId<"chatMessage">) => {
  const [row] = await testDb
    .select({
      content: chatMessages.content,
      id: chatMessages.id,
      role: chatMessages.role,
    })
    .from(chatMessages)
    .where(eq(chatMessages.id, messageId));
  if (row === undefined) {
    return panic("The regenerated message is no longer stored");
  }
  return chatMessageFromPersisted(row).parts.flatMap((part) =>
    isChatAttachmentPart(part) ? [getChatAttachmentUrl(part)] : [],
  );
};
