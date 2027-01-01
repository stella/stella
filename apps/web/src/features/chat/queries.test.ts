import { normalizeApprovalSchema } from "@tanstack/ai/client";
import {
  QueryClient,
  QueryObserver,
  queryOptions,
  replaceEqualDeep,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, spyOn } from "bun:test";

import type { ReasoningEffort } from "@stll/ai-catalog";
import {
  CHAT_SEND_MODE,
  CHAT_TRANSPORT_ERROR_CODE,
} from "@stll/anonymize-chat";
import {
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_TURN_NOT_OWNED_ERROR_CODE,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import {
  ACTION_ADMISSION_CODES,
  ACTION_ADMISSION_REFUSALS,
} from "@stll/api-contract/action-admission";
import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_MAX_RETRIES,
} from "@stll/api-contract/chat-command";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_SOURCE,
  type ChatRunTarget,
  type ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract/error";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { rejectionOf } from "@stll/property-testing/rejection";
import { requestTest as test } from "@stll/start-runtime/test-request";
import { deferred } from "@stll/test-kit";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import { getChatAssistantTurnError } from "@/components/chat/chat-ui-tools";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { selectCreateDocumentDrafts } from "@/components/chat/create-document-draft.logic";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { setChatConsult } from "@/features/chat/chat-consult-store";
import { chatKeys } from "@/features/chat/chat-query-contract";
import type {
  ActiveFileContext,
  ChatThreadOptionsContext,
} from "@/features/chat/chat-query-contract";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import { findChatRequestError } from "@/features/chat/chat-request-error";
import {
  ACTIVE_DOCUMENT_SEND_FIELD,
  buildSendRequestBody,
  createChatRuntime,
  sendThreadChatMessage,
} from "@/features/chat/chat-runtime";
import {
  __resetChatRequestStateForTests,
  acquireChatRuntime,
  showReadChatMessages,
} from "@/features/chat/chat-runtime-registry";
import {
  commandRefusal,
  UNREAD_APPROVAL_CEILING,
} from "@/features/chat/chat-test-fixtures";
import { chatToolGrantsOptions } from "@/features/chat/chat-tool-grants";
import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import {
  applyChatModelChange,
  type ChatThreadFetched,
  chatThreadOptions,
  chatThreadRecapOptions,
  chatThreadSuggestedPromptsOptions,
  chatThreadTitleOptions,
  fileChatThreadOptions,
  invalidateChatThreadLists,
  invalidateGroupedChatThreads,
  listChatHistoryItems,
  matchesChatThread,
  matchesChatThreadAcrossScopes,
  materializeFileChatThread,
  mergeGroupedChatThreadPages,
  modelOptionsOptions,
  nextChatThreadTick,
} from "@/features/chat/queries";
import { recordShownCallInput } from "@/features/chat/shown-call-inputs";
import { capturedExceptionIdentity } from "@/lib/analytics/exception-fingerprint";
import { getAnalytics } from "@/lib/analytics/provider";
import type { ChatThreadId, ChatThreadRef } from "@/lib/chat-thread-ref";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import { APIError, chatRefusal } from "@/lib/errors/api";
import { type SafeId, toSafeId } from "@/lib/safe-id";
import { workspaceActivityOptions } from "@/lib/workspaces/queries";

/** The payloadless approval the API describes each approval its tools ask
 *  for with, which the page binds as a server tool approval. */
const PAYLOADLESS_APPROVAL = normalizeApprovalSchema(undefined);

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

const createMessage = (id = "message-A"): PersistedChatMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", content: "Hello" }],
});
const assistantMessageId = "11111111-1111-4111-8111-111111111111";
const createOutgoingMessage = (
  id: string,
  content = "ahoj",
): { content: string; id: SafeId<"chatMessage"> } => ({
  id: toSafeId<"chatMessage">(id),
  content,
});

const createSseResponse = (chunks: readonly Record<string, unknown>[]) =>
  new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""),
    {
      headers: { "Content-Type": "text/event-stream" },
    },
  );

const parseJsonRequestBody = (init: RequestInit | undefined): unknown => {
  if (typeof init?.body !== "string") {
    throw new TypeError("Expected chat fetch body to be a JSON string");
  }
  return JSON.parse(init.body);
};

const chatRequestRunId = (body: unknown): string => {
  if (
    typeof body !== "object" ||
    body === null ||
    !("runId" in body) ||
    typeof body.runId !== "string"
  ) {
    throw new TypeError("Expected chat fetch body to contain a runId");
  }
  return body.runId;
};

const parseChatRequestRunId = (init: RequestInit | undefined): string =>
  chatRequestRunId(parseJsonRequestBody(init));

test("retains answer revisions when hydrating and refreshing the live runtime", () => {
  const originalAnswer = {
    id: assistantMessageId,
    role: "assistant",
    parts: [{ type: "text", content: "The deadline is Monday." }],
    revision: 0,
    edited: false,
  } as const satisfies PersistedChatMessage;
  const runtime = createChatRuntime({
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId: null,
    context: CLOUD_CHAT_SURFACE,
    initialMessages: [originalAnswer],
    key: { scope: "global", threadId: toChatThreadId("thread-A") },
    onError: (error) => {
      throw error;
    },
    onFinish: () => undefined,
    reloadThread: () => undefined,
  });
  expect<PersistedChatMessage[]>(runtime.getSnapshot().messages).toEqual([
    originalAnswer,
  ]);
  const editedAnswer = {
    ...originalAnswer,
    parts: [{ type: "text", content: "The deadline is Friday." }],
    revision: 1,
    edited: true,
  } as const satisfies PersistedChatMessage;
  showReadChatMessages(runtime, [editedAnswer], nextChatThreadTick());
  expect<PersistedChatMessage[]>(runtime.getSnapshot().messages).toEqual([
    editedAnswer,
  ]);
  runtime.leave();
});

describe("chatKeys", () => {
  test("isolates normalized history searches from the unfiltered list", () => {
    const activeOrganizationId = "org_test";
    const userId = "user_test";
    const unfiltered = groupedChatThreadsOptions({
      activeOrganizationId,
      userId,
    });
    const searched = groupedChatThreadsOptions({
      activeOrganizationId,
      search: toSearchQuery("  Matter B  "),
      userId,
    });

    expect(searched.queryKey).not.toEqual(unfiltered.queryKey);
    expect(searched.queryKey.at(-2)).toBe("Matter B");
  });

  test("isolates a matter-filtered history from the unfiltered list", () => {
    const activeOrganizationId = "org_test";
    const userId = "user_test";
    const unfiltered = groupedChatThreadsOptions({
      activeOrganizationId,
      userId,
    });
    const inMatter = groupedChatThreadsOptions({
      activeOrganizationId,
      userId,
      workspaceId: "matter_b",
    });

    expect(inMatter.queryKey).not.toEqual(unfiltered.queryKey);
    expect(inMatter.queryKey.at(-1)).toBe("matter_b");
  });

  test("isolates the pinned and unpinned histories from each other and the unfiltered list", () => {
    const activeOrganizationId = "org_test";
    const userId = "user_test";
    const keys = ([undefined, "pinned", "unpinned"] as const).map(
      (pinState) =>
        groupedChatThreadsOptions({
          activeOrganizationId,
          ...(pinState === undefined ? {} : { pinState }),
          userId,
        }).queryKey,
    );

    expect(new Set(keys.map((key) => JSON.stringify(key))).size).toBe(3);
    // Each sits under the reader's lists prefix the user stream refreshes.
    for (const key of keys) {
      expect(key.slice(0, 5)).toEqual(
        chatKeys.groupedThreadLists(activeOrganizationId, userId),
      );
    }
  });

  test("separates plain chat transports from active DOCX edit transports", () => {
    const threadId = toChatThreadId("thread-A");
    const base = {
      allowMissingThread: true,
      scope: "workspace",
      threadId,
      workspaceId: "ws-1",
    } as const;

    expect(chatKeys.thread("org_test", base)).toEqual(
      chatKeys.thread("org_test", { ...base, contextKind: "plain" }),
    );
    expect(
      chatKeys.thread("org_test", { ...base, contextKind: "plain" }),
    ).not.toEqual(
      chatKeys.thread("org_test", { ...base, contextKind: "active-docx-edit" }),
    );
  });

  test("shares the draft chat runtime key with the routed thread page", () => {
    const threadId = toChatThreadId("thread-A");
    const threadRef = { scope: "global", threadId } as const;
    const activeOrganizationId = "org_test";

    const draftOptions = chatThreadOptions({
      activeOrganizationId,
      key: threadRef,
      context: {
        allowMissingThread: true,
        getContextMatterIds: () => ["matter-A"],
        getSendMode: () => CHAT_SEND_MODE.anonymized,
        getUserContext: () => ({
          locale: "cs",
          timezone: "Europe/Prague",
          userName: "Test User",
          wordEditAuthorName: "Test User",
          wordEditShortcut: "TU",
        }),
      },
    });
    const routedOptions = chatThreadOptions({
      activeOrganizationId,
      key: threadRef,
      context: {
        allowMissingThread: true,
        getContextMatterIds: () => [],
        getSendMode: () => CHAT_SEND_MODE.rawOverride,
        getUserContext: () => ({
          locale: "en",
          timezone: "UTC",
          userName: "Route User",
          wordEditAuthorName: "Route User",
          wordEditShortcut: "RU",
        }),
      },
    });

    expect(draftOptions.queryKey).toEqual(routedOptions.queryKey);
  });
});

describe("chat thread fetch failures", () => {
  const previousFetch = globalThis.fetch;
  const createFetchMock = (
    status: number,
    body: Record<string, unknown>,
  ): typeof fetch =>
    Object.assign(
      async () =>
        new Response(JSON.stringify(body), {
          headers: { "Content-Type": "application/json" },
          status,
        }),
      { preconnect: previousFetch.preconnect },
    );
  const options = (allowMissingThread: boolean) =>
    chatThreadOptions({
      activeOrganizationId: "org_test",
      context: { allowMissingThread },
      key: {
        scope: "global",
        threadId: toChatThreadId("thread-fetch-failure"),
      },
    });
  const queryClient = () =>
    new QueryClient({ defaultOptions: { queries: { retry: false } } });

  afterEach(() => {
    globalThis.fetch = previousFetch;
  });

  test("a thread whose first message is still being sent has no title to read", async () => {
    globalThis.fetch = createFetchMock(404, { message: "Thread not found" });
    const draft = await queryClient().query(options(true));
    const titleOptions = (
      persistedThread: ChatThreadFetched | undefined,
      needed?: boolean,
    ) =>
      chatThreadTitleOptions({
        activeOrganizationId: "org_test",
        key: { threadId: "thread-fetch-failure", workspaceId: undefined },
        persistedThread,
        ...(needed === undefined ? {} : { needed }),
      });

    // Before the server read resolves, and while it reports no row (the send
    // that creates it is in flight), GET /title would answer 404.
    expect(titleOptions(undefined).enabled).toBe(false);
    expect(titleOptions(draft).enabled).toBe(false);
    // Once a refetch after the turn reports the row, the title is read.
    const persisted = { ...draft, threadExists: true };
    expect(titleOptions(persisted).enabled).toBe(true);
    expect(titleOptions(persisted, false).enabled).toBe(false);
  });

  test("the title read follows the thread in its matter or organization", () => {
    const resourceReads = (workspaceId: string | undefined) =>
      chatThreadTitleOptions({
        activeOrganizationId: "org_test",
        key: { threadId: "thread-title", workspaceId },
        persistedThread: undefined,
      }).meta.resourceReads;

    expect(resourceReads(undefined)).toEqual({
      resources: [RESOURCE_TYPE.CHAT_THREAD],
      scope: { type: "organization", organizationId: "org_test" },
    });
    expect(resourceReads("ws_test")).toEqual({
      resources: [RESOURCE_TYPE.CHAT_THREAD],
      scope: { type: "workspace", workspaceId: "ws_test" },
    });
  });

  const threadRef = {
    scope: "global",
    threadId: toChatThreadId("thread-abandoned"),
  } as const satisfies ChatThreadRef;
  const generatedRead = {
    activeOrganizationId: "org_test",
    enabled: true,
    lastMessageId: "message-1",
    threadRef,
  };
  const messagesRead = options(false);
  const recapRead = chatThreadRecapOptions(generatedRead);
  const promptsRead = chatThreadSuggestedPromptsOptions(generatedRead);
  const modelsRead = modelOptionsOptions("org_test");
  for (const { name, queryKey, start } of [
    {
      name: "messages",
      queryKey: messagesRead.queryKey,
      start: async (client: QueryClient) => await client.query(messagesRead),
    },
    {
      name: "model options",
      queryKey: modelsRead.queryKey,
      start: async (client: QueryClient) => await client.query(modelsRead),
    },
  ]) {
    test(`an abandoned ${name} read stops its request`, async () => {
      const signals: (AbortSignal | null | undefined)[] = [];
      const requested = deferred<undefined>();
      globalThis.fetch = Object.assign(
        async (input: string | Request | URL, init?: RequestInit) => {
          const signal =
            init?.signal ?? (input instanceof Request ? input.signal : null);
          signals.push(signal);
          requested.resolve(undefined);
          return await new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () =>
              reject(new DOMException("Read abandoned", "AbortError")),
            );
          });
        },
        { preconnect: previousFetch.preconnect },
      );
      const client = queryClient();
      const outcome = Result.tryPromise(
        async (): Promise<unknown> => await start(client),
      );
      await requested.promise;
      await client.cancelQueries({ queryKey });
      expect((await outcome).isErr()).toBe(true);
      expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
      expect(client.getQueryState(queryKey)?.status).toBe("pending");
    });
  }

  for (const { name, answer, observe, read } of [
    {
      name: "recap",
      answer: { recap: "Where we left off" },
      observe: (client: QueryClient) =>
        new QueryObserver(client, recapRead).subscribe(() => undefined),
      read: async (client: QueryClient): Promise<unknown> =>
        await client.query(recapRead),
    },
    {
      name: "suggested prompts",
      answer: { prompts: ["Summarise the changes"] },
      observe: (client: QueryClient) =>
        new QueryObserver(client, promptsRead).subscribe(() => undefined),
      read: async (client: QueryClient): Promise<unknown> =>
        await client.query(promptsRead),
    },
  ]) {
    test(`a return to an abandoned ${name} read reuses its request`, async () => {
      const signals: (AbortSignal | null | undefined)[] = [];
      const requested = deferred<undefined>();
      const answered = deferred<Response>();
      globalThis.fetch = Object.assign(
        async (input: string | Request | URL, init?: RequestInit) => {
          signals.push(
            init?.signal ?? (input instanceof Request ? input.signal : null),
          );
          requested.resolve(undefined);
          return await answered.promise;
        },
        { preconnect: previousFetch.preconnect },
      );
      const client = queryClient();
      const leave = observe(client);
      await requested.promise;
      leave();
      const returned = read(client);
      answered.resolve(Response.json(answer));
      expect(await returned).toEqual(answer);
      expect(signals).toHaveLength(1);
      expect(signals.at(0)?.aborted ?? false).toBe(false);
    });
  }

  test("returns an empty draft for an allowed missing thread", async () => {
    globalThis.fetch = createFetchMock(404, { message: "Thread not found" });

    const data = await queryClient().query(options(true));

    expect(data).toMatchObject({
      messages: [],
      activeSkill: null,
      threadExists: false,
    });
  });

  for (const { allowMissingThread, status } of [
    { allowMissingThread: false, status: 404 },
    { allowMissingThread: false, status: 500 },
    { allowMissingThread: true, status: 500 },
  ]) {
    test(`propagates status ${status} when allowMissingThread is ${allowMissingThread}`, async () => {
      globalThis.fetch = createFetchMock(status, { message: "Request failed" });
      const result = await Result.tryPromise({
        try: async () => await queryClient().query(options(allowMissingThread)),
        catch: (cause) => cause,
      });

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error).toBeInstanceOf(APIError);
        if (APIError.is(result.error)) {
          expect(result.error.status).toBe(status);
        }
      }
    });
  }
});

describe("thread-scoped chat keys", () => {
  const threadId = toChatThreadId("thread-A");
  const threadRefs = [
    { scope: "global", threadId },
    { scope: "workspace", workspaceId: "ws-1", threadId },
  ] as const satisfies readonly ChatThreadRef[];

  test("INVARIANT: the thread predicates match every key built on the prefix", () => {
    for (const threadRef of threadRefs) {
      const keys = [
        chatKeys.thread("org_test", threadRef),
        chatKeys.draftMeta("org_test", threadRef),
        chatKeys.recap("org_test", threadRef, "message-1"),
        chatKeys.suggestedPrompts("org_test", threadRef, "message-1"),
      ];

      for (const key of keys) {
        expect(matchesChatThread(key, threadRef)).toBe(true);
        expect(matchesChatThreadAcrossScopes(key, threadId)).toBe(true);
      }
    }
  });

  test("keeps the two scopes' caches apart", () => {
    const [globalRef, workspaceRef] = threadRefs;
    expect(
      matchesChatThread(
        chatKeys.draftMeta("org_test", globalRef),
        workspaceRef,
      ),
    ).toBe(false);
    expect(
      matchesChatThread(
        chatKeys.draftMeta("org_test", workspaceRef),
        globalRef,
      ),
    ).toBe(false);
  });
});

describe("matchesChatThreadAcrossScopes", () => {
  const threadId = toChatThreadId("thread-A");
  const otherThreadId = toChatThreadId("thread-B");

  test("matches the global scope's key for the same thread", () => {
    const key = chatKeys.thread("org_test", { scope: "global", threadId });
    expect(matchesChatThreadAcrossScopes(key, threadId)).toBe(true);
  });

  test("matches the workspace scope's key for the same thread", () => {
    const key = chatKeys.thread("org_test", {
      scope: "workspace",
      workspaceId: "ws-1",
      threadId,
    });
    expect(matchesChatThreadAcrossScopes(key, threadId)).toBe(true);
  });

  test("rejects keys for other threads", () => {
    expect(
      matchesChatThreadAcrossScopes(
        chatKeys.thread("org_test", {
          scope: "global",
          threadId: otherThreadId,
        }),
        threadId,
      ),
    ).toBe(false);
    expect(
      matchesChatThreadAcrossScopes(
        chatKeys.thread("org_test", {
          scope: "workspace",
          workspaceId: "ws-1",
          threadId: otherThreadId,
        }),
        threadId,
      ),
    ).toBe(false);
  });

  test("rejects non-chat keys", () => {
    expect(
      matchesChatThreadAcrossScopes(
        ["entities", "thread", "global", threadId],
        threadId,
      ),
    ).toBe(false);
    expect(
      matchesChatThreadAcrossScopes(["chat", "threads", "global"], threadId),
    ).toBe(false);
  });

  test("rejects keys with an unrecognised scope", () => {
    expect(
      matchesChatThreadAcrossScopes(
        ["chat", "thread", "elsewhere", threadId],
        threadId,
      ),
    ).toBe(false);
  });
});

const IN_CLOUD = {
  runTarget: CHAT_CLOUD_RUN_TARGET,
  runTargetSource: CHAT_RUN_TARGET_SOURCE.available,
} as const;

describe("applyChatModelChange", () => {
  const threadId = toChatThreadId("thread-A");
  // Mirrors how `chatThreadOptions`/the draft `/chat` composer's meta query
  // build their own tagged query keys, so `applyChatModelChange`'s
  // `setQueryData` call infers its data type the same way it does for the
  // real callers instead of needing a cast here.
  const buildKey = (scope: "global" | "workspace") =>
    queryOptions({
      queryKey: chatKeys.thread(
        "org_test",
        scope === "global"
          ? { scope: "global", threadId }
          : { scope: "workspace", threadId, workspaceId: "ws-1" },
      ),
      queryFn: async (): Promise<{
        model: string | null;
        reasoningEffort: ReasoningEffort | null;
        runTarget: ChatRunTarget;
        runTargetSource: ChatRunTargetSource;
        other: string;
      }> => ({
        model: null,
        reasoningEffort: null,
        ...IN_CLOUD,
        other: "keep",
      }),
    }).queryKey;

  test("updates the cache entry's model and invalidates the thread across scopes", () => {
    const queryClient = new QueryClient();
    const globalKey = buildKey("global");
    const workspaceKey = buildKey("workspace");
    queryClient.setQueryData(globalKey, {
      model: null,
      reasoningEffort: null,
      ...IN_CLOUD,
      other: "keep",
    });
    queryClient.setQueryData(workspaceKey, {
      model: null,
      reasoningEffort: null,
      ...IN_CLOUD,
      other: "keep",
    });

    applyChatModelChange({
      model: "anthropic::claude-x",
      reasoningEffort: "high",
      queryClient,
      queryKey: globalKey,
      threadId,
    });

    const updated: unknown = queryClient.getQueryData(globalKey);
    expect(updated).toEqual({
      model: "anthropic::claude-x",
      reasoningEffort: "high",
      ...IN_CLOUD,
      other: "keep",
    });
    // Every cached entry for the thread is invalidated, not just the one
    // whose cache this call touched directly -- the whole point of routing
    // every composer surface through this one helper.
    expect(queryClient.getQueryState(globalKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(workspaceKey)?.isInvalidated).toBe(true);
  });

  test("leaves a missing cache entry untouched", () => {
    const queryClient = new QueryClient();
    const key = buildKey("global");

    applyChatModelChange({
      model: "anthropic::claude-x",
      reasoningEffort: "high",
      queryClient,
      queryKey: key,
      threadId,
    });

    const untouched: unknown = queryClient.getQueryData(key);
    expect(untouched).toBeUndefined();
  });
});

const EMPTY_THREAD_CONTEXT = {
  fileCount: 0,
  files: [],
  matterCount: 0,
  matters: [],
};

describe("mergeGroupedChatThreadPages", () => {
  test("deduplicates threads while appending workspace groups across pages", () => {
    const result = mergeGroupedChatThreadPages([
      {
        global: [
          {
            access: { type: "owner" as const, sharing: "private" as const },
            createdAt: "2026-05-16T08:00:00.000Z",
            id: "global-A",
            hasSentMessages: true,
            origin: "original",
            title: "Global A",
            updatedAt: "2026-05-16T08:00:00.000Z",
            usedAnonymization: false,
            context: EMPTY_THREAD_CONTEXT,
            decision: null,
            pinState: "unpinned",
            readState: "read",
          },
        ],
        nextCursor: "page-2",
        workspaces: [
          {
            workspaceId: "workspace-A",
            workspaceName: "Matter A",
            workspaceColor: null,
            threads: [
              {
                access: { type: "owner" as const, sharing: "private" as const },
                createdAt: "2026-05-16T07:00:00.000Z",
                id: "workspace-thread-A",
                hasSentMessages: true,
                origin: "original",
                title: "Workspace A",
                updatedAt: "2026-05-16T07:00:00.000Z",
                usedAnonymization: false,
                context: EMPTY_THREAD_CONTEXT,
                decision: null,
                pinState: "unpinned",
                readState: "read",
              },
            ],
          },
        ],
      },
      {
        global: [
          {
            access: { type: "owner" as const, sharing: "private" as const },
            createdAt: "2026-05-16T08:00:00.000Z",
            id: "global-A",
            hasSentMessages: true,
            origin: "original",
            title: "Global A duplicate",
            updatedAt: "2026-05-16T08:00:00.000Z",
            usedAnonymization: false,
            context: EMPTY_THREAD_CONTEXT,
            decision: null,
            pinState: "unpinned",
            readState: "read",
          },
          {
            access: { type: "owner" as const, sharing: "private" as const },
            createdAt: "2026-05-16T06:00:00.000Z",
            id: "global-B",
            hasSentMessages: true,
            origin: "fork",
            title: "Global B",
            updatedAt: "2026-05-16T06:00:00.000Z",
            usedAnonymization: false,
            context: EMPTY_THREAD_CONTEXT,
            decision: null,
            pinState: "unpinned",
            readState: "read",
          },
        ],
        nextCursor: null,
        workspaces: [
          {
            workspaceId: "workspace-A",
            workspaceName: "Matter A",
            workspaceColor: null,
            threads: [
              {
                access: { type: "owner" as const, sharing: "private" as const },
                createdAt: "2026-05-16T07:00:00.000Z",
                id: "workspace-thread-A",
                hasSentMessages: true,
                origin: "original",
                title: "Workspace A duplicate",
                updatedAt: "2026-05-16T07:00:00.000Z",
                usedAnonymization: false,
                context: EMPTY_THREAD_CONTEXT,
                decision: null,
                pinState: "unpinned",
                readState: "read",
              },
              {
                access: { type: "owner" as const, sharing: "private" as const },
                createdAt: "2026-05-16T05:00:00.000Z",
                id: "workspace-thread-B",
                hasSentMessages: true,
                origin: "original",
                title: "Workspace B",
                updatedAt: "2026-05-16T05:00:00.000Z",
                usedAnonymization: false,
                context: EMPTY_THREAD_CONTEXT,
                decision: null,
                pinState: "unpinned",
                readState: "read",
              },
            ],
          },
          {
            workspaceId: "workspace-B",
            workspaceName: "Matter B",
            workspaceColor: "--option-amber",
            threads: [
              {
                access: { type: "owner" as const, sharing: "private" as const },
                createdAt: "2026-05-16T06:00:00.000Z",
                id: "workspace-thread-D",
                hasSentMessages: true,
                origin: "original",
                title: "Workspace D",
                updatedAt: "2026-05-16T06:00:00.000Z",
                usedAnonymization: false,
                context: EMPTY_THREAD_CONTEXT,
                decision: null,
                pinState: "unpinned",
                readState: "read",
              },
              {
                access: { type: "owner" as const, sharing: "private" as const },
                createdAt: "2026-05-16T04:00:00.000Z",
                id: "workspace-thread-C",
                hasSentMessages: true,
                origin: "original",
                title: "Workspace C",
                updatedAt: "2026-05-16T04:00:00.000Z",
                usedAnonymization: false,
                context: EMPTY_THREAD_CONTEXT,
                decision: null,
                pinState: "unpinned",
                readState: "read",
              },
            ],
          },
        ],
      },
    ]);

    expect(result.global.map((thread) => thread.id)).toEqual([
      "global-A",
      "global-B",
    ]);
    expect(result.workspaces).toMatchObject([
      {
        workspaceId: "workspace-A",
        threads: [{ id: "workspace-thread-A" }, { id: "workspace-thread-B" }],
      },
      {
        workspaceId: "workspace-B",
        threads: [{ id: "workspace-thread-D" }, { id: "workspace-thread-C" }],
      },
    ]);
    expect(
      listChatHistoryItems(result).map((thread) => ({
        id: thread.id,
        origin: thread.origin,
        scope: thread.scope,
        workspaceId:
          thread.scope === "workspace" ? thread.workspaceId : undefined,
        workspaceName:
          thread.scope === "workspace" ? thread.workspaceName : undefined,
      })),
    ).toEqual([
      {
        id: "global-A",
        origin: "original",
        scope: "global",
        workspaceId: undefined,
        workspaceName: undefined,
      },
      {
        id: "workspace-thread-A",
        origin: "original",
        scope: "workspace",
        workspaceId: "workspace-A",
        workspaceName: "Matter A",
      },
      {
        id: "workspace-thread-D",
        origin: "original",
        scope: "workspace",
        workspaceId: "workspace-B",
        workspaceName: "Matter B",
      },
      {
        id: "global-B",
        origin: "fork",
        scope: "global",
        workspaceId: undefined,
        workspaceName: undefined,
      },
      {
        id: "workspace-thread-B",
        origin: "original",
        scope: "workspace",
        workspaceId: "workspace-A",
        workspaceName: "Matter A",
      },
      {
        id: "workspace-thread-C",
        origin: "original",
        scope: "workspace",
        workspaceId: "workspace-B",
        workspaceName: "Matter B",
      },
    ]);
  });
});

describe("invalidateChatThreadLists", () => {
  test("invalidates grouped threads and workspace activity together", async () => {
    const queryClient = new QueryClient();
    const groupedKey = groupedChatThreadsOptions({
      activeOrganizationId: "organization-a",
      userId: "user-a",
    }).queryKey;
    const activityKey = workspaceActivityOptions({
      activeOrganizationId: "organization-a",
      key: { userId: "user-a", workspaceId: "workspace-a" },
    }).queryKey;
    queryClient.setQueryData(groupedKey, { pageParams: [], pages: [] });
    queryClient.setQueryData(activityKey, { pageParams: [], pages: [] });

    await invalidateChatThreadLists({
      queryClient,
      workspaceId: "workspace-a",
    });

    expect(queryClient.getQueryState(groupedKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(activityKey)?.isInvalidated).toBe(true);
  });

  test("refetches the active history without fetching inactive searches", async () => {
    const queryClient = new QueryClient();
    const activeKey = chatKeys.groupedThreads({
      activeOrganizationId: "organization-a",
      userId: "user-a",
    });
    const inactiveSearchKey = chatKeys.groupedThreads({
      activeOrganizationId: "organization-a",
      search: toSearchQuery("nda"),
      userId: "user-a",
    });
    let activeFetches = 0;
    let inactiveFetches = 0;
    const activeObserver = new QueryObserver(queryClient, {
      queryKey: activeKey,
      queryFn: async () => {
        activeFetches += 1;
        return { pages: [] };
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    const unsubscribe = activeObserver.subscribe(() => undefined);

    await activeObserver.refetch();
    await queryClient.query({
      queryKey: inactiveSearchKey,
      queryFn: async () => {
        inactiveFetches += 1;
        return { pages: [] };
      },
      staleTime: Number.POSITIVE_INFINITY,
    });

    await invalidateGroupedChatThreads(queryClient);

    expect(activeFetches).toBe(2);
    expect(inactiveFetches).toBe(1);
    expect(queryClient.getQueryState(inactiveSearchKey)?.isInvalidated).toBe(
      true,
    );
    unsubscribe();
  });
});

describe("buildSendRequestBody", () => {
  beforeEach(() => {
    __resetChatRequestStateForTests();
  });

  test("includes the preferred send mode from the chat surface", () => {
    const threadId = toChatThreadId("thread-A");
    expect(
      buildSendRequestBody({
        context: {
          ...CLOUD_CHAT_SURFACE,
          getSendMode: () => CHAT_SEND_MODE.anonymized,
        },
        key: { scope: "global", threadId },
        messages: [createMessage()],
        run: { runId: "run-A", threadId },
      }),
    ).toMatchObject({
      sendMode: CHAT_SEND_MODE.anonymized,
      threadId: "thread-A",
    });
  });

  test("names where the surface runs its turns, stella included", () => {
    const threadId = toChatThreadId("thread-A");
    const bodyFor = (runTarget: ChatRunTarget) =>
      buildSendRequestBody({
        context: { getRunTarget: () => runTarget },
        key: { scope: "global", threadId },
        messages: [createMessage()],
        run: { runId: "run-A", threadId },
      });
    const local: ChatRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "full_auto",
      reasoningEffort: null,
    };
    expect(bodyFor(local).runTarget).toEqual(local);
    // The server runs a send that names no target where its thread runs, so
    // a member who picked cloud on a thread that ran on a computer must say so.
    expect(bodyFor({ kind: "cloud", approvals: "ask" }).runTarget).toEqual({
      kind: "cloud",
      approvals: "ask",
    });
  });

  test("a consult names a target only for a member who picked stella's models", () => {
    const key = {
      scope: "global",
      threadId: toChatThreadId("thread-A"),
    } as const;
    const consult: ChatConsultRequest = {
      workers: [
        { kind: "local", harness: "claude-code", modelId: "claude-sonnet-4-6" },
        { kind: "local", harness: "codex", modelId: "gpt-5-codex" },
      ],
    };
    const consultFor = (runTarget: ChatRunTarget) => {
      setChatConsult(key, consult);
      return buildSendRequestBody({
        context: { getRunTarget: () => runTarget },
        key,
        messages: [createMessage()],
        run: { runId: "run-A", threadId: key.threadId },
      });
    };
    const cloud = { kind: "cloud", approvals: "full_auto" } as const;
    expect(consultFor(cloud)).toMatchObject({ consult, runTarget: cloud });
    const computer = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "full_auto",
      reasoningEffort: null,
    } as const;
    const body = consultFor(computer);
    expect(body).toMatchObject({ consult });
    expect("runTarget" in body).toBe(false);
  });

  test("forwards the complete native AG-UI interrupt continuation", () => {
    const threadId = toChatThreadId("thread-A");
    const body = buildSendRequestBody({
      context: CLOUD_CHAT_SURFACE,
      key: { scope: "global", threadId },
      messages: [{ ...createMessage(), role: "assistant" }],
      run: {
        parentRunId: "run-parent",
        resume: [
          {
            interruptId: "approval_tool-A",
            payload: true,
            status: "resolved",
          },
          {
            interruptId: "approval_tool-B",
            payload: "ignored-vendor-payload",
            status: "cancelled",
          },
        ],
        runId: "run-child",
        threadId,
      },
    });

    expect(body).toMatchObject({
      parentRunId: "run-parent",
      resume: [
        {
          interruptId: "approval_tool-A",
          payload: true,
          status: "resolved",
        },
        {
          interruptId: "approval_tool-B",
          status: "cancelled",
        },
      ],
      runId: "run-child",
      threadId: "thread-A",
    });
    expect(body.resume?.[1]).not.toHaveProperty("payload");
  });

  test("sends every active document a context can carry", () => {
    const threadId = toChatThreadId("thread-active-documents");
    const context = {
      getActiveDecision: () => ({ decisionId: "decision-A" }),
      getActiveDraft: () => ({
        docxEditSnapshot: {
          blocks: [{ id: "draft-block", kind: "heading", text: "Draft" }],
        },
        fileName: "draft.docx",
        originChatMessageId: "message-origin",
        originChatThreadId: threadId,
        toolCallId: "tool-draft",
      }),
      getActiveExternal: () => ({
        title: "Source",
        url: "https://example.com",
      }),
      getActiveFile: () => ({
        entityId: "entity-A",
        fileName: "document.docx",
      }),
      getActiveLibraryEdition: () => ({ editionId: "edition-A" }),
      getActiveSkill: () => ({ skillId: "skill-A", skillName: "Review" }),
      getActiveStatute: () => ({ documentId: "statute-A" }),
      getActiveTemplate: () => ({
        fileName: "template.docx",
        templateId: "template-A",
      }),
    } as const satisfies ChatThreadOptionsContext;

    const body = buildSendRequestBody({
      context: { ...CLOUD_CHAT_SURFACE, ...context },
      key: { scope: "global", threadId },
      messages: [createMessage("message-A")],
      run: { runId: "run-A", threadId },
    });

    // Declared and sent are the same set, in both directions: a getter the
    // send path forgets to copy fails here rather than going out silently.
    expect(Object.keys(ACTIVE_DOCUMENT_SEND_FIELD).toSorted()).toEqual(
      Object.keys(context).toSorted(),
    );
    const declared = Object.values(ACTIVE_DOCUMENT_SEND_FIELD).toSorted();
    expect(
      Object.values(ACTIVE_DOCUMENT_SEND_FIELD)
        .filter((field) => body[field] !== undefined)
        .toSorted(),
    ).toEqual(declared);
  });

  test("normalizes context values at the transport boundary", () => {
    const threadId = toChatThreadId("thread-A");
    // Adding a block attribute requires proving that it survives the same
    // transport projection as all the existing preconditions.
    type Block = NonNullable<
      ActiveFileContext["docxEditSnapshot"]
    >["blocks"][number];
    const completeBlock = {
      blockContentHash: "abc0000000000000000000000001a2b3",
      displayLabel: "1.",
      id: "draft-block",
      kind: "heading",
      styleId: "Heading1",
      text: "Draft title",
    } as const satisfies Required<Block>;
    const body = buildSendRequestBody({
      context: {
        ...CLOUD_CHAT_SURFACE,
        getActiveDecision: () => ({ decisionId: "decision-A" }),
        getActiveDraft: () => ({
          docxEditSnapshot: {
            blocks: [completeBlock],
          },
          fileName: "draft.docx",
          originChatMessageId: "message-origin",
          originChatThreadId: threadId,
          toolCallId: "tool-draft",
        }),
        getActiveExternal: () => ({
          connectorSlug: undefined,
          provider: "reader",
          sourceToolName: "lookup",
          snippet: "",
          text: undefined,
          title: "Source",
          url: "https://example.com",
        }),
        getActiveFile: () => ({
          docxEditSnapshot: {
            blocks: [
              {
                blockContentHash: undefined,
                displayLabel: undefined,
                id: "block-A",
                kind: "paragraph",
                styleId: undefined,
                text: "Text",
              },
            ],
            canApplyEdits: undefined,
          },
          entityId: "entity-A",
          fileFieldId: undefined,
          fileName: "document.docx",
          supportsDocxEdits: undefined,
        }),
        getActiveSkill: () => ({
          skillId: undefined,
          skillName: "Review",
        }),
        getActiveStatute: () => ({ documentId: "statute-A" }),
        getSendMode: () => CHAT_SEND_MODE.anonymized,
      },
      key: { scope: "global", threadId },
      messages: [createMessage("message-A")],
      run: { runId: "run-A", threadId },
    });

    expect(body).toMatchObject({
      activeDecision: { decisionId: "decision-A" },
      activeStatute: { documentId: "statute-A" },
      activeExternal: {
        provider: "reader",
        sourceToolName: "lookup",
        snippet: "",
        title: "Source",
        url: "https://example.com",
      },
      activeDraft: {
        docxEditSnapshot: {
          blocks: [completeBlock],
        },
        fileName: "draft.docx",
        originChatMessageId: "message-origin",
        originChatThreadId: threadId,
        toolCallId: "tool-draft",
      },
      activeFile: {
        docxEditSnapshot: {
          blocks: [
            {
              id: "block-A",
              kind: "paragraph",
              text: "Text",
            },
          ],
        },
        entityId: "entity-A",
        fileName: "document.docx",
      },
      activeSkill: { skillName: "Review" },
      message: { id: "message-A" },
    });
    expect(body.activeFile?.docxEditSnapshot?.blocks.at(0)).not.toHaveProperty(
      "blockContentHash",
    );
    expect(body.activeFile).not.toHaveProperty("fileFieldId");
    expect(body.activeFile).not.toHaveProperty("supportsDocxEdits");
    expect(body.activeExternal).not.toHaveProperty("connectorSlug");
    expect(body.activeExternal).not.toHaveProperty("text");
    expect(body.activeSkill).not.toHaveProperty("skillId");
    expect(body.activeFile?.docxEditSnapshot).not.toHaveProperty(
      "canApplyEdits",
    );
    expect(body.activeFile?.docxEditSnapshot?.blocks[0]).not.toHaveProperty(
      "displayLabel",
    );
    expect(body.activeFile?.docxEditSnapshot?.blocks[0]).not.toHaveProperty(
      "styleId",
    );
  });

  test("preserves a raw override across continuation requests in the same turn", () => {
    const threadId = toChatThreadId("thread-A");
    const key = { scope: "global", threadId } as const;

    expect(
      buildSendRequestBody({
        context: {
          ...CLOUD_CHAT_SURFACE,
          getSendMode: () => CHAT_SEND_MODE.anonymized,
        },
        key,
        messages: [createMessage()],
        requestBody: { sendMode: CHAT_SEND_MODE.rawOverride },
        run: { runId: "run-A", threadId },
      }),
    ).toMatchObject({
      sendMode: CHAT_SEND_MODE.rawOverride,
      threadId: "thread-A",
    });
    expect(
      buildSendRequestBody({
        context: {
          ...CLOUD_CHAT_SURFACE,
          getSendMode: () => CHAT_SEND_MODE.anonymized,
        },
        key,
        messages: [
          createMessage(),
          {
            id: "assistant-A",
            role: "assistant",
            parts: [
              {
                arguments: JSON.stringify({
                  typescriptCode: "return entities;",
                }),
                id: "tool-call-A",
                input: { typescriptCode: "return entities;" },
                output: { success: true, result: [] },
                state: "complete",
                name: "execute_typescript",
                type: "tool-call",
              },
            ],
          },
        ],
        run: { runId: "run-B", threadId },
      }),
    ).toMatchObject({
      sendMode: CHAT_SEND_MODE.rawOverride,
      threadId: "thread-A",
    });
  });

  test("preserves DOCX edit preferences across approval continuations", () => {
    const threadId = toChatThreadId("thread-A");
    const key = { scope: "global", threadId } as const;
    let editApplyMode: "auto" | "manual" = "auto";
    let docxEditRepresentation: "tracked-changes" | "direct" | undefined =
      "tracked-changes";
    const context = {
      ...CLOUD_CHAT_SURFACE,
      getDocxEditRepresentation: () => docxEditRepresentation,
      getEditApplyMode: () => editApplyMode,
    };

    expect(
      buildSendRequestBody({
        context,
        key,
        messages: [createMessage("message-A")],
        run: { runId: "run-A", threadId },
      }),
    ).toMatchObject({
      docxEditRepresentation: "tracked-changes",
      editApplyMode: "auto",
    });

    editApplyMode = "manual";
    docxEditRepresentation = undefined;
    expect(
      buildSendRequestBody({
        context,
        key,
        messages: [
          createMessage("message-A"),
          {
            id: "assistant-A",
            role: "assistant",
            parts: [],
          },
        ],
        run: { runId: "run-B", threadId },
      }),
    ).toMatchObject({
      docxEditRepresentation: "tracked-changes",
      editApplyMode: "auto",
    });

    editApplyMode = "auto";
    docxEditRepresentation = "direct";
    expect(
      buildSendRequestBody({
        context,
        key,
        messages: [createMessage("message-A"), createMessage("message-B")],
        run: { runId: "run-C", threadId },
      }),
    ).toMatchObject({
      docxEditRepresentation: "direct",
      editApplyMode: "auto",
    });
  });

  test("restores DOCX edit preferences after a reload during approval", () => {
    const threadId = toChatThreadId("thread-A");
    const key = { scope: "global", threadId } as const;
    const initial = buildSendRequestBody({
      context: {
        ...CLOUD_CHAT_SURFACE,
        getDocxEditRepresentation: () => "direct",
        getEditApplyMode: () => "auto",
      },
      key,
      messages: [createMessage("message-A")],
      run: { runId: "run-A", threadId },
    });
    expect(initial.message.metadata).toMatchObject({
      docxEditPreferences: {
        docxEditRepresentation: "direct",
        editApplyMode: "auto",
      },
    });

    __resetChatRequestStateForTests();
    expect(
      buildSendRequestBody({
        context: {
          ...CLOUD_CHAT_SURFACE,
          getDocxEditRepresentation: () => "tracked-changes",
          getEditApplyMode: () => "manual",
        },
        key,
        messages: [
          {
            ...createMessage("message-A"),
            metadata: {
              docxEditPreferences: {
                docxEditRepresentation: "direct",
                editApplyMode: "auto",
              },
            },
          },
          { id: "assistant-A", role: "assistant", parts: [] },
        ],
        run: { runId: "run-B", threadId },
      }),
    ).toMatchObject({
      docxEditRepresentation: "direct",
      editApplyMode: "auto",
    });
  });

  test("uses enqueue-time DOCX preferences instead of live selectors", () => {
    const threadId = toChatThreadId("thread-A");
    const body = buildSendRequestBody({
      context: {
        ...CLOUD_CHAT_SURFACE,
        getDocxEditRepresentation: () => "direct",
        getEditApplyMode: () => "auto",
      },
      key: { scope: "global", threadId },
      messages: [createMessage("queued-message")],
      requestBody: {
        docxEditRepresentation: "tracked-changes",
        editApplyMode: "auto",
      },
      run: { runId: "run-A", threadId },
    });

    expect(body).toMatchObject({
      docxEditRepresentation: "tracked-changes",
      editApplyMode: "auto",
      message: {
        metadata: {
          docxEditPreferences: {
            docxEditRepresentation: "tracked-changes",
            editApplyMode: "auto",
          },
        },
      },
    });
  });

  test("forwards the replay truncation target for tool-result continuations", () => {
    const threadId = toChatThreadId("thread-A");
    const truncateAfterMessageId = toSafeId<"chatMessage">(
      "22222222-2222-4222-8222-222222222222",
    );

    expect(
      buildSendRequestBody({
        context: {
          ...CLOUD_CHAT_SURFACE,
          getSendMode: () => CHAT_SEND_MODE.anonymized,
        },
        key: { scope: "global", threadId },
        messages: [createMessage()],
        requestBody: {
          sendMode: CHAT_SEND_MODE.rawOverride,
          truncateAfterMessageId,
        },
        run: { runId: "run-A", threadId },
      }),
    ).toMatchObject({
      sendMode: CHAT_SEND_MODE.rawOverride,
      threadId: "thread-A",
      truncateAfterMessageId,
    });
  });

  test("replaces the remembered send mode when the next user turn starts", () => {
    const threadId = toChatThreadId("thread-A");
    const key = { scope: "global", threadId } as const;

    buildSendRequestBody({
      context: {
        ...CLOUD_CHAT_SURFACE,
        getSendMode: () => CHAT_SEND_MODE.anonymized,
      },
      key,
      messages: [createMessage("message-A")],
      requestBody: { sendMode: CHAT_SEND_MODE.rawOverride },
      run: { runId: "run-A", threadId },
    });

    expect(
      buildSendRequestBody({
        context: {
          ...CLOUD_CHAT_SURFACE,
          getSendMode: () => CHAT_SEND_MODE.anonymized,
        },
        key,
        messages: [createMessage("message-A"), createMessage("message-B")],
        run: { runId: "run-B", threadId },
      }),
    ).toMatchObject({
      sendMode: CHAT_SEND_MODE.anonymized,
      threadId: "thread-A",
    });
  });
});

describe("chat runtime", () => {
  const previousFetch = globalThis.fetch;
  type FetchHandler = (
    ...args: Parameters<typeof fetch>
  ) => ReturnType<typeof fetch>;
  const createFetchMock = (handler: FetchHandler): typeof fetch =>
    Object.assign(handler, { preconnect: previousFetch.preconnect });

  beforeEach(() => {
    __resetChatRequestStateForTests();
    globalThis.fetch = previousFetch;
  });
  afterEach(() => {
    globalThis.fetch = previousFetch;
  });

  test("latches an explicitly stopped turn until authoritative hydration", async () => {
    const threadId = toChatThreadId("thread-stopped");
    const accepted = Promise.withResolvers<undefined>();
    globalThis.fetch = createFetchMock(async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (init?.method === "POST" && url.endsWith("/cancel")) {
        return Response.json({
          turn: {
            id: "018f0000-0000-7000-8000-00000000000a",
            reason: "user-stop",
            status: "cancelled",
          },
        });
      }
      await accepted.promise;
      return new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          },
        }),
        {
          headers: {
            "Content-Type": "text/event-stream",
            [CHAT_RESPONSE_HEADER.turnId]:
              "018f0000-0000-7000-8000-00000000000a",
          },
        },
      );
    });
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: () => {},
      onFinish: () => {},
      reloadThread: () => {},
    });

    const stream = sendThreadChatMessage(
      runtime,
      createOutgoingMessage("77777777-7777-4777-8777-777777777778"),
    );
    expect(runtime.getSnapshot().turnAbandoned).toBe(false);

    runtime.stop();

    expect(runtime.getSnapshot().turnAbandoned).toBe(true);
    accepted.resolve(undefined);
    await stream;
    expect(runtime.getSnapshot()).toMatchObject({
      status: "ready",
      turnAbandoned: true,
    });
  });

  test("exposes progressive create-document source from partial arguments", async () => {
    const threadId = toChatThreadId("thread-progressive-draft");
    const messageId = "66666666-6666-4666-8666-666666666666";
    globalThis.fetch = createFetchMock(async () =>
      createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-progressive-draft" },
        { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
        {
          type: "TOOL_CALL_START",
          parentMessageId: messageId,
          toolCallId: "tool-progressive-draft",
          toolCallName: "create-document",
          toolName: "create-document",
        },
        {
          type: "TOOL_CALL_ARGS",
          delta:
            '{"name":"Power of attorney","source":"@doc kind=other\\n@paragraph\\nProgress',
          toolCallId: "tool-progressive-draft",
        },
        {
          type: "TOOL_CALL_ARGS",
          delta: 'ive draft"}',
          toolCallId: "tool-progressive-draft",
        },
        {
          type: "TOOL_CALL_END",
          input: {
            name: "Power of attorney",
            source: "@doc kind=other\n@paragraph\nProgressive draft",
          },
          toolCallId: "tool-progressive-draft",
          toolCallName: "create-document",
          toolName: "create-document",
        },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: "run-progressive-draft",
          finishReason: "tool_calls",
        },
      ]),
    );
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
      // Emit before the next chunk is read: this test observes the draft
      // between two argument deltas.
      scheduleEmit: (callback) => {
        queueMicrotask(callback);
        return () => {};
      },
    });
    const observedSources: string[] = [];
    const unsubscribe = runtime.subscribe(() => {
      const draft = selectCreateDocumentDrafts(
        runtime.getSnapshot().messages,
      ).at(-1);
      if (draft?.source) {
        observedSources.push(draft.source);
      }
    });

    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage(
        "77777777-7777-4777-8777-777777777777",
        "Create a document",
      ),
    );
    unsubscribe();

    expect(observedSources).toContain("@doc kind=other\n@paragraph\nProgress");
    expect(observedSources.at(-1)).toBe(
      "@doc kind=other\n@paragraph\nProgressive draft",
    );
  });

  test("completes an editable draft before accepting its revision prompt", async () => {
    const threadId = toChatThreadId("thread-draft");
    const requests: unknown[] = [];
    const responseMessageIds = [
      "11111111-1111-4111-8111-111111111111",
      "44444444-4444-4444-8444-444444444444",
    ];
    globalThis.fetch = createFetchMock(async (_input, init) => {
      requests.push(parseJsonRequestBody(init));
      const messageId = responseMessageIds.at(requests.length - 1);
      if (messageId === undefined) {
        throw new Error("Unexpected chat request");
      }
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId: `run-${requests.length}` },
        { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId,
          delta: requests.length === 1 ? "Draft ready." : "Making it longer.",
        },
        { type: "TEXT_MESSAGE_END", messageId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: `run-${requests.length}`,
          finishReason: "stop",
        },
      ]);
    });

    const input = {
      name: "Power of attorney",
      source: "@doc kind=other locale=en page=A4\n@title Power of attorney",
    };
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          role: "assistant",
          parts: [
            {
              type: "tool-call",
              id: "tool-draft",
              name: "create-document",
              state: "input-complete",
              arguments: JSON.stringify(input),
              input,
            },
          ],
        },
      ],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
    });

    await runtime.addToolResult({
      tool: "create-document",
      toolCallId: "tool-draft",
      output: {
        success: true,
        destination: "draft",
        fileName: "Power of attorney.docx",
      },
    });

    expect(requests.at(0)).toMatchObject({
      forwardedProps: {
        message: {
          role: "assistant",
          parts: [
            {
              type: "tool-call",
              id: "tool-draft",
              state: "complete",
              output: { success: true, destination: "draft" },
            },
            { type: "tool-result", toolCallId: "tool-draft" },
          ],
        },
      },
    });

    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage(
        "55555555-5555-4555-8555-555555555555",
        "Make it three pages.",
      ),
    );

    expect(requests).toHaveLength(2);
    expect(requests.at(1)).toMatchObject({
      forwardedProps: {
        message: {
          role: "user",
          parts: [{ type: "text", content: "Make it three pages." }],
        },
      },
    });
    expect(runtime.getSnapshot().messages.at(-1)).toMatchObject({
      role: "assistant",
      parts: [{ type: "text", content: "Making it longer." }],
    });
  });

  test("rolls back an optimistic tool result when its continuation is rejected", async () => {
    const threadId = toChatThreadId("thread-rejected-draft-result");
    const input = {
      name: "Power of attorney",
      source: "@doc kind=other locale=en page=A4",
    };
    const pendingMessage = {
      id: "33333333-3333-4333-8333-333333333334",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "tool-rejected-draft",
          name: "create-document",
          state: "input-complete",
          arguments: JSON.stringify(input),
          input,
        },
      ],
    } as const satisfies PersistedChatMessage;
    globalThis.fetch = createFetchMock(
      async () =>
        new Response(
          JSON.stringify({
            code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
            message: "Chat continuation does not match its awaited interaction",
          }),
          { headers: { "Content-Type": "application/json" }, status: 400 },
        ),
    );
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [pendingMessage],
      key: { scope: "global", threadId },
      onError: () => {},
      onFinish: () => {},
      reloadThread: () => {},
    });

    const result = await Result.tryPromise(async () => {
      await runtime.addToolResult({
        tool: "create-document",
        toolCallId: "tool-rejected-draft",
        output: {
          success: true,
          destination: "draft",
          fileName: "Power of attorney.docx",
        },
      });
    });

    expect(Result.isError(result)).toBe(true);
    expect<PersistedChatMessage[]>(runtime.getSnapshot().messages).toEqual([
      pendingMessage,
    ]);
  });

  test("preserves an accepted tool result when its downstream stream fails", async () => {
    const threadId = toChatThreadId("thread-accepted-draft-result");
    const input = {
      name: "Power of attorney",
      source: "@doc kind=other locale=en page=A4",
    };
    const pendingMessage = {
      id: "33333333-3333-4333-8333-333333333335",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "tool-accepted-draft",
          name: "create-document",
          state: "input-complete",
          arguments: JSON.stringify(input),
          input,
        },
      ],
    } as const satisfies PersistedChatMessage;
    globalThis.fetch = createFetchMock(async () =>
      createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-stream-failure" },
        { type: "RUN_ERROR", message: "upstream failure" },
      ]),
    );
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [pendingMessage],
      key: { scope: "global", threadId },
      onError: () => {},
      onFinish: () => {},
      reloadThread: () => {},
    });
    const output = {
      success: true,
      destination: "draft",
      fileName: "Power of attorney.docx",
    };

    const result = await Result.tryPromise(async () => {
      await runtime.addToolResult({
        tool: "create-document",
        toolCallId: "tool-accepted-draft",
        output,
      });
    });

    expect(Result.isError(result)).toBe(true);
    expect(runtime.getSnapshot().messages.at(0)?.parts.at(0)).toMatchObject({
      state: "complete",
      output,
    });
  });

  test("preserves an accepted tool result when post-accept processing is refused", async () => {
    const threadId = toChatThreadId("thread-accepted-refused-draft-result");
    const input = {
      name: "Power of attorney",
      source: "@doc kind=other locale=en page=A4",
    };
    const pendingMessage = {
      id: "33333333-3333-4333-8333-333333333337",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "tool-accepted-refused-draft",
          name: "create-document",
          state: "input-complete",
          arguments: JSON.stringify(input),
          input,
        },
      ],
    } as const satisfies PersistedChatMessage;
    globalThis.fetch = createFetchMock(
      async () =>
        new Response(
          JSON.stringify({
            code: CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal,
            message: "This request cannot cross the configured AI boundary",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              [CHAT_RESPONSE_HEADER.turnId]: "turn-refused-at-boundary",
            },
            status: 422,
          },
        ),
    );
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [pendingMessage],
      key: { scope: "global", threadId },
      onError: () => {},
      onFinish: () => {},
      reloadThread: () => {},
    });
    const output = {
      success: true,
      destination: "draft",
      fileName: "Power of attorney.docx",
    };

    const result = await Result.tryPromise(async () => {
      await runtime.addToolResult({
        tool: "create-document",
        toolCallId: "tool-accepted-refused-draft",
        output,
      });
    });

    expect(Result.isError(result)).toBe(true);
    expect(runtime.getSnapshot().messages.at(0)?.parts.at(0)).toMatchObject({
      state: "complete",
      output,
    });
  });

  const askUserAnswerCases = [
    {
      name: "a refused answer did not go out",
      respond: (init) =>
        commandRefusal(
          init,
          {
            code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
            message: "Chat continuation does not match its awaited interaction",
          },
          400,
        ),
      delivery: "not_sent",
      state: "input-complete",
    },
    {
      name: "an answer stored before the turn was refused went out",
      respond: () =>
        new Response(
          JSON.stringify({
            code: CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed,
            message: "The turn could not be anonymized",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              [CHAT_RESPONSE_HEADER.turnId]: "turn-refused-at-boundary",
            },
            status: 422,
          },
        ),
      delivery: "sent",
      state: "complete",
    },
    {
      name: "an answer the server took went out, though its stream failed",
      respond: () =>
        createSseResponse([
          { type: "RUN_STARTED", threadId: "thread", runId: "run-failed" },
          { type: "RUN_ERROR", message: "upstream failure" },
        ]),
      delivery: "sent",
      state: "complete",
    },
  ] as const satisfies readonly {
    delivery: ChatAnswerDelivery;
    name: string;
    respond: (init: RequestInit | undefined) => Response;
    state: string;
  }[];
  for (const { name, respond, delivery, state } of askUserAnswerCases) {
    test(`an ask-user card hears whether its answers were taken: ${name}`, async () => {
      const input = {
        analysis: "The deadline decides the schedule.",
        questions: [
          { question: "When is the deadline?", reason: "Sets the schedule." },
        ],
      };
      globalThis.fetch = createFetchMock(async (_input, init) => respond(init));
      const failed = Promise.withResolvers<undefined>();
      const errors: Error[] = [];
      const runtime = createChatRuntime({
        approvalCeiling: UNREAD_APPROVAL_CEILING,
        activeTurnId: null,
        context: CLOUD_CHAT_SURFACE,
        initialMessages: [
          {
            id: "33333333-3333-4333-8333-333333333338",
            role: "assistant",
            parts: [
              {
                type: "tool-call",
                id: "tool-ask",
                name: "ask-user",
                state: "input-complete",
                arguments: JSON.stringify(input),
                input,
              },
            ],
          },
        ],
        key: {
          scope: "global",
          threadId: toChatThreadId(`thread-ask-${delivery}`),
        },
        onError: (error) => {
          errors.push(error);
          failed.resolve(undefined);
        },
        onFinish: () => {},
        reloadThread: () => {},
      });

      expect(
        await runtime.answerAskUser({
          toolCallId: "tool-ask",
          output: {
            answers: [{ question: "When is the deadline?", answer: "Friday" }],
          },
        }),
      ).toBe(delivery);
      // An answer the server took settles before its stream fails.
      await failed.promise;
      expect(runtime.getSnapshot().messages.at(0)?.parts.at(0)).toMatchObject({
        state,
      });
      expect(errors).toHaveLength(1);
    });
  }

  test("isolates a rejected tool-result attempt from its queued retry", async () => {
    const threadId = toChatThreadId("thread-queued-draft-result-retry");
    const input = {
      name: "Power of attorney",
      source: "@doc kind=other locale=en page=A4",
    };
    const pendingMessage = {
      id: "33333333-3333-4333-8333-333333333336",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "tool-queued-draft",
          name: "create-document",
          state: "input-complete",
          arguments: JSON.stringify(input),
          input,
        },
      ],
    } as const satisfies PersistedChatMessage;
    let releaseFirstRequest = () => {};
    const firstRequestMayFinish = new Promise<void>((resolve) => {
      releaseFirstRequest = resolve;
    });
    let noteFirstRequestStarted = () => {};
    const firstRequestStarted = new Promise<void>((resolve) => {
      noteFirstRequestStarted = resolve;
    });
    let requestCount = 0;
    globalThis.fetch = createFetchMock(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        noteFirstRequestStarted();
        await firstRequestMayFinish;
        return new Response(
          JSON.stringify({
            code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
            message: "Chat continuation does not match its awaited interaction",
          }),
          { headers: { "Content-Type": "application/json" }, status: 400 },
        );
      }
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-retry-success" },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: "run-retry-success",
          finishReason: "stop",
          outcome: { type: "success" },
        },
      ]);
    });
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [pendingMessage],
      key: { scope: "global", threadId },
      onError: () => {},
      onFinish: () => {},
      reloadThread: () => {},
    });
    const firstOutput = {
      success: true,
      destination: "draft",
      fileName: "Rejected.docx",
    };
    const retryOutput = {
      success: true,
      destination: "draft",
      fileName: "Accepted.docx",
    };

    const firstAttempt = Result.tryPromise(async () => {
      await runtime.addToolResult({
        tool: "create-document",
        toolCallId: "tool-queued-draft",
        output: firstOutput,
      });
    });
    await firstRequestStarted;
    const retry = Result.tryPromise(async () => {
      await runtime.addToolResult({
        tool: "create-document",
        toolCallId: "tool-queued-draft",
        output: retryOutput,
      });
    });

    expect(requestCount).toBe(1);
    releaseFirstRequest();
    const [firstResult, retryResult] = await Promise.all([firstAttempt, retry]);

    expect(Result.isError(firstResult)).toBe(true);
    expect(Result.isOk(retryResult)).toBe(true);
    expect(requestCount).toBe(2);
    expect(runtime.getSnapshot().messages.at(0)?.parts.at(0)).toMatchObject({
      state: "complete",
      output: retryOutput,
    });
  });

  test("streams reasoning and final text through tanstack ChatClient", async () => {
    const threadId = toChatThreadId("thread-A");
    const requests: unknown[] = [];
    let finishCount = 0;

    globalThis.fetch = createFetchMock(async (_input, init) => {
      requests.push(parseJsonRequestBody(init));
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-A" },
        {
          type: "TEXT_MESSAGE_START",
          messageId: assistantMessageId,
          role: "assistant",
        },
        {
          type: "REASONING_MESSAGE_CONTENT",
          messageId: assistantMessageId,
          delta: "Reading the prompt.",
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: assistantMessageId,
          delta: "Ahoj!",
        },
        { type: "TEXT_MESSAGE_END", messageId: assistantMessageId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: "run-A",
          finishReason: "stop",
        },
      ]);
    });

    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: {
        ...CLOUD_CHAT_SURFACE,
        getSendMode: () => CHAT_SEND_MODE.anonymized,
      },
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {
        finishCount += 1;
      },
      reloadThread: () => {},
    });

    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222201"),
      {
        body: { sendMode: CHAT_SEND_MODE.rawOverride },
      },
    );

    expect(requests).toHaveLength(1);
    expect(requests.at(0)).toMatchObject({
      forwardedProps: {
        message: {
          parts: [{ type: "text", content: "ahoj" }],
          role: "user",
        },
        sendMode: CHAT_SEND_MODE.rawOverride,
      },
      threadId,
    });
    expect(finishCount).toBe(1);
    expect(runtime.getSnapshot()).toMatchObject({
      status: "ready",
      messages: [
        {
          role: "user",
          parts: [{ type: "text", content: "ahoj" }],
        },
        {
          id: assistantMessageId,
          role: "assistant",
          parts: [
            { type: "thinking", content: "Reading the prompt." },
            { type: "text", content: "Ahoj!" },
          ],
        },
      ],
    });
  });

  test("marks TanStack reload as an explicit regeneration request", async () => {
    const threadId = toChatThreadId("thread-A");
    const userMessageId = "22222222-2222-4222-8222-222222222205";
    const requests: unknown[] = [];

    globalThis.fetch = createFetchMock(async (_input, init) => {
      requests.push(parseJsonRequestBody(init));
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-regenerate" },
        {
          type: "TEXT_MESSAGE_START",
          messageId: assistantMessageId,
          role: "assistant",
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: assistantMessageId,
          delta: "Replacement",
        },
        { type: "TEXT_MESSAGE_END", messageId: assistantMessageId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: "run-regenerate",
          finishReason: "stop",
        },
      ]);
    });

    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [
        createMessage(userMessageId),
        {
          id: "33333333-3333-4333-8333-333333333333",
          role: "assistant",
          parts: [{ type: "text", content: "Original" }],
        },
      ],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
    });

    expect(runtime.getSnapshot().turnsStarted).toBe(0);

    await runtime.reload();

    expect(requests).toHaveLength(1);
    expect(requests.at(0)).toMatchObject({
      forwardedProps: {
        message: { id: userMessageId, role: "user" },
        turnIntent: CHAT_TURN_INTENT.regenerate,
      },
    });
    // A retry is a turn the page started, which the turn announcer reads.
    expect(runtime.getSnapshot().turnsStarted).toBe(1);
  });

  test("streams reasoning-first chunks through tanstack ChatClient", async () => {
    const threadId = toChatThreadId("thread-A");
    let finishCount = 0;

    globalThis.fetch = createFetchMock(async () =>
      createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-A" },
        {
          type: "TEXT_MESSAGE_START",
          messageId: assistantMessageId,
          role: "assistant",
        },
        {
          type: "REASONING_MESSAGE_CONTENT",
          messageId: assistantMessageId,
          delta: "Thinking before answer.",
        },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: "run-A",
          finishReason: "stop",
        },
      ]),
    );

    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {
        finishCount += 1;
      },
      reloadThread: () => {},
    });

    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222202"),
    );

    expect(finishCount).toBe(1);
    expect(runtime.getSnapshot().messages.at(-1)).toMatchObject({
      id: assistantMessageId,
      role: "assistant",
      parts: [{ type: "thinking", content: "Thinking before answer." }],
    });
  });

  test("notifies subscribers when tanstack ChatClient sendMessage streams", async () => {
    const threadId = toChatThreadId("thread-A");
    const snapshots: PersistedChatMessage[][] = [];

    globalThis.fetch = createFetchMock(async () =>
      createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-A" },
        {
          type: "TEXT_MESSAGE_START",
          messageId: assistantMessageId,
          role: "assistant",
        },
        {
          type: "REASONING_MESSAGE_CONTENT",
          messageId: assistantMessageId,
          delta: "Checking context.",
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: assistantMessageId,
          delta: "Ahoj!",
        },
        { type: "TEXT_MESSAGE_END", messageId: assistantMessageId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: "run-A",
          finishReason: "stop",
        },
      ]),
    );

    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
    });
    const unsubscribe = runtime.subscribe(() => {
      snapshots.push(runtime.getSnapshot().messages);
    });

    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222203"),
    );
    unsubscribe();

    expect(snapshots.some((messages) => messages.length > 0)).toBe(true);
    expect(snapshots.at(-1)).toMatchObject([
      {
        role: "user",
        parts: [{ type: "text", content: "ahoj" }],
      },
      {
        role: "assistant",
        parts: [
          { type: "thinking", content: "Checking context." },
          { type: "text", content: "Ahoj!" },
        ],
      },
    ]);
  });

  test("exposes mounted-thread messages immediately before the response resolves", async () => {
    const threadId = toChatThreadId("thread-A");
    let markResponseRequested: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    const responseRequested = new Promise<void>((resolve) => {
      markResponseRequested = resolve;
    });
    let releaseResponse: () => void = () => {
      throw new Error("Chat response was not requested");
    };

    globalThis.fetch = createFetchMock(async () => {
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
        markResponseRequested();
      });
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-A" },
        {
          type: "TEXT_MESSAGE_START",
          messageId: assistantMessageId,
          role: "assistant",
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: assistantMessageId,
          delta: "Ahoj!",
        },
        { type: "TEXT_MESSAGE_END", messageId: assistantMessageId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: "run-A",
          finishReason: "stop",
        },
      ]);
    });

    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
    });
    const message = createOutgoingMessage(
      "22222222-2222-4222-8222-222222222204",
    );

    const sent = sendThreadChatMessage(runtime, message);

    expect(runtime.getSnapshot().messages).toMatchObject([
      {
        id: message.id,
        role: "user",
        parts: [{ type: "text", content: "ahoj" }],
      },
    ]);

    await responseRequested;
    releaseResponse();
    await sent;
  });

  test("exposes the first draft message immediately for the route handoff", async () => {
    const threadId = toChatThreadId("thread-A");
    let markResponseRequested: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    const responseRequested = new Promise<void>((resolve) => {
      markResponseRequested = resolve;
    });
    let releaseResponse: () => void = () => {
      throw new Error("Chat response was not requested");
    };

    globalThis.fetch = createFetchMock(async () => {
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
        markResponseRequested();
      });
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-A" },
        {
          type: "TEXT_MESSAGE_START",
          messageId: assistantMessageId,
          role: "assistant",
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: assistantMessageId,
          delta: "Ahoj!",
        },
        { type: "TEXT_MESSAGE_END", messageId: assistantMessageId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: "run-A",
          finishReason: "stop",
        },
      ]);
    });

    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
    });

    const messageId = toSafeId<"chatMessage">(
      "22222222-2222-4222-8222-222222222222",
    );
    const started = (
      await runtime.startRouteHandoffMessage({
        id: messageId,
        content: "ahoj",
      })
    ).unwrap();

    expect(started.messageId).toBe(messageId);
    expect(runtime.getSnapshot().messages).toMatchObject([
      {
        id: messageId,
        role: "user",
        parts: [{ type: "text", content: "ahoj" }],
      },
    ]);

    await responseRequested;
    releaseResponse();
    await started.stream;
  });

  test("batches native AG-UI approvals into one correlated child run", async () => {
    const threadId = toChatThreadId("thread-native-interrupt");
    const requests: unknown[] = [];
    let responseIndex = 0;
    let markContinuationRequested: () => void = () => {
      throw new Error("Native interrupt continuation was not requested");
    };
    const continuationRequested = new Promise<void>((resolve) => {
      markContinuationRequested = resolve;
    });
    let releaseContinuation: (response: Response) => void = () => {
      throw new Error("Native interrupt continuation was not awaited");
    };
    const continuationResponse = new Promise<Response>((resolve) => {
      releaseContinuation = resolve;
    });

    globalThis.fetch = createFetchMock(async (_input, init) => {
      const body = parseJsonRequestBody(init);
      const runId = parseChatRequestRunId(init);
      requests.push(body);
      if (responseIndex === 0) {
        responseIndex += 1;
        return createSseResponse([
          { type: "RUN_STARTED", threadId, runId },
          {
            type: "TOOL_CALL_START",
            parentMessageId: assistantMessageId,
            toolCallId: "tool-A",
            toolCallName: "web_search",
            toolName: "web_search",
          },
          {
            type: "TOOL_CALL_ARGS",
            delta: '{"query":"Winston Churchill quotes"}',
            toolCallId: "tool-A",
          },
          {
            type: "TOOL_CALL_END",
            input: { query: "Winston Churchill quotes" },
            toolCallId: "tool-A",
            toolCallName: "web_search",
            toolName: "web_search",
          },
          {
            type: "TOOL_CALL_START",
            parentMessageId: assistantMessageId,
            toolCallId: "tool-B",
            toolCallName: "web_search",
            toolName: "web_search",
          },
          {
            type: "TOOL_CALL_ARGS",
            delta: '{"query":"Clement Attlee quotes"}',
            toolCallId: "tool-B",
          },
          {
            type: "TOOL_CALL_END",
            input: { query: "Clement Attlee quotes" },
            toolCallId: "tool-B",
            toolCallName: "web_search",
            toolName: "web_search",
          },
          {
            type: "RUN_FINISHED",
            threadId,
            runId,
            finishReason: "tool_calls",
            outcome: {
              type: "interrupt",
              interrupts: [
                {
                  id: "approval_tool-A",
                  reason: "tool_call",
                  toolCallId: "tool-A",
                  metadata: {
                    kind: "approval",
                    toolName: "web_search",
                    input: { query: "Winston Churchill quotes" },
                    "tanstack:interruptBinding": {
                      v: 1,
                      kind: "tool-approval",
                      interruptId: "approval_tool-A",
                      interruptedRunId: runId,
                      generation: 0,
                      toolName: "web_search",
                      toolCallId: "tool-A",
                      originalArgs: {
                        query: "Winston Churchill quotes",
                      },
                      inputSchemaHash: "server-owned",
                      approvalSchemaHash:
                        PAYLOADLESS_APPROVAL.approvalSchemaHash,
                      responseSchemaHash:
                        PAYLOADLESS_APPROVAL.responseSchemaHash,
                    },
                  },
                },
                {
                  id: "approval_tool-B",
                  reason: "tool_call",
                  toolCallId: "tool-B",
                  metadata: {
                    kind: "approval",
                    toolName: "web_search",
                    input: { query: "Clement Attlee quotes" },
                    "tanstack:interruptBinding": {
                      v: 1,
                      kind: "tool-approval",
                      interruptId: "approval_tool-B",
                      interruptedRunId: runId,
                      generation: 0,
                      toolName: "web_search",
                      toolCallId: "tool-B",
                      originalArgs: {
                        query: "Clement Attlee quotes",
                      },
                      inputSchemaHash: "server-owned",
                      approvalSchemaHash:
                        PAYLOADLESS_APPROVAL.approvalSchemaHash,
                      responseSchemaHash:
                        PAYLOADLESS_APPROVAL.responseSchemaHash,
                    },
                  },
                },
              ],
            },
          },
        ]);
      }

      markContinuationRequested();
      return await continuationResponse;
    });

    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
    });

    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222205"),
    );
    let resolutionSettled = false;
    const resolution = Promise.all([
      runtime.resolveToolApproval({
        approved: true,
        id: "approval_tool-A",
      }),
      runtime.resolveToolApproval({
        approved: true,
        id: "approval_tool-B",
      }),
    ]).finally(() => {
      resolutionSettled = true;
    });
    await continuationRequested;
    expect(resolutionSettled).toBe(false);
    const childRunId = chatRequestRunId(requests.at(1));
    releaseContinuation(
      createSseResponse([
        { type: "RUN_STARTED", threadId, runId: childRunId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: childRunId,
          finishReason: "stop",
          outcome: { type: "success" },
        },
      ]),
    );
    await resolution;

    expect(requests).toHaveLength(2);
    const parentRunId = chatRequestRunId(requests.at(0));
    expect(requests.at(1)).toMatchObject({
      parentRunId,
      resume: [
        {
          interruptId: "approval_tool-A",
          payload: { approved: true },
          status: "resolved",
        },
        {
          interruptId: "approval_tool-B",
          payload: { approved: true },
          status: "resolved",
        },
      ],
      threadId,
    });
    expect(childRunId).not.toBe(parentRunId);
  });

  // TanStack refuses `sendMessage` while its interrupt manager still owns the
  // turn ("Use resumeInterrupts() instead"). The server's contract is the
  // reverse: a new turn supersedes the awaited one and cancels it. The
  // runtime must reconcile the two locally, or a user who ignores an approval
  // or a card cannot type anything until they answer it.
  const createPendingInterruptChunks = ({
    interrupt,
    runId,
    threadId,
    toolCall,
  }: {
    interrupt: Record<string, unknown>;
    runId: string;
    threadId: string;
    toolCall: { id: string; input: Record<string, unknown>; name: string };
  }) => [
    { type: "RUN_STARTED", threadId, runId },
    {
      type: "TOOL_CALL_START",
      parentMessageId: assistantMessageId,
      toolCallId: toolCall.id,
      toolCallName: toolCall.name,
      toolName: toolCall.name,
    },
    {
      type: "TOOL_CALL_ARGS",
      delta: JSON.stringify(toolCall.input),
      toolCallId: toolCall.id,
    },
    {
      type: "TOOL_CALL_END",
      input: toolCall.input,
      toolCallId: toolCall.id,
      toolCallName: toolCall.name,
      toolName: toolCall.name,
    },
    {
      type: "RUN_FINISHED",
      threadId,
      runId,
      finishReason: "tool_calls",
      outcome: { type: "interrupt", interrupts: [interrupt] },
    },
  ];

  const createApprovalInterrupt = (
    runId: string,
    toolCallId = "tool-save",
  ) => ({
    id: `approval_${toolCallId}`,
    reason: "tool_call",
    toolCallId,
    metadata: {
      kind: "approval",
      toolName: "save_playbook",
      input: { name: "Employment terms" },
      "tanstack:interruptBinding": {
        v: 1,
        kind: "tool-approval",
        interruptId: `approval_${toolCallId}`,
        interruptedRunId: runId,
        generation: 0,
        toolName: "save_playbook",
        toolCallId,
        originalArgs: { name: "Employment terms" },
        inputSchemaHash: "server-owned",
        approvalSchemaHash: PAYLOADLESS_APPROVAL.approvalSchemaHash,
        responseSchemaHash: PAYLOADLESS_APPROVAL.responseSchemaHash,
      },
    },
  });

  test("reports a refused interrupt answer with its TanStack code", async () => {
    const threadId = toChatThreadId("thread-refused-interrupt");
    const requests: unknown[] = [];
    globalThis.fetch = createFetchMock(async (_input, init) => {
      const runId = parseChatRequestRunId(init);
      requests.push(parseJsonRequestBody(init));
      if (requests.length === 1) {
        return createSseResponse(
          createPendingInterruptChunks({
            interrupt: createApprovalInterrupt(runId),
            runId,
            threadId,
            toolCall: {
              id: "tool-save",
              input: { name: "Employment terms" },
              name: "save_playbook",
            },
          }),
        );
      }
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId },
        {
          type: "RUN_ERROR",
          threadId,
          runId,
          message: "Private refusal text",
          metadata: {
            tanstack: {
              interruptErrors: [
                {
                  scope: "item",
                  code: "stale",
                  message: "Private refusal text",
                  source: "server",
                  retryable: false,
                  interruptId: "approval_tool-save",
                  threadId,
                  interruptedRunId: chatRequestRunId(requests.at(0)),
                  generation: 0,
                },
              ],
            },
          },
        },
      ]);
    });
    const errors: Error[] = [];
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        errors.push(error);
      },
      onFinish: () => {},
      reloadThread: () => {},
    });

    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222206"),
    );
    await runtime.resolveToolApproval({
      approved: true,
      id: "approval_tool-save",
    });

    expect(
      errors.map((error) => capturedExceptionIdentity(error)),
    ).toContainEqual({
      types: ["ChatInterruptSubmissionError"],
      fields: { "cause0.ChatInterruptSubmissionError.reason": "stale" },
      status: "complete",
    });
    runtime.leave();
  });

  test("keeps an answer the server kept when it refuses the continuation, and puts back one it did not", async () => {
    const answerRefused = async (run: number, kept: string | undefined) => {
      const threadId = toChatThreadId(
        `thread-refused-continuation-${String(run)}`,
      );
      const requests: unknown[] = [];
      globalThis.fetch = createFetchMock(async (_input, init) => {
        const runId = parseChatRequestRunId(init);
        requests.push(parseJsonRequestBody(init));
        if (requests.length === 1) {
          return createSseResponse(
            createPendingInterruptChunks({
              interrupt: createApprovalInterrupt(runId),
              runId,
              threadId,
              toolCall: {
                id: "tool-save",
                input: { name: "Employment terms" },
                name: "save_playbook",
              },
            }),
          );
        }
        // The continuation fails before its stream opens. Had accepting it
        // stored the answer, the refusal names it as kept.
        return Response.json(
          { code: "internal_server_error", message: "Chat turn failed" },
          {
            headers: {
              [CHAT_RESPONSE_HEADER.turnId]: "turn-refused-continuation",
              ...(kept === undefined
                ? {}
                : { [CHAT_RESPONSE_HEADER.interruptsCommitted]: kept }),
            },
            status: 500,
          },
        );
      });
      const errors: Error[] = [];
      const runtime = createChatRuntime({
        approvalCeiling: UNREAD_APPROVAL_CEILING,
        activeTurnId: null,
        context: CLOUD_CHAT_SURFACE,
        initialMessages: [],
        key: { scope: "global", threadId },
        onError: (error) => {
          errors.push(error);
        },
        onFinish: () => {},
        reloadThread: () => {},
      });
      await sendThreadChatMessage(
        runtime,
        createOutgoingMessage(
          `22222222-2222-4222-8222-22222222220${String(run)}`,
        ),
      );
      await runtime.resolveToolApproval({
        approved: true,
        id: "approval_tool-save",
      });
      const snapshot = runtime.getSnapshot();
      runtime.leave();
      return {
        approvalCard: snapshot.messages
          .flatMap(({ parts }) => parts)
          .find((part) => part.type === "tool-call"),
        errors: errors.map((error) => capturedExceptionIdentity(error)),
        // The roles the transcript shows, an answer with nothing in it
        // marked as such.
        roles: snapshot.messages.map(({ parts, role }) =>
          role === "assistant" && parts.length === 0 ? "empty answer" : role,
        ),
        requests: requests.length,
        status: snapshot.status,
      };
    };

    const kept = await answerRefused(7, "approval_tool-save");
    const putBack = await answerRefused(8, undefined);
    // A header naming an answer this request did not give keeps nothing.
    const misnamed = await answerRefused(9, "approval_tool-other");

    // The kept answer stays on its card, as a reload shows it; the other is
    // put back for the member to give again.
    expect(kept.approvalCard).toMatchObject({
      approval: { approved: true, id: engineApprovalId("tool-save") },
      state: "approval-responded",
    });
    expect(putBack.approvalCard).toMatchObject({
      approval: { id: engineApprovalId("tool-save") },
      state: "approval-requested",
    });
    expect(putBack.approvalCard).not.toMatchObject({
      approval: { approved: true },
    });
    expect(misnamed.approvalCard).toEqual(putBack.approvalCard);
    // Either way the page shows the server's refusal once, as the same
    // error, and asks nothing more of the server.
    expect(kept.status).toBe("error");
    expect(putBack.status).toBe("error");
    expect(kept.errors).not.toEqual([]);
    expect(kept.errors).toEqual(putBack.errors);
    expect(kept.requests).toBe(2);
    expect(putBack.requests).toBe(2);
    // The refused continuation adds no answer of its own: the transcript is
    // the question and the answer holding the card, as a reload shows it.
    expect(kept.roles).toEqual(["user", "assistant"]);
    expect(putBack.roles).toEqual(["user", "assistant"]);
  });

  test("an answer whose request is refused says it was not sent, and can be given again", async () => {
    const threadId = toChatThreadId("thread-refused-answer");
    const requests: unknown[] = [];
    globalThis.fetch = createFetchMock(async (_input, init) => {
      const runId = parseChatRequestRunId(init);
      requests.push(parseJsonRequestBody(init));
      switch (requests.length) {
        case 1:
          return createSseResponse(
            createPendingInterruptChunks({
              interrupt: createApprovalInterrupt(runId),
              runId,
              threadId,
              toolCall: {
                id: "tool-save",
                input: { name: "Employment terms" },
                name: "save_playbook",
              },
            }),
          );
        case 2:
          return Response.json(
            {
              code: API_VALIDATION_ERROR_CODE,
              issues: [{ constraint: "invalid", field: "forwardedProps" }],
              message: "Invalid request",
            },
            { status: 422 },
          );
        default:
          return createSseResponse([
            { type: "RUN_STARTED", threadId, runId },
            {
              type: "RUN_FINISHED",
              threadId,
              runId,
              finishReason: "stop",
              outcome: { type: "success" },
            },
          ]);
      }
    });
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: () => {},
      onFinish: () => {},
      reloadThread: () => {},
    });
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222210"),
    );
    const answer = async () => {
      await runtime.resolveToolApproval({
        approved: true,
        id: "approval_tool-save",
      });
      const { error, messages } = runtime.getSnapshot();
      return {
        card: messages
          .flatMap(({ parts }) => parts)
          .find((part) => part.type === "tool-call")?.state,
        error: findChatRequestError(error)?.kind,
      };
    };

    expect(await answer()).toEqual({
      card: "approval-requested",
      error: "answer_not_sent",
    });
    recordShownCallInput(threadId, "tool-save");
    expect(await answer()).toEqual({
      card: "approval-responded",
      error: undefined,
    });
    runtime.leave();

    const [, refused, taken] = requests;
    expect(JSON.stringify(refused)).not.toContain("shownCallInputs");
    expect(taken).toMatchObject({
      forwardedProps: { shownCallInputs: ["tool-save"] },
    });
  });

  test("keeps an answer whose continuation was accepted on a lost attempt, and follows the turn as stored", async () => {
    const threadId = toChatThreadId("thread-replayed-continuation");
    const posted: string[] = [];
    globalThis.fetch = createFetchMock(async (_input, init) => {
      const runId = parseChatRequestRunId(init);
      posted.push(init?.method ?? "GET");
      if (posted.length === 1) {
        return createSseResponse(
          createPendingInterruptChunks({
            interrupt: createApprovalInterrupt(runId),
            runId,
            threadId,
            toolCall: {
              id: "tool-save",
              input: { name: "Employment terms" },
              name: "save_playbook",
            },
          }),
        );
      }
      // The first attempt's answer is lost; the server took it, so the
      // retry is a replay, which carries no header of kept answers.
      if (posted.length === 2) {
        throw new TypeError("Failed to fetch");
      }
      return Response.json(
        {
          code: CHAT_COMMAND_ERROR_CODE.replayed,
          message: "The command was accepted earlier; join its turn",
        },
        {
          headers: {
            [CHAT_RESPONSE_HEADER.turnId]: "turn-replayed-continuation",
          },
          status: 409,
        },
      );
    });
    const errors: Error[] = [];
    let reloads = 0;
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        errors.push(error);
      },
      onFinish: () => {},
      reloadThread: () => {
        reloads += 1;
      },
    });
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222210"),
    );
    await runtime.resolveToolApproval({
      approved: true,
      id: "approval_tool-save",
    });
    const snapshot = runtime.getSnapshot();
    runtime.leave();

    // The answer stays given, the page shows no failure, and it reads the
    // thread as stored to follow the turn the first attempt started.
    expect(
      snapshot.messages
        .flatMap(({ parts }) => parts)
        .find((part) => part.type === "tool-call"),
    ).toMatchObject({
      approval: { approved: true, id: engineApprovalId("tool-save") },
      state: "approval-responded",
    });
    expect(errors).toEqual([]);
    expect(snapshot.error).toBeUndefined();
    expect(reloads).toBeGreaterThan(0);
    expect(posted).toEqual(["POST", "POST", "POST"]);
  });

  const createClientToolInterrupt = (runId: string) => ({
    id: "client_tool_tool-ask",
    reason: "tanstack:client_tool_execution",
    message: "Client tool ask-user is ready to run",
    toolCallId: "tool-ask",
    responseSchema: {},
    metadata: {
      kind: "client_tool",
      toolName: "ask-user",
      input: { question: "Which position titles should the playbook cover?" },
      "tanstack:interruptBinding": {
        v: 1,
        kind: "client-tool-execution",
        interruptId: "client_tool_tool-ask",
        interruptedRunId: runId,
        generation: 0,
        toolName: "ask-user",
        toolCallId: "tool-ask",
        outputSchemaHash: "server-owned",
        responseSchemaHash: "server-owned",
      },
    },
  });

  /** Answer a turn paused on the member while the server answers the
   *  continuation with `answer`. */
  const answerPausedTurn = async ({
    answer,
    interrupt,
    respond,
    thread,
    toolCall,
  }: {
    answer: () => Promise<Response>;
    interrupt: (runId: string) => Record<string, unknown>;
    respond: (
      runtime: ReturnType<typeof createChatRuntime>,
    ) => Promise<unknown>;
    thread: string;
    toolCall: { id: string; input: Record<string, unknown>; name: string };
  }) => {
    const threadId = toChatThreadId(thread);
    let requests = 0;
    globalThis.fetch = createFetchMock(async (_input, init) => {
      requests += 1;
      if (requests > 1) {
        return await answer();
      }
      const runId = parseChatRequestRunId(init);
      return createSseResponse(
        createPendingInterruptChunks({
          interrupt: interrupt(runId),
          runId,
          threadId,
          toolCall,
        }),
      );
    });
    const errors: Error[] = [];
    let reloads = 0;
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        errors.push(error);
      },
      onFinish: () => {},
      reloadThread: () => {
        reloads += 1;
      },
    });
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222211"),
    );
    const outcome = await Result.tryPromise({
      try: async () => await respond(runtime),
      catch: (error) => error,
    });
    const shown = runtime.getSnapshot().error;
    runtime.leave();
    return { errors, outcome, reloads, requests, shown };
  };

  const answerAskedQuestion = async (
    thread: string,
    answer: () => Promise<Response>,
  ) =>
    await answerPausedTurn({
      answer,
      interrupt: createClientToolInterrupt,
      respond: async (runtime) =>
        await runtime.addToolResult({
          tool: "ask-user",
          toolCallId: "tool-ask",
          output: { answers: [{ question: "Which side?", answer: "Buyer" }] },
        }),
      thread,
      toolCall: {
        id: "tool-ask",
        input: { question: "Which side?" },
        name: "ask-user",
      },
    });

  const turnAlreadySettled = async () =>
    await Promise.resolve(
      Response.json(
        {
          code: CHAT_TURN_NOT_OWNED_ERROR_CODE,
          message: "Chat turn has no durable execution owner",
        },
        { status: 409 },
      ),
    );

  test("a tool result whose continuation lost the connection fails with that cause, reported once", async () => {
    const lost = new TypeError("Failed to fetch");
    const { errors, outcome, requests, shown } = await answerAskedQuestion(
      "thread-result-connection-lost",
      async () => await Promise.reject(lost),
    );
    expect(requests).toBeGreaterThan(1);
    expect(Result.isError(outcome)).toBe(true);
    if (Result.isError(outcome)) {
      expect(findChatRequestError(outcome.error)?.kind).toBe(
        "connection_failed",
      );
      expect(findChatRequestError(outcome.error)?.cause).toBe(lost);
      expect(outcome.error).toBe(shown);
      expect(errors).toHaveLength(1);
      expect(errors.at(0)).toBe(shown);
    }
  });

  test("a tool result whose continuation the server failed fails with the server's answer", async () => {
    const { errors, outcome, shown } = await answerAskedQuestion(
      "thread-result-server-failure",
      async () =>
        await Promise.resolve(
          Response.json({ message: "Internal error" }, { status: 500 }),
        ),
    );
    expect(Result.isError(outcome)).toBe(true);
    if (Result.isError(outcome)) {
      expect(chatRefusal(outcome.error)?.status).toBe(500);
      expect(outcome.error).toBe(shown);
      expect(errors).toHaveLength(1);
      expect(errors.at(0)).toBe(shown);
    }
  });

  test("a tool result for a turn the server already settled fails nothing and reloads the thread", async () => {
    const { errors, outcome, reloads, requests } = await answerAskedQuestion(
      "thread-result-settled-turn",
      turnAlreadySettled,
    );
    expect(requests).toBe(2);
    expect(outcome).toEqual(Result.ok(undefined));
    expect(errors).toEqual([]);
    expect(reloads).toBe(1);
  });

  test("an approval of a turn the server already settled fails nothing and reloads the thread", async () => {
    const { errors, outcome, reloads, requests, shown } =
      await answerPausedTurn({
        answer: turnAlreadySettled,
        interrupt: createApprovalInterrupt,
        respond: async (runtime) =>
          await runtime.resolveToolApproval({
            approved: true,
            id: "approval_tool-save",
          }),
        thread: "thread-approval-settled-turn",
        toolCall: {
          id: "tool-save",
          input: { name: "Employment terms" },
          name: "save_playbook",
        },
      });
    expect(requests).toBe(2);
    expect(outcome).toEqual(Result.ok("closed"));
    expect(errors).toEqual([]);
    expect(shown).toBeUndefined();
    expect(reloads).toBe(1);
  });

  const sendWhileInterruptPending = async ({
    interruptFor,
    threadId,
    toolCall,
  }: {
    interruptFor: (runId: string) => Record<string, unknown>;
    threadId: ReturnType<typeof toChatThreadId>;
    toolCall: { id: string; input: Record<string, unknown>; name: string };
  }) => {
    const requests: unknown[] = [];
    const followUpAssistantId = "11111111-1111-4111-8111-111111111112";
    globalThis.fetch = createFetchMock(async (_input, init) => {
      const runId = parseChatRequestRunId(init);
      requests.push(parseJsonRequestBody(init));
      if (requests.length === 1) {
        return createSseResponse(
          createPendingInterruptChunks({
            interrupt: interruptFor(runId),
            runId,
            threadId,
            toolCall,
          }),
        );
      }
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId },
        {
          type: "TEXT_MESSAGE_START",
          messageId: followUpAssistantId,
          role: "assistant",
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: followUpAssistantId,
          delta: "Two titles: Engineer and Counsel.",
        },
        { type: "TEXT_MESSAGE_END", messageId: followUpAssistantId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId,
          finishReason: "stop",
          outcome: { type: "success" },
        },
      ]);
    });
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
    });

    const firstMessageId = "22222222-2222-4222-8222-222222222301";
    const followUpMessageId = "22222222-2222-4222-8222-222222222302";
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage(firstMessageId, "Save the playbook"),
    );
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage(
        followUpMessageId,
        "Before saving, briefly list the position titles you plan to include.",
      ),
    );

    return { firstMessageId, followUpMessageId, requests, runtime };
  };

  const expectSupersededSend = ({
    firstMessageId,
    followUpMessageId,
    requests,
    runtime,
  }: Awaited<ReturnType<typeof sendWhileInterruptPending>>) => {
    expect(requests).toHaveLength(2);
    expect(requests.at(1)).toMatchObject({
      forwardedProps: { message: { id: followUpMessageId } },
    });
    expect(requests.at(1)).not.toHaveProperty("resume");
    expect(requests.at(1)).not.toHaveProperty("parentRunId");
    const snapshot = runtime.getSnapshot();
    expect(
      snapshot.messages
        .filter((message) => message.role === "user")
        .map((message) => message.id),
    ).toEqual([firstMessageId, followUpMessageId]);
    expect(snapshot).toMatchObject({
      error: undefined,
      status: "ready",
      turnAbandoned: false,
    });
  };

  test("supersedes a pending tool approval when the user sends a new message", async () => {
    const sent = await sendWhileInterruptPending({
      interruptFor: createApprovalInterrupt,
      threadId: toChatThreadId("thread-superseded-approval"),
      toolCall: {
        id: "tool-save",
        input: { name: "Employment terms" },
        name: "save_playbook",
      },
    });
    expectSupersededSend(sent);

    // The superseded card stays in the transcript until the server's
    // snapshot or the authoritative refresh replaces it. Answering it late
    // must not start a request: the server already cancelled that
    // interaction when it accepted the new turn.
    await sent.runtime.resolveToolApproval({
      approved: true,
      id: "approval_tool-save",
    });
    expect(sent.requests).toHaveLength(2);
  });

  test("supersedes a pending ask-user card when the user sends a new message", async () => {
    const sent = await sendWhileInterruptPending({
      interruptFor: createClientToolInterrupt,
      threadId: toChatThreadId("thread-superseded-card"),
      toolCall: {
        id: "tool-ask",
        input: { question: "Which position titles should the playbook cover?" },
        name: "ask-user",
      },
    });
    expectSupersededSend(sent);
  });

  // The server holds a run's RUN_FINISHED, which carries the interrupt an
  // answer resolves, until it has stored the turn. The card is on screen and
  // answerable before that, so an answer can arrive while the request is still
  // open and the page does not know the interrupt yet. That answer must still
  // continue the turn once the run hands the interrupt over, not stay on the
  // card with nothing sent.
  const earlyAnswerCases = [
    {
      kind: "an ask-user card",
      interruptFor: createClientToolInterrupt,
      toolCall: {
        id: "tool-ask",
        input: { question: "Which position titles should the playbook cover?" },
        name: "ask-user",
      },
      answer: async (runtime: ReturnType<typeof createChatRuntime>) => {
        await runtime.addToolResult({
          tool: "ask-user",
          toolCallId: "tool-ask",
          output: {
            answers: [
              {
                question: "Which position titles should the playbook cover?",
                answer: "Engineer and Counsel",
              },
            ],
          },
        });
      },
      resume: {
        interruptId: "client_tool_tool-ask",
        payload: {
          answers: [
            {
              question: "Which position titles should the playbook cover?",
              answer: "Engineer and Counsel",
            },
          ],
        },
        status: "resolved",
      },
    },
    {
      kind: "a tool approval",
      interruptFor: createApprovalInterrupt,
      toolCall: {
        id: "tool-save",
        input: { name: "Employment terms" },
        name: "save_playbook",
      },
      answer: async (runtime: ReturnType<typeof createChatRuntime>) => {
        await runtime.resolveToolApproval({
          approved: true,
          id: "approval_tool-save",
        });
      },
      resume: {
        interruptId: "approval_tool-save",
        payload: { approved: true },
        status: "resolved",
      },
    },
  ] as const;

  for (const answerCase of earlyAnswerCases) {
    test(`continues the turn when ${answerCase.kind} is answered before its run finishes`, async () => {
      const threadId = toChatThreadId(`thread-early-${answerCase.toolCall.id}`);
      const encoder = new TextEncoder();
      const requests: unknown[] = [];
      let pushFirstStream: (
        chunks: readonly Record<string, unknown>[],
      ) => void = () => {
        throw new Error("The first request was not made");
      };
      let closeFirstStream: () => void = () => {
        throw new Error("The first request was not made");
      };
      let markContinuationRequested: () => void = () => {
        throw new Error("The continuation promise was not created");
      };
      const continuationRequested = new Promise<void>((resolve) => {
        markContinuationRequested = resolve;
      });
      let markFirstRequestMade: (runId: string) => void = () => {
        throw new Error("The first request promise was not created");
      };
      const firstRequestMade = new Promise<string>((resolve) => {
        markFirstRequestMade = resolve;
      });

      globalThis.fetch = createFetchMock(async (_input, init) => {
        const runId = parseChatRequestRunId(init);
        requests.push(parseJsonRequestBody(init));
        if (requests.length === 1) {
          const body = new ReadableStream<Uint8Array>({
            start: (controller) => {
              pushFirstStream = (chunks) => {
                for (const chunk of chunks) {
                  controller.enqueue(
                    encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`),
                  );
                }
              };
              closeFirstStream = () => {
                controller.close();
              };
            },
          });
          markFirstRequestMade(runId);
          return new Response(body, {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        markContinuationRequested();
        return createSseResponse([
          { type: "RUN_STARTED", threadId, runId },
          {
            type: "RUN_FINISHED",
            threadId,
            runId,
            finishReason: "stop",
            outcome: { type: "success" },
          },
        ]);
      });
      const runtime = createChatRuntime({
        approvalCeiling: UNREAD_APPROVAL_CEILING,
        activeTurnId: null,
        context: CLOUD_CHAT_SURFACE,
        initialMessages: [],
        key: { scope: "global", threadId },
        onError: (error) => {
          throw error;
        },
        onFinish: () => {},
        reloadThread: () => {},
      });

      const hasCompleteToolCall = () =>
        runtime
          .getSnapshot()
          .messages.some((message) =>
            message.parts.some(
              (part) =>
                part.type === "tool-call" &&
                part.id === answerCase.toolCall.id &&
                part.state === "input-complete",
            ),
          );
      const toolCallShown = Promise.withResolvers<undefined>();
      const unsubscribe = runtime.subscribe(() => {
        if (hasCompleteToolCall()) {
          toolCallShown.resolve(undefined);
        }
      });
      const sent = sendThreadChatMessage(
        runtime,
        createOutgoingMessage(
          "22222222-2222-4222-8222-222222222401",
          "Save the playbook",
        ),
      );
      const firstRunId = await firstRequestMade;
      const chunks = createPendingInterruptChunks({
        interrupt: answerCase.interruptFor(firstRunId),
        runId: firstRunId,
        threadId,
        toolCall: answerCase.toolCall,
      });
      pushFirstStream(chunks.filter((chunk) => chunk.type !== "RUN_FINISHED"));
      await toolCallShown.promise;
      // The answer leaves while the run that asked is still open, and before
      // the page has seen the interrupt it resolves.
      expect(runtime.getSnapshot().isLoading).toBe(true);
      expect(
        chunks.filter((chunk) => chunk.type === "RUN_FINISHED"),
      ).toHaveLength(1);

      const answered = answerCase.answer(runtime);
      pushFirstStream(chunks.filter((chunk) => chunk.type === "RUN_FINISHED"));
      closeFirstStream();
      await sent;
      await answered;
      await continuationRequested;
      unsubscribe();

      expect(requests).toHaveLength(2);
      expect(requests.at(1)).toMatchObject({
        parentRunId: firstRunId,
        resume: [answerCase.resume],
        threadId,
      });
    });
  }

  /** A page on a turn that waits for two approvals, which go together; every
   *  later request of the page is answered with `respond`. */
  const openTwoApprovals = async (
    respond: (
      runId: string,
      init: RequestInit | undefined,
    ) => Response | Promise<Response>,
  ) => {
    const threadId = toChatThreadId("thread-two-approvals");
    const requests: unknown[] = [];
    const toolCallChunks = (id: string) => [
      {
        type: "TOOL_CALL_START",
        parentMessageId: assistantMessageId,
        toolCallId: id,
        toolCallName: "save_playbook",
        toolName: "save_playbook",
      },
      {
        type: "TOOL_CALL_ARGS",
        delta: JSON.stringify({ name: "Employment terms" }),
        toolCallId: id,
      },
      {
        type: "TOOL_CALL_END",
        input: { name: "Employment terms" },
        toolCallId: id,
        toolCallName: "save_playbook",
        toolName: "save_playbook",
      },
    ];
    globalThis.fetch = createFetchMock(async (_input, init) => {
      const runId = parseChatRequestRunId(init);
      requests.push(parseJsonRequestBody(init));
      if (requests.length > 1) {
        return await respond(runId, init);
      }
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId },
        ...toolCallChunks("tool-first"),
        ...toolCallChunks("tool-second"),
        {
          type: "RUN_FINISHED",
          threadId,
          runId,
          finishReason: "tool_calls",
          outcome: {
            type: "interrupt",
            interrupts: [
              createApprovalInterrupt(runId, "tool-first"),
              createApprovalInterrupt(runId, "tool-second"),
            ],
          },
        },
      ]);
    });
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: () => {},
      onFinish: () => {},
      reloadThread: () => {},
    });
    const leave = runtime.subscribe(() => {});
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage(
        "22222222-2222-4222-8222-222222222303",
        "Save both playbooks",
      ),
    );
    const approve = async (card: "first" | "second") =>
      await runtime.resolveToolApproval({
        approved: true,
        id: `approval_tool-${card}`,
      });
    return { approve, leave, requests, runtime };
  };

  const finishedRun = (runId: string) =>
    createSseResponse([
      { type: "RUN_STARTED", threadId: "thread-two-approvals", runId },
      {
        type: "RUN_FINISHED",
        threadId: "thread-two-approvals",
        runId,
        finishReason: "stop",
        outcome: { type: "success" },
      },
    ]);

  // An answer to one card of a batch waits for the rest of the batch before
  // it is submitted. A message that supersedes the batch withdraws what the
  // answer waited for; the answer concludes then, it does not wait forever.
  test("concludes a partly answered approval batch when a new message supersedes it", async () => {
    const { approve, requests, runtime } = await openTwoApprovals(finishedRun);
    const firstAnswer = approve("first");
    // The answer is applied on a microtask; let it wait for the batch.
    await flushMicrotasks();
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage(
        "22222222-2222-4222-8222-222222222304",
        "Save neither for now.",
      ),
    );
    // The new message went instead of the answer.
    expect(await firstAnswer).toBe("closed");

    expect(requests).toHaveLength(2);
    expect(requests.at(1)).not.toHaveProperty("resume");
    expect(runtime.getSnapshot()).toMatchObject({
      error: undefined,
      status: "ready",
    });
  });

  // Another tab decides, this one reads the thread anew, and the last view of
  // this runtime goes.
  test("an approval that waits for another one does not go with a page that leaves", async () => {
    const { approve, leave, requests } = await openTwoApprovals(finishedRun);
    const firstAnswer = approve("first");
    await flushMicrotasks();
    leave();
    expect(await firstAnswer).toBe("not_sent");
    expect(requests).toHaveLength(1);
  });

  const TWO_APPROVALS_ENDS = {
    "that the server takes are sent": [finishedRun, "sent", 1],
    "that another tab decided meanwhile are not sent": [
      (_runId, init) =>
        commandRefusal(
          init,
          { code: CHAT_CONTINUATION_REJECTED_ERROR_CODE, message: "Decided" },
          400,
        ),
      "not_sent",
      1,
    ],
    "refused before the server looked for them are not sent": [
      () => Response.json({ message: "Too many requests" }, { status: 429 }),
      "not_sent",
      1,
    ],
    "that a gateway gave up on may have arrived": [
      () => new Response("Gateway timeout", { status: 504 }),
      "unknown",
      1,
    ],
    "to a turn settled meanwhile are closed": [
      () =>
        Response.json(
          { code: CHAT_TURN_NOT_OWNED_ERROR_CODE, message: "Settled" },
          { status: 409 },
        ),
      "closed",
      1,
    ],
    "whose response is lost may have arrived": [
      () => {
        throw new TypeError("Failed to fetch");
      },
      "unknown",
      1 + CHAT_COMMAND_MAX_RETRIES,
    ],
  } as const satisfies Record<
    string,
    readonly [
      (runId: string, init: RequestInit | undefined) => Response,
      ChatAnswerDelivery,
      number,
    ]
  >;
  for (const [name, [respond, delivery, attempts]] of Object.entries(
    TWO_APPROVALS_ENDS,
  )) {
    test(`two approvals ${name}`, async () => {
      const { approve, requests } = await openTwoApprovals(respond);
      const firstAnswer = approve("first");
      await flushMicrotasks();
      expect(await Promise.all([firstAnswer, approve("second")])).toEqual([
        delivery,
        delivery,
      ]);
      // After the one that started the turn.
      expect(requests).toHaveLength(1 + attempts);
    });
  }

  // The local interrupt state is dropped before the server accepts the new
  // message. A send that then fails is the turn's error: the runtime reports
  // it so the thread refreshes from the server, and a runtime rebuilt from a
  // transcript that still ends on the approval answers it without a native
  // interrupt.
  test("reports a send that fails after superseding an approval, which the rebuilt runtime can still answer", async () => {
    const threadId = toChatThreadId("thread-superseded-send-failed");
    const requests: unknown[] = [];
    globalThis.fetch = createFetchMock(async (_input, init) => {
      const runId = parseChatRequestRunId(init);
      requests.push(parseJsonRequestBody(init));
      if (requests.length === 1) {
        return createSseResponse(
          createPendingInterruptChunks({
            interrupt: createApprovalInterrupt(runId),
            runId,
            threadId,
            toolCall: {
              id: "tool-save",
              input: { name: "Employment terms" },
              name: "save_playbook",
            },
          }),
        );
      }
      if (requests.length === 2) {
        return new Response(
          JSON.stringify({ code: "INTERNAL", message: "Unavailable" }),
          {
            headers: { "Content-Type": "application/json" },
            status: 500,
          },
        );
      }
      return createSseResponse([
        { type: "RUN_STARTED", threadId, runId },
        {
          type: "RUN_FINISHED",
          threadId,
          runId,
          finishReason: "stop",
          outcome: { type: "success" },
        },
      ]);
    });
    const reported: Error[] = [];
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        reported.push(error);
      },
      onFinish: () => {},
      reloadThread: () => {},
    });
    const firstMessageId = "22222222-2222-4222-8222-222222222305";
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage(firstMessageId, "Save the playbook"),
    );
    // What the server stores while the send below never reaches it.
    const serverTranscript = runtime.getSnapshot().messages;
    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage(
        "22222222-2222-4222-8222-222222222306",
        "Before saving, list the position titles.",
      ),
    );

    expect(requests).toHaveLength(2);
    expect(reported).toHaveLength(1);
    expect(runtime.getSnapshot().status).toBe("error");

    // The server never accepted the message, so its transcript still ends on
    // the approval request; the refresh `onError` triggers rebuilds the
    // runtime from it.
    expect(serverTranscript.at(-1)?.parts.at(0)).toMatchObject({
      state: "approval-requested",
      type: "tool-call",
    });
    const rebuilt = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: serverTranscript,
      key: { scope: "global", threadId },
      onError: (error) => {
        throw error;
      },
      onFinish: () => {},
      reloadThread: () => {},
    });
    await rebuilt.resolveToolApproval({
      approved: true,
      id: "approval_tool-save",
    });

    expect(requests).toHaveLength(3);
    expect(requests.at(2)).toMatchObject({
      forwardedProps: {
        message: {
          role: "assistant",
          parts: [
            {
              approval: { approved: true, id: engineApprovalId("tool-save") },
              state: "approval-responded",
              type: "tool-call",
            },
          ],
        },
      },
    });
  });

  test("native chat admission refusals render identically over HTTP, stream and reload", async () => {
    for (const code of Object.values(ACTION_ADMISSION_CODES)) {
      const metadata = ACTION_ADMISSION_REFUSALS[code];
      const refusal = {
        code,
        ...metadata,
        ...(code === ACTION_ADMISSION_CODES.concurrencyBusy
          ? { retryAfterMs: 1250 }
          : {}),
        contactUrl: "https://example.test/contact",
      };
      const stored = {
        id: assistantMessageId,
        role: "assistant",
        parts: [],
        metadata: {
          turnOutcome: { type: "failed", error: "unknown", refusal },
        },
      } satisfies PersistedChatMessage;
      const expected = actionAdmissionOutcome(
        getChatAssistantTurnError(stored),
      );
      const responses = {
        http: () =>
          new Response(JSON.stringify(refusal), {
            headers: { "Content-Type": "application/json" },
            status: metadata.status,
          }),
        stream: (threadId: ChatThreadId) =>
          createSseResponse([
            { type: "RUN_STARTED", threadId, runId: "run-refused" },
            {
              type: "RUN_ERROR",
              code,
              message: metadata.message,
              rawEvent: refusal,
            },
          ]),
      };
      for (const [transport, response] of Object.entries(responses)) {
        const threadId = toChatThreadId(`thread-${code}-${transport}`);
        globalThis.fetch = createFetchMock(async () => response(threadId));
        const reported: Error[] = [];
        const runtime = createChatRuntime({
          approvalCeiling: UNREAD_APPROVAL_CEILING,
          activeTurnId: null,
          context: CLOUD_CHAT_SURFACE,
          initialMessages: [],
          key: { scope: "global", threadId },
          onError: (error) => {
            reported.push(error);
          },
          onFinish: () => {},
          reloadThread: () => {},
        });
        await sendThreadChatMessage(
          runtime,
          createOutgoingMessage("22222222-2222-4222-8222-222222222204"),
        );
        expect(reported).toHaveLength(1);
        expect(actionAdmissionOutcome(reported.at(0))).toEqual(expected);
        expect(actionAdmissionOutcome(runtime.getSnapshot().error)).toEqual(
          expected,
        );
        expect(runtime.getSnapshot().status).toBe("error");
      }
    }
  });

  // A refused chat request must not reach the user as the connection
  // adapter's opaque `HTTP error! status: 400`. `postChatRequest` reads the body
  // while the response is whole and rejects with an APIError; TanStack wraps
  // that rejection in its own StreamReadError, so the API's status and code
  // survive on the cause the error reporter walks, not on the top-level error.
  test("carries the API status and code of a refused chat request on the reported cause", async () => {
    const threadId = toChatThreadId("thread-refused");
    globalThis.fetch = createFetchMock(
      async () =>
        new Response(
          JSON.stringify({
            code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
            message: "Chat continuation does not match its awaited interaction",
          }),
          { headers: { "Content-Type": "application/json" }, status: 400 },
        ),
    );
    const reported: unknown[] = [];
    const runtime = createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId },
      onError: (error) => {
        reported.push(error);
      },
      onFinish: () => {},
      reloadThread: () => {},
    });

    await sendThreadChatMessage(
      runtime,
      createOutgoingMessage("22222222-2222-4222-8222-222222222204"),
    );

    const refusal = reported
      .filter((error) => error instanceof Error)
      .map((error) => error.cause)
      .find((cause) => APIError.is(cause));
    expect(APIError.is(refusal)).toBe(true);
    if (APIError.is(refusal)) {
      expect(refusal.status).toBe(400);
      expect(refusal.code).toBe(CHAT_CONTINUATION_REJECTED_ERROR_CODE);
      expect(refusal.rawMessage).toBe(
        "Chat continuation does not match its awaited interaction",
      );
    }
  });
});

describe("chat runtime identity across query refetch", () => {
  // Shape a `ChatThreadFetched`-like value: a live runtime plus the
  // post-turn context estimate that changes every turn. Each queryFn run
  // creates and registers a fresh runtime, so consecutive fetches carry
  // distinct runtime identities.
  const buildFetched = (estimatedTokens: number) => ({
    chat: createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context: CLOUD_CHAT_SURFACE,
      initialMessages: [],
      key: { scope: "global", threadId: toChatThreadId("thread-shared") },
      onError: () => {},
      onFinish: () => {},
      reloadThread: () => {},
    }),
    olderCursor: null as string | null,
    contextMatterIds: [] as string[],
    lastActivityAt: null as string | null,
    webSearchAvailable: false,
    webSearchEnabled: false,
    context: {
      source: "estimate" as const,
      estimatedTokens,
      triggerTokens: 200_000,
      breakdown: {
        summaryTokens: 0,
        conversationTokens: estimatedTokens,
        attachmentTokens: 0,
      },
    },
  });

  test("structural sharing would strip the runtime's send capability", async () => {
    const prev = buildFetched(100);
    const next = buildFetched(200);

    // This is exactly what TanStack's default structural sharing does on a
    // refetch. Because `context` changed it rebuilds the parent, and because
    // the runtime's method closures differ across runs it rebuilds `chat`
    // into a fresh `{}` copy: neither the previous nor the freshly registered
    // runtime, and (via `Object.keys`) without the runtime's `Symbol` brand.
    const shared = replaceEqualDeep(prev, next);

    expect(shared.chat).not.toBe(prev.chat);
    expect(shared.chat).not.toBe(next.chat);

    // The rebuilt copy was never registered in the send-capability WeakMap,
    // so sending through it panics ("Missing thread send capability"). This
    // is the corruption `chatThreadOptions`' `structuralSharing: false` avoids
    // by handing the registered runtime back verbatim.
    expect(
      await rejectionOf(
        sendThreadChatMessage(
          shared.chat,
          createOutgoingMessage("22222222-2222-4222-8222-2222222222aa"),
        ),
      ),
    ).toHaveProperty(
      "message",
      expect.stringContaining("Missing thread send capability"),
    );
  });

  test("chatThreadOptions opts out of structural sharing", () => {
    const options = chatThreadOptions({
      activeOrganizationId: "org-A",
      key: { scope: "global", threadId: toChatThreadId("thread-opts") },
      context: { allowMissingThread: true },
    });

    // Guards the known requirement: this query keeps
    // `structuralSharing: false` (each refetch hands back a fresh object;
    // see the option's inline comment for the history and rationale).
    expect(options.structuralSharing).toBe(false);
  });
});

describe("acquireChatRuntime reconcile", () => {
  const previousFetch = globalThis.fetch;
  type FetchHandler = (
    ...args: Parameters<typeof fetch>
  ) => ReturnType<typeof fetch>;
  const createFetchMock = (handler: FetchHandler): typeof fetch =>
    Object.assign(handler, { preconnect: previousFetch.preconnect });

  beforeEach(() => {
    __resetChatRequestStateForTests();
    globalThis.fetch = previousFetch;
  });
  afterEach(() => {
    globalThis.fetch = previousFetch;
    mock.restore();
  });

  const threadId = toChatThreadId("thread-acquire");
  const threadRef = { scope: "global", threadId } as const;
  const activeOrganizationId = "org_test";

  const buildThreadData = (
    overrides: Partial<ChatThreadFetched> = {},
  ): ChatThreadFetched => ({
    access: { type: "owner", sharing: "private" },
    authorship: { type: "owner" },
    activeTurnId: null,
    attachedFiles: { fileCount: 0, files: [] },
    forkProvenance: { type: "none" },
    messages: [],
    olderCursor: null,
    contextMatterIds: [],
    lastActivityAt: null,
    // Each thread read the test builds sets out after the ones before it.
    readAt: nextChatThreadTick(),
    threadRevision: null,
    activeSkill: null,
    threadExists: true,
    usedAnonymization: false,
    webSearchAvailable: false,
    webSearchEnabled: false,
    context: null,
    model: null,
    reasoningEffort: null,
    runTarget: CHAT_CLOUD_RUN_TARGET,
    runTargetSource: "chat",
    ...overrides,
  });

  const newerThreadData = () =>
    buildThreadData({
      lastActivityAt: "2026-07-08T10:00:00.000Z",
      messages: [
        createMessage("message-A"),
        {
          id: assistantMessageId,
          role: "assistant",
          parts: [{ type: "text", content: "Ahoj!" }],
        },
      ],
    });

  const createFinishedSseChunks = () => [
    { type: "RUN_STARTED", threadId, runId: "run-A" },
    {
      type: "TEXT_MESSAGE_START",
      messageId: assistantMessageId,
      role: "assistant",
    },
    {
      type: "TEXT_MESSAGE_CONTENT",
      messageId: assistantMessageId,
      delta: "Ahoj!",
    },
    { type: "TEXT_MESSAGE_END", messageId: assistantMessageId },
    { type: "RUN_FINISHED", threadId, runId: "run-A", finishReason: "stop" },
  ];

  const createApprovalSseChunks = (runId: string) => [
    { type: "RUN_STARTED", threadId, runId },
    {
      type: "TEXT_MESSAGE_START",
      messageId: assistantMessageId,
      role: "assistant",
    },
    {
      type: "TOOL_CALL_START",
      parentMessageId: assistantMessageId,
      toolCallId: "tool-A",
      toolCallName: "web_search",
      toolName: "web_search",
    },
    {
      type: "TOOL_CALL_ARGS",
      delta: '{"query":"Winston Churchill quotes"}',
      toolCallId: "tool-A",
    },
    {
      type: "TOOL_CALL_END",
      input: { query: "Winston Churchill quotes" },
      toolCallId: "tool-A",
      toolCallName: "web_search",
      toolName: "web_search",
    },
    {
      type: "RUN_FINISHED",
      threadId,
      runId,
      finishReason: "tool_calls",
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: "approval_tool-A",
            reason: "tool_call",
            toolCallId: "tool-A",
            metadata: {
              kind: "approval",
              toolName: "web_search",
              input: { query: "Winston Churchill quotes" },
              "tanstack:interruptBinding": {
                v: 1,
                kind: "tool-approval",
                interruptId: "approval_tool-A",
                interruptedRunId: runId,
                generation: 0,
                toolName: "web_search",
                toolCallId: "tool-A",
                originalArgs: { query: "Winston Churchill quotes" },
                inputSchemaHash: "server-owned",
                approvalSchemaHash: PAYLOADLESS_APPROVAL.approvalSchemaHash,
                responseSchemaHash: PAYLOADLESS_APPROVAL.responseSchemaHash,
              },
            },
          },
        ],
      },
    },
  ];

  for (const { code, reported } of [
    { code: "provider_unavailable", reported: false },
    { code: "local_runner_needs_login", reported: false },
    { code: ACTION_ADMISSION_CODES.concurrencyBusy, reported: false },
    { code: "unknown", reported: true },
    { code: undefined, reported: true },
  ]) {
    test(`reports a run error with code ${String(code)} only when the server left it unclassified`, async () => {
      const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
        () => undefined,
      );
      globalThis.fetch = createFetchMock(async (_input, init) =>
        createSseResponse([
          {
            type: "RUN_STARTED",
            threadId,
            runId: parseChatRequestRunId(init),
          },
          {
            type: "RUN_ERROR",
            message: code ?? "AI stream error",
            ...(code === undefined ? {} : { code }),
          },
        ]),
      );
      const runtime = acquireChatRuntime({
        activeOrganizationId,
        context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
        data: buildThreadData(),
        key: {
          scope: "global",
          threadId: toChatThreadId(`thread-run-${code ?? "none"}`),
        },
        queryClient: new QueryClient(),
      });

      await sendThreadChatMessage(
        runtime,
        createOutgoingMessage("22222222-2222-4222-8222-2222222222d1"),
      );

      expect(runtime.getSnapshot().status).toBe("error");
      const reports = capture.mock.calls.filter(
        ([, options]) =>
          options.fingerprintKey === "acquireChatRuntime:failure",
      );
      expect(reports).toHaveLength(reported ? 1 : 0);
    });
  }

  test("shows a rejected native approval continuation as the thread error", async () => {
    const requests: unknown[] = [];
    globalThis.fetch = createFetchMock(async (_input, init) => {
      requests.push(parseJsonRequestBody(init));
      if (requests.length === 1) {
        return createSseResponse(
          createApprovalSseChunks(parseChatRequestRunId(init)),
        );
      }
      return Response.json(
        {
          code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
          message: "Chat continuation does not match its awaited interaction",
        },
        { status: 400 },
      );
    });
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: buildThreadData(),
      key: threadRef,
      queryClient: new QueryClient(),
    });
    const started = (
      await runtime.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222c4"),
      )
    ).unwrap();
    await started.stream;
    expect(runtime.getSnapshot().messages.at(-1)?.parts).toContainEqual(
      expect.objectContaining({
        type: "tool-call",
        state: "approval-requested",
      }),
    );
    await runtime.resolveToolApproval({
      approved: true,
      id: "approval_tool-A",
    });
    expect(requests).toHaveLength(2);
    expect(requests.at(1)).toMatchObject({
      parentRunId: chatRequestRunId(requests.at(0)),
      resume: [
        {
          interruptId: "approval_tool-A",
          payload: { approved: true },
          status: "resolved",
        },
      ],
      threadId,
    });
    expect(chatRefusal(runtime.getSnapshot().error)).toMatchObject({
      status: 400,
      code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
    });
    expect(runtime.getSnapshot().isLoading).toBe(false);
  });

  test("keeps a classified run error of an approval continuation out of error tracking", async () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    let requests = 0;
    globalThis.fetch = createFetchMock(async (_input, init) => {
      requests += 1;
      return createSseResponse(
        requests === 1
          ? createApprovalSseChunks(parseChatRequestRunId(init))
          : [
              {
                type: "RUN_STARTED",
                threadId,
                runId: parseChatRequestRunId(init),
              },
              {
                type: "RUN_ERROR",
                code: "provider_unavailable",
                message: "provider_unavailable",
              },
            ],
      );
    });
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: buildThreadData(),
      key: threadRef,
      queryClient: new QueryClient(),
    });
    const started = (
      await runtime.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222d2"),
      )
    ).unwrap();
    await started.stream;

    await Result.tryPromise(async () => {
      await runtime.resolveToolApproval({
        approved: true,
        id: "approval_tool-A",
      });
    });

    expect(requests).toBe(2);
    expect(runtime.getSnapshot().error).toMatchObject({
      code: "provider_unavailable",
    });
    expect(
      capture.mock.calls.filter(
        ([, options]) =>
          options.fingerprintKey === "acquireChatRuntime:failure",
      ),
    ).toEqual([]);
  });

  test("reattaches to the same runtime when the freshness signal is unchanged", () => {
    const queryClient = new QueryClient();
    const data = buildThreadData();

    const first = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data,
      key: threadRef,
      queryClient,
    });
    const second = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: buildThreadData(),
      key: threadRef,
      queryClient,
    });

    expect(second).toBe(first);
  });

  test("rebuilds an idle runtime from the current caller's live getters when newer data arrives", async () => {
    const queryClient = new QueryClient();
    const requests: unknown[] = [];
    globalThis.fetch = createFetchMock(async (_input, init) => {
      requests.push(parseJsonRequestBody(init));
      return createSseResponse(createFinishedSseChunks());
    });

    const first = acquireChatRuntime({
      activeOrganizationId,
      context: {
        ...CLOUD_CHAT_SURFACE,
        allowMissingThread: true,
        getSendMode: () => CHAT_SEND_MODE.rawOverride,
      },
      data: buildThreadData(),
      key: threadRef,
      queryClient,
    });

    // A background refetch delivered messages the idle runtime never saw:
    // the acquire must rebuild, seeded from the fresh transcript, wired to
    // THIS caller's getters.
    const rebuilt = acquireChatRuntime({
      activeOrganizationId,
      context: {
        ...CLOUD_CHAT_SURFACE,
        allowMissingThread: true,
        getSendMode: () => CHAT_SEND_MODE.anonymized,
      },
      data: newerThreadData(),
      key: threadRef,
      queryClient,
    });

    expect(rebuilt).not.toBe(first);
    expect(rebuilt.getSnapshot().messages).toMatchObject([
      { id: "message-A", role: "user" },
      { id: assistantMessageId, role: "assistant" },
    ]);

    // The next send resolves its mode through the rebuilt runtime's
    // context. `anonymized` cannot come from the missing-getter fallback
    // (that fallback is `rawOverride`), so this proves the current
    // caller's live getter won.
    await sendThreadChatMessage(
      rebuilt,
      createOutgoingMessage("22222222-2222-4222-8222-2222222222b1"),
    );
    expect(requests.at(0)).toMatchObject({
      forwardedProps: { sendMode: CHAT_SEND_MODE.anonymized },
      threadId,
    });
  });

  test("keeps a mid-stream runtime even when newer data arrives, then rebuilds after the post-turn refetch", async () => {
    const queryClient = new QueryClient();
    let markResponseRequested: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    const responseRequested = new Promise<void>((resolve) => {
      markResponseRequested = resolve;
    });
    let releaseResponse: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    globalThis.fetch = createFetchMock(async () => {
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
        markResponseRequested();
      });
      return createSseResponse(createFinishedSseChunks());
    });

    // Mirrors the /chat route-handoff: the landing page registers the
    // runtime and starts the stream BEFORE navigating.
    const preSendData = buildThreadData();
    const handoff = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: preSendData,
      key: threadRef,
      queryClient,
    });
    const started = (
      await handoff.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222b2"),
      )
    ).unwrap();
    await responseRequested;

    // The destination page acquires while the stream is in flight — even
    // with a diverged freshness signal it must reattach, never rebuild
    // (invariant: an in-flight stream survives navigation).
    const reattached = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: newerThreadData(),
      key: threadRef,
      queryClient,
    });
    expect(reattached).toBe(handoff);

    releaseResponse();
    await started.stream;

    // Between the turn's onFinish (which only invalidates) and its
    // refetch landing, the component re-renders from the runtime's final
    // stream updates while the CACHED data is still pre-send. That
    // acquire must reattach (stale data equals the entry's frozen
    // build-time seed), keeping the finished turn on screen instead of
    // rebuilding a runtime from pre-send messages.
    const beforeRefetch = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: preSendData,
      key: threadRef,
      queryClient,
    });
    expect(beforeRefetch).toBe(handoff);

    // Once the invalidation's refetch lands, the fresh data's signal
    // diverges from the frozen seed and the now-idle runtime is rebuilt
    // from server-authoritative messages with the current caller's
    // getters (this is where a handoff runtime sheds the landing page's
    // getters).
    const afterRefetch = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: newerThreadData(),
      key: threadRef,
      queryClient,
    });
    expect(afterRefetch).not.toBe(handoff);
    // Replacing the runtime is not a turn: the page's count of the turns it
    // started on the thread goes on, so the turn announcer hears no change.
    expect(handoff.getSnapshot().turnsStarted).toBe(1);
    expect(afterRefetch.getSnapshot().turnsStarted).toBe(1);
  });

  test("replaces an errored runtime with a stranded tool part", async () => {
    const queryClient = new QueryClient();
    globalThis.fetch = createFetchMock(async () =>
      createSseResponse([
        { type: "RUN_STARTED", threadId, runId: "run-error" },
        {
          type: "TEXT_MESSAGE_START",
          messageId: assistantMessageId,
          role: "assistant",
        },
        {
          type: "TOOL_CALL_START",
          parentMessageId: assistantMessageId,
          toolCallId: "tool-error",
          toolCallName: "web_search",
          toolName: "web_search",
        },
        {
          type: "RUN_ERROR",
          message: "upstream failure",
        },
      ]),
    );
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: buildThreadData(),
      key: threadRef,
      queryClient,
    });

    const started = (
      await runtime.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222e1"),
      )
    ).unwrap();
    await started.stream;

    expect(runtime.getSnapshot()).toMatchObject({ status: "error" });
    expect(runtime.getSnapshot().messages.at(-1)?.parts.at(0)).toMatchObject({
      state: "awaiting-input",
      type: "tool-call",
    });

    // The server accepted the turn before it failed, so the stored thread
    // holds the message the page sent.
    const reconciled = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: buildThreadData({
        lastActivityAt: "2026-07-08T10:00:00.000Z",
        messages: [
          createMessage("22222222-2222-4222-8222-2222222222e1"),
          {
            id: assistantMessageId,
            role: "assistant",
            parts: [{ type: "text", content: "Ahoj!" }],
          },
        ],
      }),
      key: threadRef,
      queryClient,
    });

    expect(reconciled).not.toBe(runtime);
    expect(reconciled.getSnapshot().messages.at(-1)?.parts).toEqual([
      { type: "text", content: "Ahoj!" },
    ]);
  });

  test("replaces stale local approval state with a resolved authoritative transcript", async () => {
    const queryClient = new QueryClient();
    globalThis.fetch = createFetchMock(async (_input, init) =>
      createSseResponse(createApprovalSseChunks(parseChatRequestRunId(init))),
    );
    const context = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: buildThreadData(),
      key: threadRef,
      queryClient,
    });

    const started = (
      await runtime.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222c1"),
      )
    ).unwrap();
    await started.stream;

    expect(runtime.getSnapshot().messages.at(-1)?.parts.at(0)).toMatchObject({
      name: "web_search",
      state: "approval-requested",
      type: "tool-call",
    });
    const reconciled = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: newerThreadData(),
      key: threadRef,
      queryClient,
    });
    expect(reconciled).not.toBe(runtime);
    expect(reconciled.getSnapshot().messages.at(-1)?.parts).toEqual([
      { type: "text", content: "Ahoj!" },
    ]);
  });

  test("replaces a persisted pending approval when its id and timestamp are unchanged", () => {
    const queryClient = new QueryClient();
    const lastActivityAt = "2026-07-08T10:00:00.000Z";
    const pendingMessages = [
      createMessage(),
      {
        id: assistantMessageId,
        role: "assistant",
        parts: [
          {
            approval: { id: engineApprovalId("tool-A"), needsApproval: true },
            arguments: '{"query":"Winston Churchill quotes"}',
            id: "tool-A",
            input: { query: "Winston Churchill quotes" },
            name: "web_search",
            state: "approval-requested",
            type: "tool-call",
          },
        ],
      },
    ] satisfies PersistedChatMessage[];
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: buildThreadData({
        lastActivityAt,
        messages: pendingMessages,
        threadRevision: "revision-before-resolution",
      }),
      key: threadRef,
      queryClient,
    });

    const reconciled = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data: buildThreadData({
        lastActivityAt,
        threadRevision: "revision-after-resolution",
        messages: [
          createMessage(),
          {
            id: assistantMessageId,
            role: "assistant",
            parts: [{ type: "text", content: "Resolved elsewhere" }],
          },
        ],
      }),
      key: threadRef,
      queryClient,
    });

    expect(reconciled).not.toBe(runtime);
    expect(reconciled.getSnapshot().messages.at(-1)?.parts).toEqual([
      { type: "text", content: "Resolved elsewhere" },
    ]);
  });

  test("retains a local pending approval while the query still has its pre-send seed", async () => {
    const queryClient = new QueryClient();
    globalThis.fetch = createFetchMock(async (_input, init) =>
      createSseResponse(createApprovalSseChunks(parseChatRequestRunId(init))),
    );
    const context = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    const preSendData = buildThreadData();
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: preSendData,
      key: threadRef,
      queryClient,
    });

    const started = (
      await runtime.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222c3"),
      )
    ).unwrap();
    await started.stream;

    const reattached = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: preSendData,
      key: threadRef,
      queryClient,
    });

    expect(reattached).toBe(runtime);
    expect(reattached.getSnapshot().messages.at(-1)?.parts.at(0)).toMatchObject(
      {
        state: "approval-requested",
        type: "tool-call",
      },
    );
  });

  test("keeps a runtime awaiting approval present in the authoritative transcript", async () => {
    const queryClient = new QueryClient();
    globalThis.fetch = createFetchMock(async (_input, init) =>
      createSseResponse(createApprovalSseChunks(parseChatRequestRunId(init))),
    );
    const context = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: buildThreadData(),
      key: threadRef,
      queryClient,
    });

    const started = (
      await runtime.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222c2"),
      )
    ).unwrap();
    await started.stream;

    const reattached = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: buildThreadData({
        lastActivityAt: "2026-07-08T10:00:00.000Z",
        messages: runtime.getSnapshot().messages,
      }),
      key: threadRef,
      queryClient,
    });

    expect(reattached).toBe(runtime);
  });

  test("keeps a route handoff's turn streaming while its only view remounts", async () => {
    const queryClient = new QueryClient();
    const responseRequested = Promise.withResolvers<undefined>();
    const releaseResponse = Promise.withResolvers<undefined>();
    globalThis.fetch = createFetchMock(async (_input, init) => {
      responseRequested.resolve(undefined);
      await releaseResponse.promise;
      return createSseResponse(
        createApprovalSseChunks(parseChatRequestRunId(init)),
      );
    });
    const context = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    const preSendData = buildThreadData();
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: preSendData,
      key: threadRef,
      queryClient,
    });
    const started = (
      await runtime.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222c5"),
      )
    ).unwrap();
    await responseRequested.promise;

    // The destination page mounts, unmounts and mounts again (StrictMode,
    // a move between surfaces) while the first turn is still running.
    runtime.subscribe(() => undefined)();
    const unsubscribe = runtime.subscribe(() => undefined);
    try {
      releaseResponse.resolve(undefined);
      await started.stream;

      expect(runtime.getSnapshot().messages.at(-1)?.parts.at(0)).toMatchObject({
        state: "approval-requested",
        type: "tool-call",
      });
      expect(
        acquireChatRuntime({
          activeOrganizationId,
          context,
          data: preSendData,
          key: threadRef,
          queryClient,
        }),
      ).toBe(runtime);
    } finally {
      unsubscribe();
    }
  });

  test("keeps a resolved continuation while acknowledged approval data is stale", async () => {
    const queryClient = new QueryClient();
    let responseIndex = 0;
    globalThis.fetch = createFetchMock(async (_input, init) => {
      const runId = parseChatRequestRunId(init);
      const chunks =
        responseIndex === 0
          ? createApprovalSseChunks(runId)
          : createFinishedSseChunks();
      responseIndex += 1;
      return createSseResponse(chunks);
    });
    const context = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    const runtime = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: buildThreadData(),
      key: threadRef,
      queryClient,
    });

    const started = (
      await runtime.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222c4"),
      )
    ).unwrap();
    await started.stream;

    const persistedPendingData = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:00.000Z",
      messages: runtime.getSnapshot().messages,
      threadRevision: "revision-pending-approval",
    });
    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context,
        data: persistedPendingData,
        key: threadRef,
        queryClient,
      }),
    ).toBe(runtime);

    await runtime.resolveToolApproval({
      approved: true,
      id: "approval_tool-A",
    });

    const afterResolution = acquireChatRuntime({
      activeOrganizationId,
      context,
      data: persistedPendingData,
      key: threadRef,
      queryClient,
    });
    expect(afterResolution).toBe(runtime);
    expect(
      afterResolution
        .getSnapshot()
        .messages.flatMap(({ parts }) => parts)
        .some(
          (part) =>
            part.type === "tool-call" && part.state === "approval-requested",
        ),
    ).toBe(false);
  });

  test("keeps distinct runtimes per context capability set and sweeps them all on query GC", () => {
    const queryClient = new QueryClient();
    const data = buildThreadData();

    // Both contexts map to the SAME pure-data query key: contextKind
    // ignores `getActiveDecision`, so both are "plain". Without the
    // capability fingerprint they would collide in the registry and the
    // decision-carrying surface could inherit a runtime whose sends omit
    // activeDecision.
    const plainOptions = chatThreadOptions({
      activeOrganizationId,
      key: threadRef,
      context: { allowMissingThread: true },
    });
    const decisionContext = {
      ...CLOUD_CHAT_SURFACE,
      allowMissingThread: true,
      getActiveDecision: () => ({ decisionId: "decision-A" }),
    };
    expect(
      chatThreadOptions({
        activeOrganizationId,
        key: threadRef,
        context: decisionContext,
      }).queryKey,
    ).toEqual(plainOptions.queryKey);

    const plainRuntime = acquireChatRuntime({
      activeOrganizationId,
      context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
      data,
      key: threadRef,
      queryClient,
    });
    const decisionRuntime = acquireChatRuntime({
      activeOrganizationId,
      context: decisionContext,
      data,
      key: threadRef,
      queryClient,
    });
    expect(decisionRuntime).not.toBe(plainRuntime);

    // Each capability set reattaches to its own entry.
    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
        data,
        key: threadRef,
        queryClient,
      }),
    ).toBe(plainRuntime);
    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context: decisionContext,
        data,
        key: threadRef,
        queryClient,
      }),
    ).toBe(decisionRuntime);

    // GC of the shared pure-data query sweeps BOTH entries: a fresh
    // acquire on either capability set builds a new runtime.
    queryClient.setQueryData(plainOptions.queryKey, data);
    queryClient.removeQueries({ queryKey: plainOptions.queryKey });
    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context: { ...CLOUD_CHAT_SURFACE, allowMissingThread: true },
        data,
        key: threadRef,
        queryClient,
      }),
    ).not.toBe(plainRuntime);
    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context: decisionContext,
        data,
        key: threadRef,
        queryClient,
      }),
    ).not.toBe(decisionRuntime);
  });

  test("reattaches a busy runtime across capability fingerprints, then rebuilds per fingerprint after the refetch", async () => {
    const queryClient = new QueryClient();
    let markResponseRequested: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    const responseRequested = new Promise<void>((resolve) => {
      markResponseRequested = resolve;
    });
    let releaseResponse: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    globalThis.fetch = createFetchMock(async () => {
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
        markResponseRequested();
      });
      return createSseResponse(createFinishedSseChunks());
    });

    const staleData = buildThreadData();
    const plainContext = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    // Inspector-like context: `getActiveDecision` changes the registry
    // fingerprint but not the query key.
    const decisionContext = {
      ...CLOUD_CHAT_SURFACE,
      allowMissingThread: true,
      getActiveDecision: () => ({ decisionId: "decision-A" }),
    };

    // A stale idle entry already exists under the PLAIN fingerprint (a
    // previous main-page visit), then the inspector surface builds its
    // own runtime and starts a stream.
    const idlePlain = acquireChatRuntime({
      activeOrganizationId,
      context: plainContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    const streaming = acquireChatRuntime({
      activeOrganizationId,
      context: decisionContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    expect(streaming).not.toBe(idlePlain);
    const started = (
      await streaming.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222b3"),
      )
    ).unwrap();
    await responseRequested;

    // "Move to main" mid-stream: the destination page acquires under the
    // plain fingerprint with still-stale data. Busyness must override
    // capability splitting — even though the page has its own idle
    // seed-equal entry, the live stream wins and stays visible.
    const reattached = acquireChatRuntime({
      activeOrganizationId,
      context: plainContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    expect(reattached).toBe(streaming);

    releaseResponse();
    await started.stream;

    // After the turn finished and the invalidation's refetch delivered
    // fresh data, the plain surface rebuilds under its OWN fingerprint
    // with its own getters.
    const rebuiltPlain = acquireChatRuntime({
      activeOrganizationId,
      context: plainContext,
      data: newerThreadData(),
      key: threadRef,
      queryClient,
    });
    expect(rebuiltPlain).not.toBe(streaming);
    expect(rebuiltPlain).not.toBe(idlePlain);

    // No leak: the rebuild explicitly dropped the superseded (idle,
    // diverged-seed) decision-fingerprint entry. Probe with the STALE
    // data — a surviving entry would reattach seed-equal and hand the
    // finished foreign runtime back.
    const decisionAfter = acquireChatRuntime({
      activeOrganizationId,
      context: decisionContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    expect(decisionAfter).not.toBe(streaming);
  });

  test("reattaches a busy runtime across different query keys for the same thread", async () => {
    const queryClient = new QueryClient();
    let markResponseRequested: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    const responseRequested = new Promise<void>((resolve) => {
      markResponseRequested = resolve;
    });
    let releaseResponse: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    globalThis.fetch = createFetchMock(async () => {
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
        markResponseRequested();
      });
      return createSseResponse(createFinishedSseChunks());
    });

    const staleData = buildThreadData();
    const plainContext = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    // `getActiveTemplate` flips contextKind, so this surface's PURE-DATA
    // query key differs from the plain one — the busy reattach must
    // match on thread identity, not on the query key.
    const templateContext = {
      ...CLOUD_CHAT_SURFACE,
      allowMissingThread: true,
      getActiveTemplate: () => ({
        fileName: "template.docx",
        templateId: "template-A",
      }),
    };
    expect(
      chatThreadOptions({
        activeOrganizationId,
        key: threadRef,
        context: templateContext,
      }).queryKey,
    ).not.toEqual(
      chatThreadOptions({
        activeOrganizationId,
        key: threadRef,
        context: plainContext,
      }).queryKey,
    );

    const streaming = acquireChatRuntime({
      activeOrganizationId,
      context: templateContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    const started = (
      await streaming.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222b4"),
      )
    ).unwrap();
    await responseRequested;

    const reattached = acquireChatRuntime({
      activeOrganizationId,
      context: plainContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    expect(reattached).toBe(streaming);

    releaseResponse();
    await started.stream;
  });

  test("aliases a foreign busy reattach so the post-finish stale render keeps the finished turn", async () => {
    const queryClient = new QueryClient();
    let markResponseRequested: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    const responseRequested = new Promise<void>((resolve) => {
      markResponseRequested = resolve;
    });
    let releaseResponse: () => void = () => {
      throw new Error("Chat response was not requested");
    };
    globalThis.fetch = createFetchMock(async () => {
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
        markResponseRequested();
      });
      return createSseResponse(createFinishedSseChunks());
    });

    const staleData = buildThreadData();
    const plainContext = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    const templateContext = {
      ...CLOUD_CHAT_SURFACE,
      allowMissingThread: true,
      getActiveTemplate: () => ({
        fileName: "template.docx",
        templateId: "template-A",
      }),
    };

    // No prior entry under the plain key: the mid-stream acquire hits
    // the cross-key busy scan and records an alias under it.
    const streaming = acquireChatRuntime({
      activeOrganizationId,
      context: templateContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    const started = (
      await streaming.startRouteHandoffMessage(
        createOutgoingMessage("22222222-2222-4222-8222-2222222222b5"),
      )
    ).unwrap();
    await responseRequested;
    const reattached = acquireChatRuntime({
      activeOrganizationId,
      context: plainContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    expect(reattached).toBe(streaming);

    releaseResponse();
    await started.stream;

    // Post-finish, pre-refetch: the plain surface re-renders with STALE
    // cached data. Without the alias this would be a registry miss (the
    // runtime is idle now, so the busy scan finds nothing) and a rebuild
    // from pre-send messages — wiping the finished turn. The alias makes
    // it a seed-equal exact hit instead.
    const afterFinishStale = acquireChatRuntime({
      activeOrganizationId,
      context: plainContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    expect(afterFinishStale).toBe(streaming);

    // Once the refetch lands, the plain surface rebuilds under its own
    // fingerprint from fresh messages...
    const rebuiltPlain = acquireChatRuntime({
      activeOrganizationId,
      context: plainContext,
      data: newerThreadData(),
      key: threadRef,
      queryClient,
    });
    expect(rebuiltPlain).not.toBe(streaming);
    // ...replacing the alias (a fresh seed-equal acquire reattaches to
    // the rebuilt runtime, not the finished foreign one)...
    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context: plainContext,
        data: newerThreadData(),
        key: threadRef,
        queryClient,
      }),
    ).toBe(rebuiltPlain);
    // ...and dropping the superseded SOURCE entry: probing the skill
    // context with the stale data must build fresh, not resurrect the
    // finished runtime.
    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context: templateContext,
        data: staleData,
        key: threadRef,
        queryClient,
      }),
    ).not.toBe(streaming);
  });

  test("GC sweep removes only the entries of the removed query key", () => {
    const queryClient = new QueryClient();
    const staleData = buildThreadData();
    const plainContext = { ...CLOUD_CHAT_SURFACE, allowMissingThread: true };
    const templateContext = {
      ...CLOUD_CHAT_SURFACE,
      allowMissingThread: true,
      getActiveTemplate: () => ({
        fileName: "template.docx",
        templateId: "template-A",
      }),
    };
    const plainOptions = chatThreadOptions({
      activeOrganizationId,
      key: threadRef,
      context: plainContext,
    });

    const plainRuntime = acquireChatRuntime({
      activeOrganizationId,
      context: plainContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });
    const skillRuntime = acquireChatRuntime({
      activeOrganizationId,
      context: templateContext,
      data: staleData,
      key: threadRef,
      queryClient,
    });

    // Remove only the PLAIN query: its entry is swept, but the sibling
    // query key's entry for the same thread must survive (the sweep is
    // query-key-scoped; only the busy scan and the rebuild cleanup work
    // on thread identity).
    queryClient.setQueryData(plainOptions.queryKey, staleData);
    queryClient.removeQueries({ queryKey: plainOptions.queryKey });

    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context: plainContext,
        data: staleData,
        key: threadRef,
        queryClient,
      }),
    ).not.toBe(plainRuntime);
    expect(
      acquireChatRuntime({
        activeOrganizationId,
        context: templateContext,
        data: staleData,
        key: threadRef,
        queryClient,
      }),
    ).toBe(skillRuntime);
  });
});

describe("file thread binding", () => {
  const ON_COMPUTER = {
    kind: "local",
    harness: "codex",
    model: "gpt-5-codex",
    approvals: "ask",
    reasoningEffort: null,
  } as const satisfies ChatRunTarget;
  const previousFetch = globalThis.fetch;
  const fileKey = {
    entityId: "entity-1",
    fieldId: "field-1",
    userId: "user-1",
    workspaceId: "workspace-1",
  };
  const fileThreadResponse = (threadId: string | null) => ({
    threadId,
    activeTurnId: null,
    attachedFiles: [],
    messages: [],
    olderCursor: null,
    contextMatterIds: [],
    lastActivityAt: null,
    usedAnonymization: false,
    webSearchAvailable: false,
    webSearchEnabled: false,
    model: null,
    reasoningEffort: null,
    // Only a chat the server stores has a place of its own.
    runTarget: threadId === null ? CHAT_CLOUD_RUN_TARGET : ON_COMPUTER,
    runTargetSource: threadId === null ? "available" : "chat",
    context: null,
  });
  const serve = (threadId: string | null, requested: string[]): typeof fetch =>
    Object.assign(
      async (...[input]: Parameters<typeof fetch>) => {
        const url = input instanceof Request ? input.url : input.toString();
        requested.push(new URL(url).pathname);
        return url.includes("/tool-grants")
          ? Response.json({ grants: [] })
          : Response.json(fileThreadResponse(threadId));
      },
      { preconnect: previousFetch.preconnect },
    );

  afterEach(() => {
    globalThis.fetch = previousFetch;
  });

  test("a file without a thread reads no tool grants", async () => {
    const requested: string[] = [];
    globalThis.fetch = serve(null, requested);
    const client = new QueryClient();

    const binding = await client.query(
      fileChatThreadOptions({
        activeOrganizationId: "org-1",
        key: fileKey,
        hasDocxEditSurface: false,
      }),
    );

    expect(binding.threadExists).toBeFalse();
    expect(requested.some((path) => path.includes("/tool-grants"))).toBeFalse();
    expect(
      client.getQueryData(
        chatToolGrantsOptions({
          activeOrganizationId: "org-1",
          threadId: binding.threadId,
          userId: fileKey.userId,
        }).queryKey,
      ),
    ).toEqual({ grants: [] });
  });

  test("a chat not yet begun stays with its document over a new version", async () => {
    const stored = "018f0000-0000-7000-8000-0000000000f2";
    const columnOf: Record<string, string> = {
      "field-1": "contract",
      "field-2": "contract",
      "field-annex": "annex",
    };
    globalThis.fetch = Object.assign(
      async (...[input]: Parameters<typeof fetch>) => {
        const url = new URL(
          input instanceof Request ? input.url : input.toString(),
        );
        // A lookup names its file in the address, a first message in its body.
        const shown = url.searchParams.get("fieldId");
        return Response.json(
          shown === null
            ? fileThreadResponse(stored)
            : {
                ...fileThreadResponse(null),
                filePropertyId: columnOf[shown],
              },
        );
      },
      { preconnect: previousFetch.preconnect },
    );
    const client = new QueryClient();
    const optionsOf = (key: typeof fileKey, activeOrganizationId = "org-1") =>
      fileChatThreadOptions({
        activeOrganizationId,
        key,
        hasDocxEditSurface: true,
      });

    const { threadId } = await client.query(optionsOf(fileKey));
    expect(
      await client.query(optionsOf({ ...fileKey, fieldId: "field-2" })),
    ).toMatchObject({ threadExists: false, threadId });

    // The same page may have held each of these: none takes over the text.
    const others = [
      optionsOf({ ...fileKey, fieldId: "field-annex" }),
      optionsOf({ ...fileKey, entityId: "entity-2" }),
      optionsOf({ ...fileKey, workspaceId: "workspace-2" }),
      optionsOf({ ...fileKey, userId: "user-2" }),
      optionsOf(fileKey, "org-2"),
    ];
    const chatsOfOthers: string[] = [];
    for (const other of others) {
      chatsOfOthers.push((await client.query(other)).threadId);
    }
    expect(new Set([threadId, ...chatsOfOthers]).size).toBe(others.length + 1);

    // The first message on the new version begins the chat of both.
    await materializeFileChatThread({
      activeOrganizationId: "org-1",
      client,
      draftThreadId: threadId,
      hasDocxEditSurface: true,
      key: { ...fileKey, fieldId: "field-2" },
    });
    for (const fieldId of ["field-1", "field-2"]) {
      expect(
        client.getQueryData(optionsOf({ ...fileKey, fieldId }).queryKey),
      ).toMatchObject({ threadExists: true, threadId: stored });
    }
    expect(
      others.map(({ queryKey }) => client.getQueryData(queryKey)),
    ).toMatchObject(
      chatsOfOthers.map((other) => ({ threadExists: false, threadId: other })),
    );
  });

  test("a file with a thread starts its tool grants read with the binding", async () => {
    const requested: string[] = [];
    globalThis.fetch = serve("018f0000-0000-7000-8000-0000000000f1", requested);
    const client = new QueryClient();

    const binding = await client.query(
      fileChatThreadOptions({
        activeOrganizationId: "org-1",
        key: fileKey,
        hasDocxEditSurface: false,
      }),
    );
    const grantsKey = chatToolGrantsOptions({
      activeOrganizationId: "org-1",
      threadId: binding.threadId,
      userId: fileKey.userId,
    }).queryKey;

    // The binding itself started the grants read; nothing mounted yet.
    expect(client.getQueryState(grantsKey)).toBeDefined();
    await flushMicrotasks();
    expect(requested.some((path) => path.includes("/tool-grants"))).toBeTrue();
  });

  const openFile = async (client: QueryClient, hasDocxEditSurface: boolean) => {
    const options = fileChatThreadOptions({
      activeOrganizationId: "org-1",
      key: fileKey,
      hasDocxEditSurface,
    });
    const { threadId } = await client.query({ ...options, staleTime: 0 });
    return chatThreadOptions({
      activeOrganizationId: "org-1",
      context: hasDocxEditSurface
        ? {
            allowMissingThread: true,
            getDocxSuggestionSurface: () => "file-overlay",
          }
        : { allowMissingThread: true, getActiveFile: () => undefined },
      key: { scope: "workspace", threadId, workspaceId: fileKey.workspaceId },
    }).queryKey;
  };

  test("a file's chat opened again names the computer it runs on", async () => {
    globalThis.fetch = serve("018f0000-0000-7000-8000-0000000000f1", []);
    for (const hasDocxEditSurface of [true, false]) {
      const client = new QueryClient();
      const queryKey = await openFile(client, hasDocxEditSurface);
      expect(client.getQueryData(queryKey)).toMatchObject({
        runTarget: ON_COMPUTER,
        runTargetSource: "chat",
      });
    }
  });

  /** What happened to the chat's entry while the lookup was on its way. */
  const newerChoices = [
    { name: "read since", readAgain: true },
    { name: "stored just now, its own read due", readAgain: false },
  ];
  for (const { name, readAgain } of newerChoices) {
    test(`a slow lookup of the file leaves a newer choice of its chat: ${name}`, async () => {
      globalThis.fetch = serve("018f0000-0000-7000-8000-0000000000f1", []);
      const client = new QueryClient();
      const queryKey = await openFile(client, true);
      const release = Promise.withResolvers<undefined>();
      const answer = globalThis.fetch;
      const asked = Promise.withResolvers<undefined>();
      globalThis.fetch = Object.assign(
        async (...args: Parameters<typeof fetch>) => {
          asked.resolve(undefined);
          await release.promise;
          return await answer(...args);
        },
        { preconnect: previousFetch.preconnect },
      );
      const lookup = openFile(client, true);
      await asked.promise;
      client.setQueryData(
        queryKey,
        (read) =>
          read && {
            ...read,
            runTarget: CHAT_CLOUD_RUN_TARGET,
            readAt: readAgain ? nextChatThreadTick() : read.readAt,
          },
      );
      if (!readAgain) {
        await client.invalidateQueries({ queryKey, refetchType: "none" });
      }
      release.resolve(undefined);
      await lookup;
      expect(client.getQueryData(queryKey)).toMatchObject({
        runTarget: CHAT_CLOUD_RUN_TARGET,
        runTargetSource: "chat",
      });
    });
  }

  test("a computer picked before the first send outlives another lookup of the file", async () => {
    globalThis.fetch = serve(null, []);
    const client = new QueryClient();
    const queryKey = await openFile(client, true);
    expect(client.getQueryData(queryKey)).toMatchObject({
      runTarget: CHAT_CLOUD_RUN_TARGET,
      runTargetSource: "available",
    });
    client.setQueryData(
      queryKey,
      (read) =>
        read && {
          ...read,
          runTarget: ON_COMPUTER,
          runTargetSource: CHAT_RUN_TARGET_SOURCE.chat,
        },
    );
    expect(await openFile(client, true)).toEqual(queryKey);
    expect(client.getQueryData(queryKey)).toMatchObject({
      runTarget: ON_COMPUTER,
      runTargetSource: "chat",
    });
  });
});
