import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, arrayContains, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import {
  CHAT_ANSWER_AGAIN_ERROR_CODE,
  CHAT_THREAD_NOT_FOUND_ERROR_CODE,
} from "@stll/api-contract";
import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import { chatCloudRunTarget } from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import {
  CHAT_THREAD_EXPECTATION,
  CHAT_THREAD_PLACEHOLDER_TITLE,
} from "@stll/api-contract/chat-thread-state";
import type { ChatThreadExpectation } from "@stll/api-contract/chat-thread-state";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import type { ChatTurnIntent } from "@stll/api-contract/chat-turn-request";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  chatMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
  entityDeletionCleanupRequests,
  userFiles,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  type ChatSendRequest,
  sendMessageBodySchema,
} from "@/api/handlers/chat/chat-schema";
import { createSendMessage } from "@/api/handlers/chat/send-message";
import type { SendMessageDependencies } from "@/api/handlers/chat/send-message";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import deleteThread from "@/api/handlers/chat/threads/delete";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { toDataUrl } from "@/api/lib/data-url";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { startExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import {
  answerAgainContext,
  answerTo,
  asks,
  LAW,
  refusalOf,
  refused,
  says,
  SIDE,
} from "@/api/tests/helpers/answer-again-chats";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { createChatStreamMock } from "@/api/tests/helpers/chat-stream-mock";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
} from "@/api/tests/helpers/handler-context";
import { storeAnswerMatter } from "@/api/tests/helpers/stored-answer-matters";
import {
  asTestConnectorTools,
  asTestRaw,
} from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * A send carries the matters its chat draws from and where its turns run. The
 * chat takes them with the message that carries them: a refused message leaves
 * the settings and the audit log as they were. The first message of a chat
 * opened before it decides more (its title, its skill), by the same rule.
 */

const testState = createTestState({ file: import.meta.path, config: env });
const streamChatMock = createChatStreamMock();
const AUTO = chatCloudRunTarget("auto");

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

const DEPENDENCIES = {
  compactMessagesForContext,
  createRefRegistry: createChatRefRegistry,
  announceCommentsChange: () => undefined,
  flushSearchRepairs: async () => undefined,
  loadExternalMcpTools: async () => {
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
  },
  loadWebSearchProviders: async () => ({
    urlFetcher: null,
    webSearchProvider: null,
  }),
  rollbackSideEffects: rollbackUnpersistedChatSideEffects,
  streamResponse: streamChatMock,
  uploadMessageFiles: uploadMessageFilesWithRollback,
} satisfies SendMessageDependencies;

type SendMessageCtx = Parameters<
  ReturnType<typeof createSendMessage>["handler"]
>[0];

let testDb: TestDatabase;
let ids: TestIds;
let fakeS3: FakeS3;
const threadIds: SafeId<"chatThread">[] = [];
const auditRunIds: string[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  fakeS3 = startFakeS3();
});

afterAll(async () => {
  const uploadedKeys = fakeS3.requests.flatMap(({ key, method }) =>
    method === "PUT" ? [key] : [],
  );
  fakeS3.stop();
  for (const key of uploadedKeys) {
    await testDb
      .delete(entityDeletionCleanupRequests)
      .where(arrayContains(entityDeletionCleanupRequests.s3Keys, [key]));
  }
  if (auditRunIds.length > 0) {
    await testDb.delete(auditLogs).where(inArray(auditLogs.runId, auditRunIds));
  }
  if (threadIds.length > 0) {
    await testDb
      .delete(userFiles)
      .where(inArray(userFiles.threadId, threadIds));
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  }
  await releaseRlsFixture();
});

const newThreadId = () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  threadIds.push(threadId);
  return threadId;
};

const userMessage = (
  content: string,
  id = toSafeId<"chatMessage">(Bun.randomUUIDv7()),
): ChatSendRequest["message"] => ({
  id,
  parts: [{ content, type: "text" }],
  role: "user",
});

const LEASE_FILE = { filename: "najem.txt", mimeType: "text/plain" };

const withFile = (
  message: ChatSendRequest["message"],
  { filename, mimeType }: { filename: string; mimeType: string } = LEASE_FILE,
): ChatSendRequest["message"] => ({
  ...message,
  parts: [
    ...message.parts,
    {
      type: "document",
      source: {
        type: "url",
        value: toDataUrl(
          new TextEncoder().encode("Nájemce platí měsíčně."),
          mimeType,
        ),
        mimeType,
      },
      metadata: { filename },
    },
  ],
});

/** The settings changes a send committed to `audit_logs`, one per audit entry. */
const settingsAudit = (userId: SafeId<"user">) => {
  const runId = `audit-${Bun.randomUUIDv7()}`;
  auditRunIds.push(runId);
  const record = createAuditRecorder({
    execution: {
      performer: { type: "user", id: userId },
      runId,
      trigger: { type: "direct" },
    },
    organizationId: ids.orgA,
    request: new Request("http://localhost/v1/chat"),
    server: null,
    userId,
    workspaceId: null,
  });
  const read = async () =>
    (
      await testDb
        .select({ changes: auditLogs.changes })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.runId, runId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CHAT_THREAD),
          ),
        )
        .orderBy(auditLogs.createdAt)
    )
      .map(({ changes }) => changes)
      .filter(
        (changes): changes is Record<string, unknown> =>
          changes !== null &&
          ("contextMatterIds" in changes ||
            "titleChanged" in changes ||
            "chatCloudApprovals" in changes ||
            "chatLocalRunTarget" in changes),
      );
  return { read, record };
};

const databasesOf = (
  userId: SafeId<"user">,
  workspaceIds = userId === ids.userA2 ? [ids.wsA2] : [ids.wsA1, ids.wsA2],
) => ({
  safeDb: asTestRaw<SafeDb>(
    createSafeDb(testDb, workspaceIds, ids.orgA, userId),
  ),
  scopedDb: driverScopedDb(
    createScopedDb(testDb, workspaceIds, ids.orgA, userId),
  ),
  workspaceIds,
});

type SendOptions = {
  /** The matters the sender can open; by default all of theirs. */
  accessible?: SafeId<"workspace">[];
  /** Names the send, so trying it again is the same one. */
  commandId?: string;
  dependencies?: Partial<SendMessageDependencies>;
  expectedThread?: ChatThreadExpectation;
  matters?: SafeId<"workspace">[];
  message: ChatSendRequest["message"];
  runTarget?: ChatRunTarget;
  sendMode?: ChatSendMode;
  threadId: SafeId<"chatThread">;
  turnIntent?: ChatTurnIntent;
  userId?: SafeId<"user">;
};

/** Sends through the real handler. An accepted turn keeps running. */
const send = async ({
  accessible,
  commandId,
  dependencies = {},
  expectedThread,
  matters,
  message,
  runTarget,
  sendMode = CHAT_SEND_MODE.rawOverride,
  threadId,
  turnIntent,
  userId = ids.userA1,
}: SendOptions) => {
  const { safeDb, scopedDb, workspaceIds } = databasesOf(userId, accessible);
  const audit = settingsAudit(userId);
  const forwardedProps = v.parse(sendMessageBodySchema, {
    message,
    runId: `run-${Bun.randomUUIDv7()}`,
    sendMode,
    threadId,
    ...(expectedThread === undefined ? {} : { expectedThread }),
    ...(matters === undefined ? {} : { contextMatterIds: matters }),
    ...(runTarget === undefined ? {} : { runTarget }),
    ...(turnIntent === undefined ? {} : { turnIntent }),
    ...(turnIntent === CHAT_TURN_INTENT.edit
      ? { truncateAfterMessageId: message.id }
      : {}),
  });
  const result: unknown = await createSendMessage({
    ...DEPENDENCIES,
    ...dependencies,
  }).handler(
    asTestRaw<SendMessageCtx>({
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
      createAuditRecorder: () => audit.record,
      getAccessibleWorkspaces: async () =>
        workspaceIds.map((id) => ({ id, status: "active" })),
      getActiveWorkspaceIds: async () => workspaceIds,
      getWorkspaceAccess: async () => null,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter({ orgAIConfig }),
      pinServerValidatedWorkspaceId: () => false,
      recordAuditEvent: audit.record,
      request: new Request("http://localhost/v1/chat"),
      route: "/v1/chat" satisfies ApiRoutePath,
      headers:
        commandId === undefined ? {} : { [CHAT_COMMAND_ID_HEADER]: commandId },
      safeDb,
      scopedDb,
      set: { headers: {}, status: 200 },
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
    }),
  );
  return { audited: await audit.read(), result };
};

const settingsOf = async (threadId: SafeId<"chatThread">) =>
  (await testDb.query.chatThreads.findFirst({
    where: { id: { eq: threadId } },
    columns: {
      chatCloudApprovals: true,
      chatLocalRunTarget: true,
      contextMatterIds: true,
    },
  })) ?? panic("The chat is gone");

const messageIdsOf = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ id: chatMessages.id })
      .from(chatMessages)
      .where(eq(chatMessages.threadId, threadId))
  ).map(({ id }) => id);

const fileCountOf = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ id: userFiles.id })
      .from(userFiles)
      .where(eq(userFiles.threadId, threadId))
  ).length;

/** A chat on the first matter whose reply is still running. */
const runningChat = async () => {
  const threadId = newThreadId();
  const question = userMessage("Shrň nájemní smlouvu");
  const { result } = await send({
    matters: [ids.wsA1],
    message: question,
    threadId,
  });
  expect(result).toBeInstanceOf(Response);
  return { question, threadId };
};

/** A chat on the first matter whose reply has ended. */
const settledChat = async () => {
  const chat = await runningChat();
  await testDb.delete(chatTurns).where(eq(chatTurns.threadId, chat.threadId));
  return chat;
};

/** A chat whose stored question waits for a request to take its turn. */
const untakenChat = async (matters: SafeId<"workspace">[]) => {
  const threadId = newThreadId();
  const text = "Shrň nájemní smlouvu";
  const question = userMessage(text);
  await testDb.insert(chatThreads).values({
    contextMatterIds: matters,
    id: threadId,
    organizationId: ids.orgA,
    title: text,
    userId: ids.userA1,
  });
  await testDb.insert(chatMessages).values({
    content: toPersistedChatMessageContentV3({
      data: [{ content: text, type: "text" }],
    }),
    id: toSafeId<"chatMessage">(question.id),
    role: "user",
    threadId,
    userId: ids.userA1,
  });
  await testDb.insert(chatTurns).values({
    leaseExpiresAt: sql`now() + interval '1 minute'`,
    organizationId: ids.orgA,
    status: "accepted",
    threadId,
    userId: ids.userA1,
    userMessageId: toSafeId<"chatMessage">(question.id),
  });
  return { question, threadId };
};

/** A chat a setting or a page opened, with no message yet. */
const emptyChat = async () => {
  const threadId = newThreadId();
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: CHAT_THREAD_PLACEHOLDER_TITLE,
    userId: ids.userA1,
  });
  return threadId;
};

const threadRowOf = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb.select().from(chatThreads).where(eq(chatThreads.id, threadId))
  ).at(0) ?? panic("The chat is gone");

const shareWithCoworker = async (threadId: SafeId<"chatThread">) => {
  await testDb.insert(chatThreadShares).values({
    invitedByUserId: ids.userA1,
    organizationId: ids.orgA,
    role: "cowork",
    targetKind: "member",
    threadId,
    userId: ids.userA2,
  });
};

/** As its owner deletes a chat. */
const deleteChat = async (threadId: SafeId<"chatThread">) => {
  const { safeDb, scopedDb } = databasesOf(ids.userA1);
  const deleted = await deleteThread.handler(
    createTestHandlerContext<Parameters<typeof deleteThread.handler>[0]>({
      audit: async () => undefined,
      getWorkspaceAccess: async () => null,
      params: { threadId },
      query: {},
      safeDb,
      scopedDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );
  expect(deleted).not.toHaveProperty("code");
};

const storedSettings = (
  contextMatterIds: SafeId<"workspace">[],
  chatCloudApprovals: "auto" | "full_auto" | null = null,
) => ({ chatCloudApprovals, chatLocalRunTarget: null, contextMatterIds });

/** The run target's audit change between two levels on stella's models. */
const levelChange = (old: string | null, next: string | null) => ({
  chatCloudApprovals: { new: next, old },
  chatLocalRunTarget: { new: null, old: null },
});

const scopeLockedOn = async (workspaceId: SafeId<"workspace">) => {
  const [matter] = await testDb
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return {
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked,
    matters: [matter ?? panic("The matter is gone")],
  };
};

describe("a refused message leaves its chat's settings as they were", () => {
  const WHILE_RUNNING = [
    {
      code: "chat_turn_running",
      name: "a new message",
      request: () => ({ message: userMessage("A co výpověď?") }),
    },
    {
      code: "chat_turn_running",
      name: "a retry",
      request: (question) => ({
        message: question,
        turnIntent: CHAT_TURN_INTENT.regenerate,
      }),
    },
    {
      code: "chat_turn_not_owned",
      name: "the same message again",
      request: (question) => ({ message: question }),
    },
    {
      code: "chat_edit_turn_running",
      name: "an edit",
      request: ({ id }) => ({
        message: userMessage("Shrň výpověď", toSafeId<"chatMessage">(id)),
        turnIntent: CHAT_TURN_INTENT.edit,
      }),
    },
  ] satisfies {
    code: string;
    name: string;
    request: (
      question: ChatSendRequest["message"],
    ) => Pick<SendOptions, "message" | "turnIntent">;
  }[];

  test.each(WHILE_RUNNING)(
    "$name while a reply runs",
    async ({ code, request }) => {
      const { question, threadId } = await runningChat();
      const { audited, result } = await send({
        ...request(question),
        matters: [ids.wsA2],
        runTarget: AUTO,
        threadId,
      });

      expect(result).toEqual(refused(409, code));
      expect(await settingsOf(threadId)).toEqual(storedSettings([ids.wsA1]));
      expect(audited).toEqual([]);
    },
  );

  test("an edit, when a reply starts after the edit was checked", async () => {
    const { question, threadId } = await settledChat();
    const { audited, result } = await send({
      dependencies: {
        uploadMessageFiles: async (options) => {
          const other = await send({
            message: userMessage("A co výpověď?"),
            threadId,
          });
          expect(other.result).toBeInstanceOf(Response);
          return await uploadMessageFilesWithRollback(options);
        },
      },
      matters: [ids.wsA2],
      message: userMessage(
        "Shrň výpověď",
        toSafeId<"chatMessage">(question.id),
      ),
      runTarget: AUTO,
      threadId,
      turnIntent: CHAT_TURN_INTENT.edit,
    });

    expect(result).toEqual(refused(409, "chat_edit_turn_running"));
    expect(await settingsOf(threadId)).toEqual(storedSettings([ids.wsA1]));
    expect(audited).toEqual([]);
  });

  const BEFORE_ACCEPTANCE: {
    dependencies: Partial<SendMessageDependencies>;
    name: string;
  }[] = [
    {
      dependencies: {
        uploadMessageFiles: async () =>
          Result.err(
            new HandlerError({ message: "The upload failed", status: 500 }),
          ),
      },
      name: "a failed upload",
    },
    {
      dependencies: {
        startAdmission: async () =>
          Result.err(
            new HandlerError({ message: "No execution is free", status: 500 }),
          ),
      },
      name: "a refused admission",
    },
  ];

  test.each(BEFORE_ACCEPTANCE)("$name", async ({ dependencies }) => {
    const { threadId } = await settledChat();
    const { audited, result } = await send({
      dependencies,
      matters: [ids.wsA2],
      message: userMessage("A co výpověď?"),
      runTarget: AUTO,
      threadId,
    });

    expect(result).toMatchObject({ code: 500 });
    expect(await settingsOf(threadId)).toEqual(storedSettings([ids.wsA1]));
    expect(audited).toEqual([]);
  });

  test.each(BEFORE_ACCEPTANCE)(
    "$name of a chat's first message",
    async ({ dependencies }) => {
      const threadId = await emptyChat();
      const before = await threadRowOf(threadId);
      const { audited, result } = await send({
        dependencies,
        matters: [ids.wsA2],
        message: userMessage("Shrň nájemní smlouvu"),
        runTarget: AUTO,
        threadId,
      });

      expect(result).toMatchObject({ code: 500 });
      expect(await threadRowOf(threadId)).toEqual(before);
      expect(audited).toEqual([]);
    },
  );

  test("a chat's first message, when another one is stored before it", async () => {
    const threadId = await emptyChat();
    const { audited, result } = await send({
      dependencies: {
        uploadMessageFiles: async (options) => {
          const other = await send({
            matters: [ids.wsA1],
            message: userMessage("A co výpověď?"),
            threadId,
          });
          expect(other.result).toBeInstanceOf(Response);
          expect(other.audited).toEqual([
            {
              contextMatterIds: { new: [ids.wsA1], old: [] },
              titleChanged: { new: true, old: false },
            },
          ]);
          return await uploadMessageFilesWithRollback(options);
        },
      },
      matters: [ids.wsA2],
      message: userMessage("Shrň nájemní smlouvu"),
      runTarget: AUTO,
      threadId,
    });

    expect(result).toMatchObject({ code: 409 });
    expect(await threadRowOf(threadId)).toMatchObject({
      ...storedSettings([ids.wsA1]),
      title: "A co výpověď?",
    });
    expect(audited).toEqual([]);
  });

  test("a stored message sent again anonymized, while its reply runs", async () => {
    const { question, threadId } = await runningChat();
    const before = await threadRowOf(threadId);
    const { audited, result } = await send({
      message: question,
      sendMode: CHAT_SEND_MODE.anonymized,
      threadId,
    });

    expect(result).toEqual(refused(409, "chat_turn_not_owned"));
    expect(await threadRowOf(threadId)).toEqual(before);
    expect(audited).toEqual([]);
  });

  test("a stored message sent again with a matter someone the chat is shared with cannot open", async () => {
    const { question, threadId } = await untakenChat([]);
    await shareWithCoworker(threadId);
    const { audited, result } = await send({
      matters: [ids.wsA1],
      message: question,
      runTarget: AUTO,
      threadId,
    });

    expect(result).toMatchObject({
      code: 409,
      response: await scopeLockedOn(ids.wsA1),
    });
    expect(await settingsOf(threadId)).toEqual(storedSettings([]));
    expect(
      await testDb
        .select({ status: chatTurns.status })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId)),
    ).toEqual([{ status: "accepted" }]);
    expect(audited).toEqual([]);
  });

  test("a stored message sent again to a chat deleted meanwhile", async () => {
    const { question, threadId } = await untakenChat([ids.wsA1]);
    const { audited, result } = await send({
      dependencies: {
        startAdmission: async (options) => {
          await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
          return await startExecutionAdmission(options);
        },
      },
      matters: [ids.wsA2],
      message: question,
      threadId,
    });

    expect(result).toMatchObject({
      code: 404,
      response: { message: "Chat thread not found" },
    });
    expect(audited).toEqual([]);
  });

  test("a new message to a chat deleted meanwhile", async () => {
    const { threadId } = await settledChat();
    await streamChatMock.settleRuns();
    const { audited, result } = await send({
      dependencies: {
        startAdmission: async (options) => {
          await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
          return await startExecutionAdmission(options);
        },
      },
      matters: [ids.wsA2],
      message: userMessage("A co výpověď?"),
      runTarget: AUTO,
      threadId,
    });

    expect(result).toEqual(refused(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE));
    expect(audited).toEqual([]);
  });

  test.each([
    {
      name: "a new message",
      open: async () => ({
        ...(await settledChat()),
        question: userMessage("A co výpověď?"),
      }),
    },
    {
      name: "a stored message sent again",
      open: async () => await untakenChat([ids.wsA1]),
    },
  ])(
    "$name with a file, to a chat deleted once the file was uploaded",
    async ({ open }) => {
      const { question, threadId } = await open();
      await streamChatMock.settleRuns();
      const uploadsBefore = fakeS3.requests.length;
      const { result } = await send({
        dependencies: {
          uploadMessageFiles: async (options) => {
            const uploaded = await uploadMessageFilesWithRollback(options);
            expect(await fileCountOf(threadId)).toBe(1);
            await deleteChat(threadId);
            return uploaded;
          },
        },
        message: withFile(question),
        threadId,
      });

      expect(result).toMatchObject({
        code: 404,
        response: { message: "Chat thread not found" },
      });
      expect(await fileCountOf(threadId)).toBe(0);
      const uploadedKeys = fakeS3.requests
        .slice(uploadsBefore)
        .flatMap(({ key, method }) => (method === "PUT" ? [key] : []));
      expect(uploadedKeys).not.toEqual([]);
      const removals = await testDb
        .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
        .from(entityDeletionCleanupRequests);
      expect(removals.flatMap(({ s3Keys }) => s3Keys)).toEqual(
        expect.arrayContaining(uploadedKeys),
      );
    },
  );

  test("a new message with a matter someone the chat is shared with cannot open", async () => {
    const threadId = newThreadId();
    await send({
      matters: [],
      message: userMessage("Shrň výpověď"),
      threadId,
    });
    await testDb.delete(chatTurns).where(eq(chatTurns.threadId, threadId));
    await shareWithCoworker(threadId);
    const messagesBefore = await messageIdsOf(threadId);
    const uploadsBefore = fakeS3.requests.length;

    const { audited, result } = await send({
      matters: [ids.wsA1],
      message: withFile(userMessage("Shrň nájemní smlouvu")),
      runTarget: AUTO,
      threadId,
    });

    expect(result).toMatchObject({
      code: 409,
      response: await scopeLockedOn(ids.wsA1),
    });
    const uploadedKeys = fakeS3.requests
      .slice(uploadsBefore)
      .flatMap(({ key, method }) => (method === "PUT" ? [key] : []));
    expect(uploadedKeys).not.toEqual([]);
    expect(await fileCountOf(threadId)).toBe(0);
    const removals = await testDb
      .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
      .from(entityDeletionCleanupRequests);
    expect(removals.flatMap(({ s3Keys }) => s3Keys)).toEqual(
      expect.arrayContaining(uploadedKeys),
    );
    // The chat stays, so its log says what became of the file.
    expect(
      await testDb
        .select({ id: auditLogs.id })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, AUDIT_ACTION.DELETE),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CHAT_FILE),
            sql`${auditLogs.metadata} ->> 'threadId' = ${threadId}`,
          ),
        ),
    ).toHaveLength(1);
    expect(await messageIdsOf(threadId)).toEqual(messagesBefore);
    expect(await settingsOf(threadId)).toEqual(storedSettings([]));
    expect(
      await testDb
        .select({ id: chatTurns.id })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId)),
    ).toEqual([]);
    expect(audited).toEqual([]);
  });

  test("an edit below an answer that read a matter someone the chat is shared with cannot open", async () => {
    const threadId = newThreadId();
    await send({
      matters: [],
      message: userMessage("Jaké mám otevřené spisy?"),
      threadId,
    });
    await testDb.delete(chatTurns).where(eq(chatTurns.threadId, threadId));
    const answerId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    await testDb.insert(chatMessages).values({
      content: toPersistedChatMessageContentV3({
        data: [{ content: "Jeden, nájem kanceláře.", type: "text" }],
      }),
      id: answerId,
      role: "assistant",
      threadId,
      userId: ids.userA1,
    });
    await storeAnswerMatter({
      messageId: answerId,
      testDb,
      workspaceId: ids.wsA1,
    });
    const question = userMessage("Kdy končí?");
    await send({ message: question, threadId });
    await testDb.delete(chatTurns).where(eq(chatTurns.threadId, threadId));
    await shareWithCoworker(threadId);
    const messagesBefore = await messageIdsOf(threadId);

    const { audited, result } = await send({
      message: userMessage(
        "Kdy končí nájem?",
        toSafeId<"chatMessage">(question.id),
      ),
      runTarget: AUTO,
      threadId,
      turnIntent: CHAT_TURN_INTENT.edit,
    });

    expect(result).toMatchObject({
      code: 409,
      response: await scopeLockedOn(ids.wsA1),
    });
    expect(await messageIdsOf(threadId)).toEqual(messagesBefore);
    expect(await settingsOf(threadId)).toEqual(storedSettings([]));
    expect(audited).toEqual([]);
  });
});

describe("the first message of a chat that does not exist yet, refused before it is stored", () => {
  const NO_EXECUTION_FREE = "No execution is free";
  const refuseAdmission = async () =>
    Result.err(new HandlerError({ message: NO_EXECUTION_FREE, status: 500 }));

  const chatsStored = async (threadId: SafeId<"chatThread">) =>
    await testDb.$count(chatThreads, eq(chatThreads.id, threadId));

  /** What happened to the chat itself, as the audit log tells it. */
  const chatAudit = async (threadId: SafeId<"chatThread">) =>
    (
      await testDb
        .select({ action: auditLogs.action })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.resourceId, threadId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CHAT_THREAD),
          ),
        )
        .orderBy(auditLogs.createdAt, auditLogs.id)
    ).map(({ action }) => action);

  test.each([
    {
      dependencies: {},
      message: "Failed to store chat attachment",
      name: "when its second file cannot be stored",
      refuse: () =>
        fakeS3.failNext({
          // Not a status the storage client tries again.
          code: "AccessDenied",
          keyIncludes: ".csv",
          method: "PUT",
          status: 403,
        }),
    },
    {
      dependencies: { startAdmission: refuseAdmission },
      message: NO_EXECUTION_FREE,
      name: "when no execution is free",
      refuse: () => ({ triggered: true }),
    },
  ])(
    "takes its new chat and files along, says why, and is answered when sent again, $name",
    async ({ dependencies, message, refuse }) => {
      const threadId = newThreadId();
      const question = withFile(withFile(userMessage("Shrň smlouvu")), {
        filename: "platby.csv",
        mimeType: "text/csv",
      });
      const requestsBefore = fakeS3.requests.length;
      const refusal = refuse();

      const { result } = await send({
        dependencies,
        message: question,
        threadId,
      });

      expect(refusal.triggered).toBe(true);
      expect(result).toMatchObject({ code: 500, response: { message } });
      expect(await chatsStored(threadId)).toBe(0);
      expect(await messageIdsOf(threadId)).toEqual([]);
      expect(await fileCountOf(threadId)).toBe(0);
      expect(await chatAudit(threadId)).toEqual([
        AUDIT_ACTION.CREATE,
        AUDIT_ACTION.DELETE,
      ]);
      // Every file that reached the storage is gone from it or named for the
      // deletion that follows.
      const leftKeys = fakeS3.requests
        .slice(requestsBefore)
        .flatMap(({ key, method }) =>
          method === "PUT" && fakeS3.objects.has(`${envBase.S3_BUCKET}/${key}`)
            ? [key]
            : [],
        );
      expect(leftKeys).not.toEqual([]);
      const removals = await testDb
        .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
        .from(entityDeletionCleanupRequests);
      expect(removals.flatMap(({ s3Keys }) => s3Keys)).toEqual(
        expect.arrayContaining(leftKeys),
      );

      const again = await send({ message: question, threadId });
      expect(again.result).toBeInstanceOf(Response);
      expect(await messageIdsOf(threadId)).toContain(
        toSafeId<"chatMessage">(question.id),
      );
      expect(await fileCountOf(threadId)).toBe(2);
    },
  );

  test("leaves the chat to a message that was stored in it meanwhile", async () => {
    const threadId = newThreadId();
    const other = userMessage("A co výpověď?");
    const { result } = await send({
      dependencies: {
        startAdmission: async () => {
          const stored = await send({ message: other, threadId });
          expect(stored.result).toBeInstanceOf(Response);
          return await refuseAdmission();
        },
      },
      message: withFile(userMessage("Shrň nájemní smlouvu")),
      threadId,
    });

    expect(result).toMatchObject({ code: 500 });
    expect(await chatsStored(threadId)).toBe(1);
    expect(await messageIdsOf(threadId)).toContain(
      toSafeId<"chatMessage">(other.id),
    );
    expect(await fileCountOf(threadId)).toBe(0);
    expect(await chatAudit(threadId)).not.toContain(AUDIT_ACTION.DELETE);
  });

  test("leaves the chat to another send that took it over, still without a message", async () => {
    const threadId = newThreadId();
    const { result } = await send({
      dependencies: {
        startAdmission: async () => {
          const other = await send({
            dependencies: { startAdmission: refuseAdmission },
            message: userMessage("A co výpověď?"),
            threadId,
          });
          expect(other.result).toMatchObject({ code: 500 });
          return await refuseAdmission();
        },
      },
      message: userMessage("Shrň nájemní smlouvu"),
      threadId,
    });

    expect(result).toMatchObject({ code: 500 });
    expect(await chatsStored(threadId)).toBe(1);
    expect(await messageIdsOf(threadId)).toEqual([]);
    expect(await chatAudit(threadId)).toEqual([AUDIT_ACTION.CREATE]);
  });
});

describe("an accepted message stores its settings with it", () => {
  test("both settings, audited once", async () => {
    const { threadId } = await settledChat();
    const { audited, result } = await send({
      matters: [ids.wsA2],
      message: userMessage("A co výpověď?"),
      runTarget: AUTO,
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await settingsOf(threadId)).toEqual(
      storedSettings([ids.wsA2], "auto"),
    );
    expect(audited).toEqual([
      {
        contextMatterIds: { new: [ids.wsA2], old: [ids.wsA1] },
        ...levelChange(null, "auto"),
      },
    ]);
  });

  test("both settings of a stored message sent again, once it takes its turn", async () => {
    const { question, threadId } = await untakenChat([ids.wsA1]);
    const { audited, result } = await send({
      matters: [ids.wsA2],
      message: question,
      runTarget: AUTO,
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await settingsOf(threadId)).toEqual(
      storedSettings([ids.wsA2], "auto"),
    );
    expect(audited).toEqual([
      {
        contextMatterIds: { new: [ids.wsA2], old: [ids.wsA1] },
        ...levelChange(null, "auto"),
      },
    ]);
  });

  // Each waits for the provider calls on the chat's stored text before it locks
  // the chat (`assertContentFenceBeforeChatRow`).
  test.each([
    {
      name: "a first message",
      open: async () => ({
        question: userMessage("Shrň nájemní smlouvu"),
        threadId: await emptyChat(),
      }),
    },
    {
      name: "a new message",
      open: async () => ({
        ...(await settledChat()),
        question: userMessage("A co výpověď?"),
      }),
    },
    {
      name: "a stored message sent again",
      open: async () => await untakenChat([ids.wsA1]),
    },
  ])("the mark of $name sent anonymized", async ({ open }) => {
    const { question, threadId } = await open();
    expect((await threadRowOf(threadId)).usedAnonymization).toBe(false);
    const { result } = await send({
      message: question,
      sendMode: CHAT_SEND_MODE.anonymized,
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect((await threadRowOf(threadId)).usedAnonymization).toBe(true);
  });

  test("everything the first message of a chat opened before it decides, audited once", async () => {
    const threadId = await emptyChat();
    const { audited, result } = await send({
      matters: [ids.wsA2],
      message: userMessage("Shrň nájemní smlouvu"),
      runTarget: AUTO,
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await threadRowOf(threadId)).toMatchObject({
      ...storedSettings([ids.wsA2], "auto"),
      title: "Shrň nájemní smlouvu",
    });
    expect(audited).toEqual([
      {
        contextMatterIds: { new: [ids.wsA2], old: [] },
        titleChanged: { new: true, old: false },
        ...levelChange(null, "auto"),
      },
    ]);
  });

  test("the title its owner gave the chat while its first message was on its way", async () => {
    const threadId = await emptyChat();
    const { audited, result } = await send({
      dependencies: {
        uploadMessageFiles: async (options) => {
          await testDb
            .update(chatThreads)
            .set({ title: "Nájem" })
            .where(eq(chatThreads.id, threadId));
          return await uploadMessageFilesWithRollback(options);
        },
      },
      matters: [ids.wsA2],
      message: userMessage("Shrň nájemní smlouvu"),
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await threadRowOf(threadId)).toMatchObject({ title: "Nájem" });
    expect(audited).toEqual([
      { contextMatterIds: { new: [ids.wsA2], old: [] } },
    ]);
  });

  test("only the stored matters its sender can still open, when it names none", async () => {
    const threadId = newThreadId();
    await send({
      matters: [ids.wsA1, ids.wsA2],
      message: userMessage("Shrň nájemní smlouvu"),
      threadId,
    });
    await testDb.delete(chatTurns).where(eq(chatTurns.threadId, threadId));

    const { audited, result } = await send({
      accessible: [ids.wsA1],
      message: userMessage("A co výpověď?"),
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await settingsOf(threadId)).toEqual(storedSettings([ids.wsA1]));
    expect(audited).toEqual([
      { contextMatterIds: { new: [ids.wsA1], old: [ids.wsA1, ids.wsA2] } },
    ]);
  });

  test.each([
    { name: "names the stored ones", matters: () => [ids.wsA1] },
    {
      name: "names the stored ones twice",
      matters: () => [ids.wsA1, ids.wsA1],
    },
    { name: "names none", matters: () => undefined },
  ])("nothing when the message $name", async ({ matters }) => {
    const { threadId } = await settledChat();
    const named = matters();
    const { audited, result } = await send({
      ...(named === undefined ? {} : { matters: named }),
      message: userMessage("A co výpověď?"),
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await settingsOf(threadId)).toEqual(storedSettings([ids.wsA1]));
    expect(audited).toEqual([]);
  });

  test("a matter named twice as one, in place of the two stored", async () => {
    const { threadId } = await settledChat();
    await testDb
      .update(chatThreads)
      .set({ contextMatterIds: [ids.wsA1, ids.wsA2] })
      .where(eq(chatThreads.id, threadId));
    const { audited, result } = await send({
      matters: [ids.wsA1, ids.wsA1],
      message: userMessage("A co výpověď?"),
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await settingsOf(threadId)).toEqual(storedSettings([ids.wsA1]));
    expect(audited).toEqual([
      { contextMatterIds: { new: [ids.wsA1], old: [ids.wsA1, ids.wsA2] } },
    ]);
  });

  test("over the values stored when it is accepted", async () => {
    const { threadId } = await settledChat();
    const { audited, result } = await send({
      dependencies: {
        startAdmission: async (options) => {
          await testDb
            .update(chatThreads)
            .set({
              chatCloudApprovals: "full_auto",
              contextMatterIds: [ids.wsA1, ids.wsA2],
            })
            .where(eq(chatThreads.id, threadId));
          return await startExecutionAdmission(options);
        },
      },
      matters: [ids.wsA2],
      message: userMessage("A co výpověď?"),
      runTarget: AUTO,
      threadId,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await settingsOf(threadId)).toEqual(
      storedSettings([ids.wsA2], "auto"),
    );
    expect(audited).toEqual([
      {
        contextMatterIds: { new: [ids.wsA2], old: [ids.wsA1, ids.wsA2] },
        ...levelChange("full_auto", "auto"),
      },
    ]);
  });

  test("a co-worker's matters, never what the owner's first message decides", async () => {
    const threadId = await emptyChat();
    await shareWithCoworker(threadId);
    const { audited, result } = await send({
      matters: [ids.wsA2],
      message: userMessage("A co výpověď?"),
      threadId,
      userId: ids.userA2,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await threadRowOf(threadId)).toMatchObject({
      ...storedSettings([ids.wsA2]),
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
    });
    expect(audited).toEqual([
      { contextMatterIds: { new: [ids.wsA2], old: [] } },
    ]);
  });

  test("a co-worker's matters, never the owner's run target", async () => {
    const threadId = newThreadId();
    await send({
      matters: [],
      message: userMessage("Shrň výpověď"),
      threadId,
    });
    await testDb.delete(chatTurns).where(eq(chatTurns.threadId, threadId));
    await shareWithCoworker(threadId);

    const { audited, result } = await send({
      matters: [ids.wsA2],
      message: userMessage("A co výpověď?"),
      runTarget: AUTO,
      threadId,
      userId: ids.userA2,
    });

    expect(result).toBeInstanceOf(Response);
    expect(await settingsOf(threadId)).toEqual(storedSettings([ids.wsA2]));
    expect(audited).toEqual([
      { contextMatterIds: { new: [ids.wsA2], old: [] } },
    ]);
  });
});

describe("an answer to the assistant's question", () => {
  /** The owner's page, whose sends name the matters `page.matters` holds. */
  const ownersHarness = () => {
    const audit = settingsAudit(ids.userA1);
    const page: { contextMatterIds: SafeId<"workspace">[] } = {
      contextMatterIds: [],
    };
    const { safeDb, scopedDb } = databasesOf(ids.userA1);
    const harness = createApprovalHarness({
      ids,
      model: installScriptedProvider({ testState }),
      recordAuditEvent: audit.record,
      safeDb,
      scopedDb,
      sources: page,
      testDb,
    });
    return { audited: audit.read, harness, page };
  };

  /** A chat whose reply waits on the owner's answer to `SIDE`. */
  const waitingChat = async (harness: ChatHarness) => {
    const threadId = newThreadId();
    const client = await harness.openWebClient(threadId);
    harness.script(threadId, [asks(SIDE)]);
    await client.sendUserMessage(
      toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      "Navrhni kupní smlouvu",
    );
    return { client, threadId };
  };

  const turnOf = async (threadId: SafeId<"chatThread">) =>
    (
      await testDb
        .select({ id: chatTurns.id, status: chatTurns.status })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId))
    ).at(0) ?? panic("The chat has no turn");

  test("stores its matters once accepted", async () => {
    const { audited, harness, page } = ownersHarness();
    try {
      const { client, threadId } = await waitingChat(harness);
      page.contextMatterIds = [ids.wsA2];
      harness.script(threadId, [says("Zde je návrh.")]);
      await client.answer(SIDE.callId, answerTo(SIDE, "Kupující"));
      await harness.awaitSettledTurns(threadId);

      expect(await settingsOf(threadId)).toEqual(storedSettings([ids.wsA2]));
      expect(await audited()).toEqual([
        { contextMatterIds: { new: [ids.wsA2], old: [] } },
      ]);
      client.dispose();
    } finally {
      await harness.close();
    }
  });

  test("changes nothing once its question no longer waits", async () => {
    const { audited, harness, page } = ownersHarness();
    try {
      const { client, threadId } = await waitingChat(harness);
      const turn = await turnOf(threadId);
      const exchanges = harness.recordThread(threadId);
      page.contextMatterIds = [ids.wsA2];
      harness.raceNextAcceptance(async () => {
        const stopped = await harness.stopTurn({ threadId, turnId: turn.id });
        expect(stopped.status).toBe(200);
      });
      await client.answer(SIDE.callId, answerTo(SIDE, "Kupující"));

      expect(exchanges.map(({ response }) => response.status)).toEqual([409]);
      expect(await settingsOf(threadId)).toEqual(storedSettings([]));
      expect(await audited()).toEqual([]);
      client.takeErrors();
      client.dispose();
    } finally {
      await harness.close();
    }
  });

  test("is told when the chat was deleted meanwhile", async () => {
    const { audited, harness, page } = ownersHarness();
    try {
      const { client, threadId } = await waitingChat(harness);
      const exchanges = harness.recordThread(threadId);
      page.contextMatterIds = [ids.wsA2];
      harness.raceNextAcceptance(async () => {
        await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
      });
      await client.answer(SIDE.callId, answerTo(SIDE, "Kupující"));

      expect(exchanges.map(({ response }) => response.status)).toEqual([404]);
      expect(await audited()).toEqual([]);
      client.takeErrors();
      client.dispose();
    } finally {
      await harness.close();
    }
  });

  test("is refused by name for a matter someone the chat is shared with cannot open", async () => {
    const { audited, harness, page } = ownersHarness();
    try {
      const { client, threadId } = await waitingChat(harness);
      await shareWithCoworker(threadId);
      const messagesBefore = await harness.readThreadMessages(threadId);
      const exchanges = harness.recordThread(threadId);
      page.contextMatterIds = [ids.wsA1];
      await client.answer(SIDE.callId, answerTo(SIDE, "Kupující"));

      expect(
        exchanges.map(({ response }): unknown => JSON.parse(response.body)),
      ).toMatchObject([await scopeLockedOn(ids.wsA1)]);
      expect(await settingsOf(threadId)).toEqual(storedSettings([]));
      expect(await harness.readThreadMessages(threadId)).toEqual(
        messagesBefore,
      );
      expect((await turnOf(threadId)).status).toBe("awaiting-user");
      expect(await audited()).toEqual([]);
      client.takeErrors();
      client.dispose();
    } finally {
      await harness.close();
    }
  });

  test("given again changes nothing when another reply started", async () => {
    const { audited, harness, page } = ownersHarness();
    try {
      const { client, threadId } = await waitingChat(harness);
      harness.script(threadId, [asks(LAW)]);
      await client.answer(SIDE.callId, answerTo(SIDE, "Kupující"));
      harness.script(threadId, [says("Zde je návrh.")]);
      await client.answer(LAW.callId, answerTo(LAW, "České právo"));
      await harness.awaitSettledTurns(threadId);
      const asked = await harness.lastAssistant(threadId);
      page.contextMatterIds = [ids.wsA2];
      harness.raceNextAcceptance(async () => {
        await testDb
          .update(chatTurns)
          .set({
            activeStartedAt: sql`now()`,
            assistantMessageId: null,
            executionId: Bun.randomUUIDv7(),
            leaseExpiresAt: sql`now() + interval '1 minute'`,
            settledAt: null,
            status: "running",
          })
          .where(eq(chatTurns.threadId, threadId));
      });

      expect(
        refusalOf(
          await harness.send(
            answerAgainContext(harness, {
              answer: "Prodávající",
              messageId: toSafeId<"chatMessage">(asked.id),
              question: SIDE,
              threadId,
            }),
          ),
        ),
      ).toEqual(refused(409, CHAT_ANSWER_AGAIN_ERROR_CODE.turnRunning));
      expect(await settingsOf(threadId)).toEqual(storedSettings([]));
      expect(await audited()).toEqual([]);
      client.dispose();
    } finally {
      await harness.close();
    }
  });
});

const isStored = async (threadId: SafeId<"chatThread">) =>
  (await testDb.query.chatThreads.findFirst({
    where: { id: { eq: threadId } },
    columns: { id: true },
  })) !== undefined;

describe("a message goes only to the chat its sender sees", () => {
  const { new: startsChat, stored: seenStored } = CHAT_THREAD_EXPECTATION;
  const NOT_FOUND = refused(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE);

  test("one to a stored chat does not store it again once it was deleted", async () => {
    const { threadId } = await settledChat();
    await streamChatMock.settleRuns();
    await deleteChat(threadId);
    const { audited, result } = await send({
      expectedThread: seenStored,
      message: withFile(userMessage("A co výpověď?")),
      threadId,
    });

    expect(result).toEqual(NOT_FOUND);
    expect(await isStored(threadId)).toBe(false);
    expect(await fileCountOf(threadId)).toBe(0);
    expect(audited).toEqual([]);
  });

  test("the refusal is the same for a chat that never was and for another member's", async () => {
    const never = await send({
      expectedThread: seenStored,
      message: userMessage("A co výpověď?"),
      threadId: newThreadId(),
    });
    const { threadId } = await settledChat();
    await streamChatMock.settleRuns();
    const before = await messageIdsOf(threadId);
    const foreign = await send({
      expectedThread: seenStored,
      message: userMessage("A co výpověď?"),
      threadId,
      userId: ids.userA2,
    });
    const claimed = await send({
      expectedThread: startsChat,
      message: userMessage("A co výpověď?"),
      threadId,
      userId: ids.userA2,
    });

    expect(never.result).toEqual(NOT_FOUND);
    expect(foreign.result).toEqual(NOT_FOUND);
    expect(claimed.result).toEqual(NOT_FOUND);
    expect(await messageIdsOf(threadId)).toEqual(before);
  });

  test.each([startsChat, seenStored])(
    "a chat deleted while its '%s' message is on its way stays deleted",
    async (expectedThread) => {
      const { threadId } = await settledChat();
      await streamChatMock.settleRuns();
      const { result } = await send({
        dependencies: {
          startAdmission: async (options) => {
            await deleteChat(threadId);
            return await startExecutionAdmission(options);
          },
        },
        expectedThread,
        message: userMessage("A co výpověď?"),
        threadId,
      });

      expect(result).toEqual(NOT_FOUND);
      expect(await isStored(threadId)).toBe(false);
    },
  );

  test("a chat's first message stores it, and another try finds it", async () => {
    const threadId = newThreadId();
    const question = userMessage("Shrň nájemní smlouvu");
    const commandId = Bun.randomUUIDv7();
    const first = await send({
      commandId,
      expectedThread: startsChat,
      message: question,
      threadId,
    });
    expect(first.result).toBeInstanceOf(Response);
    // The first answer was lost: the same send, still called new, is
    // answered with the turn it started, and stores nothing twice.
    const retry = await send({
      commandId,
      expectedThread: startsChat,
      message: question,
      threadId,
    });
    expect(retry.result).toEqual(
      refused(409, CHAT_COMMAND_ERROR_CODE.replayed),
    );
    expect(
      (await messageIdsOf(threadId)).filter((id) => id === question.id),
    ).toHaveLength(1);

    await testDb.delete(chatTurns).where(eq(chatTurns.threadId, threadId));
    await streamChatMock.settleRuns();
    const next = await send({
      expectedThread: seenStored,
      message: userMessage("A co výpověď?"),
      threadId,
    });
    expect(next.result).toBeInstanceOf(Response);
  });
});
