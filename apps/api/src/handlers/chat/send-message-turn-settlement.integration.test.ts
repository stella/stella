import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatThreads,
  chatThreadSearchDocuments,
  chatTurns,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  attachTerminalTurnOutcome,
  chatMessageFromPersisted,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import type { ChatSendRequest } from "@/api/handlers/chat/chat-schema";
import {
  createSendMessage,
  SEND_MESSAGE_DEPENDENCIES,
} from "@/api/handlers/chat/send-message";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import { ChatTurnFailureResponse } from "@/api/handlers/chat/stream-chat";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import type { ChatPart } from "@/api/handlers/chat/types";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { flushChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-flush";
import {
  createSearchProjectionRepairDeps,
  flushSearchRepairs,
  SEARCH_PROJECTION_KIND,
} from "@/api/lib/search/projection-repair-queue";
import type { SearchProjectionRepairOutcome } from "@/api/lib/search/projection-repair-queue";
import { createChatStreamMock } from "@/api/tests/helpers/chat-stream-mock";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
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

/** What the flush after each stored message came to. */
const flushes: Promise<SearchProjectionRepairOutcome>[] = [];

beforeEach(() => {
  streamChatMock.mockReset();
  streamChatMock.mockImplementation(streamChatDefault);
  flushes.length = 0;
});

type StreamResponse = NonNullable<
  Parameters<typeof createSendMessage>[0]
>["streamResponse"];

/**
 * A generation whose only tool call fails the tool schema (`questions` must
 * hold at least one entry), exactly what the run hands `onFinish` after the
 * provider stream ended. The stream is already open by then, so whatever
 * `onFinish` throws never reaches the handler's response.
 */
const invalidAskUserInput = {
  analysis: "Nothing is known yet.",
  questions: [],
};

const invalidAskUserCall = {
  arguments: JSON.stringify(invalidAskUserInput),
  id: "ask-user-invalid",
  input: invalidAskUserInput,
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
  name: ASK_USER_TOOL_NAME,
  state: "input-complete",
  type: "tool-call",
} as const satisfies ChatPart;

/** A call a computer ran has no place in a turn the API ran. */
const foreignCall = {
  ...invalidAskUserCall,
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" },
} as const satisfies ChatPart;

/**
 * The run calls `onFinish` once the provider stream has ended, long after the
 * handler returned the open response, so the mock settles the generation on a
 * later tick and hands the test what `onFinish` threw.
 */
let finishFailure: Promise<unknown> = Promise.resolve(undefined);
const streamChatFinishing =
  (parts: ChatPart[]): StreamResponse =>
  async ({ onFinish }) => {
    finishFailure = Promise.resolve()
      .then(async () => {
        await onFinish({
          handedAnswer: undefined,
          outcome: { type: "completed" },
          responseMessage: attachTerminalTurnOutcome({
            message: toPersistableChatMessage({
              id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
              parts,
              role: "assistant",
            }),
            turnOutcome: { type: "completed" },
          }),
        });
        return null;
      })
      .catch((error: unknown) => error);
    return {
      type: "streaming",
      response: new Response("stream started", {
        headers: { "Content-Type": "text/event-stream" },
      }),
    };
  };
const streamChatDefault = streamChatFinishing([foreignCall]);
const streamChatMock = mock<StreamResponse>(streamChatDefault);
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
  announceCommentsChange: () => undefined,
  flushSearchRepairs: async (sourceIds) => {
    const flush = flushSearchRepairs({
      deps: createSearchProjectionRepairDeps(executeRowsDatabase(testDb)),
      kind: SEARCH_PROJECTION_KIND["chat-thread"],
      sourceIds,
    });
    flushes.push(flush);
    return await flush;
  },
  loadExternalMcpTools: loadExternalMcpToolsForTest,
  loadWebSearchProviders: async () => ({
    urlFetcher: null,
    webSearchProvider: null,
  }),
  rollbackSideEffects: rollbackUnpersistedChatSideEffects,
  streamResponse: createChatStreamMock(streamChatMock),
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
const seededThreadIds: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const seedEmptyThread = async (): Promise<SafeId<"chatThread">> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Turn settlement integration test",
    userId: ids.userA1,
    workspaceId: null,
  });
  return threadId;
};

const createContext = ({
  message,
  threadId,
}: {
  message: ChatSendRequest["message"];
  threadId: SafeId<"chatThread">;
}): SendMessageCtx => {
  const forwardedProps = {
    contextMatterIds: [],
    message,
    runId: `run-${message.id}`,
    sendMode: CHAT_SEND_MODE.rawOverride,
    threadId,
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

describe("settling a turn whose generation fails after the stream opened", () => {
  test("stores the answer when one generated call does not meet its schema", async () => {
    const threadId = await seedEmptyThread();
    streamChatMock.mockImplementationOnce(
      streamChatFinishing([
        { content: "Here is the playbook.", type: "text" },
        invalidAskUserCall,
      ]),
    );
    await sendMessage.handler(
      createContext({
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [{ content: "Build an NDA playbook", type: "text" }],
          role: "user",
        },
        threadId,
      }),
    );

    expect(await finishFailure).toBeNull();
    const turn = await testDb.query.chatTurns.findFirst({
      columns: { assistantMessageId: true, status: true },
      where: { threadId: { eq: threadId } },
    });
    expect(turn?.status).toBe("completed");
    const messageId = turn?.assistantMessageId;
    if (!messageId) {
      throw new Error("Expected the stored answer");
    }
    const stored = await testDb.query.chatMessages.findFirst({
      columns: { content: true, id: true, role: true },
      where: { id: { eq: messageId } },
    });
    if (stored === undefined) {
      throw new Error("Expected the stored answer's row");
    }
    expect(chatMessageFromPersisted(stored).parts).toMatchObject([
      { content: "Here is the playbook.", type: "text" },
      { id: invalidAskUserCall.id, state: "error", type: "tool-call" },
      { state: "error", toolCallId: invalidAskUserCall.id },
    ]);
  });

  test("fails the turn when the run carries another owner's call", async () => {
    const threadId = await seedEmptyThread();
    const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());

    streamChatMock.mockClear();
    const result = await sendMessage.handler(
      createContext({
        message: {
          id: userMessageId,
          parts: [{ content: "Build an NDA playbook", type: "text" }],
          role: "user",
        },
        threadId,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect(streamChatMock).toHaveBeenCalledTimes(1);
    // The fixture reached the fault: the generation was rejected, and that
    // rejection is the one the stream turns into the client's run error.
    const failure = await finishFailure;
    expect(HandlerError.is(failure) ? failure.message : failure).toBe(
      "Generated chat tool parts are invalid",
    );

    // The turn is settled all the same, so the thread accepts the next send
    // instead of waiting out the lease of a run that already ended.
    const turns = await testDb
      .select({
        failureCode: chatTurns.failureCode,
        failureRetryable: chatTurns.failureRetryable,
        settledAt: chatTurns.settledAt,
        status: chatTurns.status,
      })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId));
    expect(turns).toHaveLength(1);
    expect(turns.at(0)).toMatchObject({
      failureCode: "persistence",
      failureRetryable: true,
      status: "failed",
    });
    expect(turns.at(0)?.settledAt).not.toBeNull();
  });
});

describe("a completed send", () => {
  test("flushes its marks through the search repair owner", () => {
    expect(SEND_MESSAGE_DEPENDENCIES.flushSearchRepairs).toBe(
      flushChatThreadSearchRepairs,
    );
  });

  test("leaves no search mark behind and is searchable by both messages", async () => {
    const threadId = await seedEmptyThread();
    streamChatMock.mockImplementationOnce(
      streamChatFinishing([
        { content: "Two months from the first day.", type: "text" },
      ]),
    );

    await sendMessage.handler(
      createContext({
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [{ content: "How long is the notice period?", type: "text" }],
          role: "user",
        },
        threadId,
      }),
    );
    expect(await finishFailure).toBeNull();
    // One flush for the question and one for the answer.
    expect(await Promise.all(flushes)).toEqual([
      { failed: 0, repaired: 1 },
      { failed: 0, repaired: 1 },
    ]);

    expect(
      await testDb
        .select({ sourceId: searchProjectionRepairQueue.sourceId })
        .from(searchProjectionRepairQueue)
        .where(eq(searchProjectionRepairQueue.sourceId, threadId)),
    ).toEqual([]);
    const indexed = await testDb
      .select({ text: chatThreadSearchDocuments.searchableText })
      .from(chatThreadSearchDocuments)
      .where(eq(chatThreadSearchDocuments.threadId, threadId));
    expect(indexed).toEqual([
      {
        text: "How long is the notice period? Two months from the first day.",
      },
    ]);
  });
});

describe("settling a refusal before streaming", () => {
  test.each(["unsupported-input", "internal"] as const)(
    "retains the %s code and retryability from the response",
    async (failureCode) => {
      const threadId = await seedEmptyThread();
      const status = failureCode === "internal" ? 500 : 422;
      const rejection = new ChatTurnFailureResponse({
        failureCode,
        payload: { message: "Cannot start this turn" },
        status,
      });
      streamChatMock.mockImplementationOnce(async () => ({
        type: "refused",
        response: rejection,
      }));
      const result = await sendMessage.handler(
        createContext({
          message: {
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            parts: [{ content: "Hello", type: "text" }],
            role: "user",
          },
          threadId,
        }),
      );
      expect(result).toBe(rejection);
      expect(await rejection.json()).toEqual({
        message: "Cannot start this turn",
      });
      expect(
        await testDb
          .select({
            failureCode: chatTurns.failureCode,
            failureRetryable: chatTurns.failureRetryable,
            status: chatTurns.status,
          })
          .from(chatTurns)
          .where(eq(chatTurns.threadId, threadId)),
      ).toEqual([
        { failureCode, failureRetryable: status === 500, status: "failed" },
      ]);
    },
  );
});
