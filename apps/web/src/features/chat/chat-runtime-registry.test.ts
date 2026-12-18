import { normalizeApprovalSchema } from "@tanstack/ai/client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type * as v from "valibot";

import {
  CHAT_EDIT_APPLY_MODE,
  DOCX_EDIT_REPRESENTATION,
} from "@stll/api-contract";
import { ASK_USER_TOOL_NAME } from "@stll/api-contract/chat";
import { CONNECT_CONNECTOR_TOOL_NAME } from "@stll/api-contract/chat-connector";
import { DOCX_SUGGESTION_SURFACE } from "@stll/api-contract/chat-docx-suggestions";
import { CHAT_LOCAL_RUN_QUESTION_TOOL } from "@stll/api-contract/chat-local-run-question";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatLocalRunTarget,
} from "@stll/api-contract/chat-run-target";
import { REQUEST_SECRET_TOOL_NAME } from "@stll/api-contract/chat-secret";
import type { UserInputChatToolName } from "@stll/api-contract/chat-tool-activity";
import type { chatResumeSnapshotSchema } from "@stll/chat/resume-contract";

import { openMemberWaitKeys } from "@/components/chat/chat-ui-tools";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import type { ChatThreadOptionsContext } from "@/features/chat/chat-query-contract";
import {
  createChatRuntime,
  queuedChatSendOf,
} from "@/features/chat/chat-runtime";
import {
  __resetChatRequestStateForTests,
  acquireChatRuntime,
  currentChatRuntime,
  showLocalChatMessages,
  showOlderChatMessages,
  showReadChatMessages,
  showSavedChatMessages,
} from "@/features/chat/chat-runtime-registry";
import { nextChatThreadTick } from "@/features/chat/queries";
import type { ChatThreadFetched } from "@/features/chat/queries";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

/** The payloadless approval the API describes each approval its tools ask
 *  for with, which the page binds as a server tool approval. */
const PAYLOADLESS_APPROVAL = normalizeApprovalSchema(undefined);

const previousFetch = globalThis.fetch;
beforeEach(() => {
  __resetChatRequestStateForTests();
});
afterEach(() => {
  globalThis.fetch = previousFetch;
});

const threadId = toChatThreadId("thread-member-wait");
const threadRef = { scope: "global", threadId } as const;
const activeOrganizationId = "org_test";
const context = { allowMissingThread: true };
const assistantMessageId = "11111111-1111-4111-8111-111111111111";
const TOOL_CALL_ID = "tool-wait";
const RUN_ID = "run-wait";

const buildThreadData = (
  overrides: Partial<ChatThreadFetched> = {},
): ChatThreadFetched => ({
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
  access: { type: "owner" as const, sharing: "private" as const },
  authorship: { type: "private" as const },
  threadExists: true,
  usedAnonymization: false,
  webSearchAvailable: false,
  webSearchEnabled: false,
  context: null,
  model: null,
  reasoningEffort: null,
  ...overrides,
});

/** A pending interrupt, as a stored turn's resume snapshot holds it. */
type Interrupt = NonNullable<
  v.InferOutput<typeof chatResumeSnapshotSchema>["pendingInterrupts"]
>[number];

/** The interrupt a browser-answered tool's call pauses its turn with. */
const clientToolInterrupt = (toolName: string): Interrupt => ({
  id: `client_tool_${TOOL_CALL_ID}`,
  reason: "tanstack:client_tool_execution",
  message: `Client tool ${toolName} is ready to run`,
  toolCallId: TOOL_CALL_ID,
  responseSchema: {},
  metadata: {
    kind: "client_tool",
    toolName,
    input: {},
    "tanstack:interruptBinding": {
      v: 1,
      kind: "client-tool-execution",
      interruptId: `client_tool_${TOOL_CALL_ID}`,
      interruptedRunId: RUN_ID,
      generation: 0,
      toolName,
      toolCallId: TOOL_CALL_ID,
      outputSchemaHash: "server-owned",
      responseSchemaHash: "server-owned",
    },
  },
});

/** The interrupt a tool that needs the member's approval pauses with. */
const approvalInterrupt = (toolName: string): Interrupt => ({
  id: `approval_${TOOL_CALL_ID}`,
  reason: "tool_call",
  toolCallId: TOOL_CALL_ID,
  metadata: {
    kind: "approval",
    toolName,
    input: {},
    "tanstack:interruptBinding": {
      v: 1,
      kind: "tool-approval",
      interruptId: `approval_${TOOL_CALL_ID}`,
      interruptedRunId: RUN_ID,
      generation: 0,
      toolName,
      toolCallId: TOOL_CALL_ID,
      originalArgs: {},
      inputSchemaHash: "server-owned",
      approvalSchemaHash: PAYLOADLESS_APPROVAL.approvalSchemaHash,
      responseSchemaHash: PAYLOADLESS_APPROVAL.responseSchemaHash,
    },
  },
});

const LOCAL_RUN_REQUEST_ID = "00000000-0000-7000-8000-0000000000a1";

/**
 * The question a run on the member's computer asks beside its turn: a
 * request the stream restates on the answer's metadata, never an interrupt.
 */
const localRunQuestionRequest = (): ChatLocalRunRequest => ({
  requestId: LOCAL_RUN_REQUEST_ID,
  toolCallId: TOOL_CALL_ID,
  status: "pending",
  ask: {
    kind: "question",
    questions: [
      {
        id: "law",
        header: "Governing law",
        prompt: "Which law governs the lease?",
        options: [
          { label: "Czech", description: "" },
          { label: "Slovak", description: "" },
        ],
        allowsFreeText: false,
        multiSelect: false,
        secret: false,
      },
    ],
  },
});

/**
 * What the turn waits on: a cloud turn's interrupt, which its stored answer
 * keeps in its resume snapshot, or a local run's request, which its answer's
 * metadata keeps, live and stored alike.
 */
type MemberWait = {
  toolName: string;
  wait:
    | { type: "interrupt"; interrupt: Interrupt }
    | { type: "local-run-request"; request: ChatLocalRunRequest };
};

const interruptWait = (toolName: string, interrupt: Interrupt): MemberWait => ({
  toolName,
  wait: { type: "interrupt", interrupt },
});

/**
 * A turn paused on each tool whose call waits on the member. Total over the
 * user-input tools, so a new one is kept across a thread read or fails here.
 */
const USER_INPUT_WAITS = {
  [ASK_USER_TOOL_NAME]: interruptWait(
    ASK_USER_TOOL_NAME,
    clientToolInterrupt(ASK_USER_TOOL_NAME),
  ),
  [REQUEST_SECRET_TOOL_NAME]: interruptWait(
    REQUEST_SECRET_TOOL_NAME,
    clientToolInterrupt(REQUEST_SECRET_TOOL_NAME),
  ),
  [CONNECT_CONNECTOR_TOOL_NAME]: interruptWait(
    CONNECT_CONNECTOR_TOOL_NAME,
    clientToolInterrupt(CONNECT_CONNECTOR_TOOL_NAME),
  ),
  [CHAT_LOCAL_RUN_QUESTION_TOOL]: {
    toolName: CHAT_LOCAL_RUN_QUESTION_TOOL,
    wait: { type: "local-run-request", request: localRunQuestionRequest() },
  },
} as const satisfies Record<UserInputChatToolName, MemberWait>;

const MEMBER_WAITS: (MemberWait & { kind: string })[] = [
  {
    kind: "an approval",
    ...interruptWait("web_search", approvalInterrupt("web_search")),
  },
  ...Object.values(USER_INPUT_WAITS).map((wait) => ({
    kind: `a ${wait.toolName} card`,
    ...wait,
  })),
];

/** How the run's stream ends: a cloud turn paused on its interrupt; a local
 *  run's request restated on the answer's metadata, still open. */
const pauseEvents = (wait: MemberWait["wait"]) =>
  wait.type === "interrupt"
    ? [
        {
          type: "RUN_FINISHED",
          threadId,
          runId: RUN_ID,
          finishReason: "tool_calls",
          outcome: { type: "interrupt", interrupts: [wait.interrupt] },
        },
      ]
    : [
        {
          type: "TEXT_MESSAGE_START",
          messageId: assistantMessageId,
          role: "assistant",
          metadata: { [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [wait.request] },
        },
        {
          type: "RUN_FINISHED",
          threadId,
          runId: RUN_ID,
          finishReason: "tool_calls",
        },
      ];

/** A run that calls the tool and waits on the member. */
const pausedRun = ({ toolName, wait }: MemberWait) => [
  { type: "RUN_STARTED", threadId, runId: RUN_ID },
  {
    type: "TEXT_MESSAGE_START",
    messageId: assistantMessageId,
    role: "assistant",
  },
  {
    type: "TOOL_CALL_START",
    parentMessageId: assistantMessageId,
    toolCallId: TOOL_CALL_ID,
    toolCallName: toolName,
    toolName,
  },
  { type: "TOOL_CALL_ARGS", delta: "{}", toolCallId: TOOL_CALL_ID },
  {
    type: "TOOL_CALL_END",
    input: {},
    toolCallId: TOOL_CALL_ID,
    toolCallName: toolName,
    toolName,
  },
  ...pauseEvents(wait),
];

/** The paused turn's messages as the server stores them: a cloud turn's
 *  pending interrupts in the answer's resume snapshot, a local run's request
 *  on the answer's metadata as the stream restated it. */
const storedPausedMessages = (
  messages: readonly PersistedChatMessage[],
  { wait }: MemberWait,
): PersistedChatMessage[] =>
  messages.map((message, index) =>
    index === messages.length - 1
      ? {
          ...message,
          metadata: {
            ...message.metadata,
            ...(wait.type === "interrupt"
              ? {
                  resumeSnapshot: {
                    resumeState: { threadId, runId: RUN_ID },
                    pendingInterrupts: [wait.interrupt],
                  },
                }
              : { [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [wait.request] }),
          },
        }
      : message,
  );

/** A page whose turn paused on `wait`, and the requests it has made. */
const pauseOn = async (wait: MemberWait) => {
  const requests: string[] = [];
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      requests.push(input instanceof Request ? input.url : input.toString());
      return new Response(stream.readable, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
    { preconnect: previousFetch.preconnect },
  );
  const queryClient = new QueryClient();
  const runtime = acquireChatRuntime({
    activeOrganizationId,
    context,
    data: buildThreadData(),
    key: threadRef,
    queryClient,
  });
  const previousReadAt = nextChatThreadTick();
  const started = (
    await runtime.startRouteHandoffMessage({
      content: "Draft the lease",
      id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d1"),
    })
  ).unwrap();
  const writer = stream.writable.getWriter();
  const events = pausedRun(wait).map(
    (chunk) => `data: ${JSON.stringify(chunk)}\n\n`,
  );
  const encoder = new TextEncoder();
  await writer.write(encoder.encode(events.slice(0, 1).join("")));
  const streamingReadAt = nextChatThreadTick();
  await writer.write(encoder.encode(events.slice(1).join("")));
  await writer.close();
  await started.stream;
  const { localRunQuestion, messages } = runtime.getSnapshot();
  // The fixture reaches the boundary: the turn is over and waits on the
  // member, so only the wait can keep the runtime.
  expect(runtime.getSnapshot()).toMatchObject({
    isLoading: false,
    status: "ready",
  });
  expect(openMemberWaitKeys({ localRunQuestion, messages })).not.toEqual([]);
  const acquire = (data: ChatThreadFetched) =>
    acquireChatRuntime({
      activeOrganizationId,
      context,
      data,
      key: threadRef,
      queryClient,
    });
  return { acquire, previousReadAt, streamingReadAt, requests, runtime };
};

describe("the runtime a surface shows now", () => {
  // A second surface on the same thread, with a context of its own.
  const otherSurface = {
    allowMissingThread: true,
    getContextMatterIds: () => [],
  };
  const acquireFor = (
    queryClient: QueryClient,
    data: ChatThreadFetched,
    surface: ChatThreadOptionsContext = context,
  ) =>
    acquireChatRuntime({
      activeOrganizationId,
      context: surface,
      data,
      key: threadRef,
      queryClient,
    });

  test("the next DOCX request reads the replacement field and its mounted editor before the thread refetches", () => {
    const queryClient = new QueryClient();
    const data = buildThreadData();
    const file = {
      entityId: toSafeId<"entity">("11111111-1111-4111-8111-111111111111"),
      fileName: "Agreement.docx",
      supportsDocxEdits: true,
    };
    const previous = {
      ...file,
      fileFieldId: toSafeId<"field">("11111111-1111-4111-8111-111111111112"),
    };
    const current = {
      ...file,
      fileFieldId: toSafeId<"field">("11111111-1111-4111-8111-111111111113"),
      docxEditSnapshot: {
        blocks: [
          { id: "FA12BE34", kind: "paragraph" as const, text: "Revised terms" },
        ],
        canApplyEdits: true,
      },
    };
    const overlay = {
      ...context,
      getDocxSuggestionSurface: () => DOCX_SUGGESTION_SURFACE.fileOverlay,
    };
    // The old editor ref clears on unmount. Its file still owns the same
    // thread as the new editor while the previous turn's refetch is pending.
    const original = acquireFor(queryClient, data, {
      ...overlay,
      getActiveFile: () => previous,
      getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.auto,
      getDocxEditRepresentation: () => DOCX_EDIT_REPRESENTATION.direct,
    });
    const reattached = acquireFor(queryClient, data, {
      ...overlay,
      getActiveFile: () => current,
      getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.manual,
      getDocxEditRepresentation: () => undefined,
    });
    expect(reattached).toBe(original);
    const next = queuedChatSendOf(reattached, {
      content: "Update the revised terms.",
      id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d5"),
    });
    expect(next.activeFile).toEqual(current);
    expect(next.editApplyMode).toBe(CHAT_EDIT_APPLY_MODE.manual);
    expect(next.docxEditRepresentation).toBeUndefined();
    queryClient.clear();
  });

  const localTarget = {
    kind: "local",
    harness: "codex",
    model: "gpt-6.3-astra",
    approvals: "ask",
    reasoningEffort: null,
  } as const satisfies ChatLocalRunTarget;
  const cloudComposer = {
    ...context,
    getRunTarget: () => CHAT_CLOUD_RUN_TARGET,
  };
  const localComposer = { ...context, getRunTarget: () => localTarget };

  test.each([
    ["cloud to local", cloudComposer, localComposer],
    ["implicit to local", context, localComposer],
    ["local to implicit", localComposer, context],
  ] as const)(
    "a reused runtime follows the submitting composer after moving from %s",
    async (_name, from, to) => {
      const queryClient = new QueryClient();
      const data = buildThreadData();
      const entered = Promise.withResolvers<undefined>();
      const firstResponse = Promise.withResolvers<Response>();
      const posted: unknown[] = [];
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          if (request.method === "POST") {
            posted.push(await request.json());
            if (posted.length === 1) {
              entered.resolve(undefined);
              return await firstResponse.promise;
            }
          }
          return Response.json(
            { message: "Turn stopped at the test boundary" },
            { status: 400 },
          );
        },
        { preconnect: previousFetch.preconnect },
      );
      const original = acquireFor(queryClient, data, from);
      const first = (
        await original.startRouteHandoffMessage({
          content: "Summarize the facts.",
          id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d2"),
        })
      ).unwrap();
      await entered.promise;
      try {
        const busy = acquireFor(queryClient, data, to);
        expect(busy).toBe(original);
        if ("getRunTarget" in to) {
          const target = to.getRunTarget();
          expect(
            queuedChatSendOf(
              busy,
              {
                content: "When this turn ends, explain the operative part.",
                id: toSafeId<"chatMessage">(
                  "22222222-2222-4222-8222-2222222222d4",
                ),
              },
              { body: { runTarget: target } },
            ),
          ).toMatchObject({ runTarget: target });
        }
      } finally {
        const events = [
          { type: "RUN_STARTED", threadId, runId: RUN_ID },
          {
            type: "RUN_FINISHED",
            threadId,
            runId: RUN_ID,
            finishReason: "stop",
          },
        ];
        firstResponse.resolve(
          new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(""),
            {
              headers: { "Content-Type": "text/event-stream" },
            },
          ),
        );
      }
      await first.stream;
      const reattached = acquireFor(queryClient, data, to);
      expect(reattached).toBe(original);
      const second = (
        await reattached.startRouteHandoffMessage({
          content: "Explain the operative part.",
          id: toSafeId<"chatMessage">("22222222-2222-4222-8222-2222222222d3"),
        })
      ).unwrap();
      await second.stream;
      expect(posted).toHaveLength(2);
      for (const [body, surface] of [
        [posted.at(0), from],
        [posted.at(1), to],
      ] as const) {
        if ("getRunTarget" in surface) {
          expect(body).toMatchObject({
            forwardedProps: { runTarget: surface.getRunTarget() },
          });
        } else {
          expect(body).not.toHaveProperty("forwardedProps.runTarget");
        }
      }
      queryClient.clear();
    },
  );

  test("is the runtime a newer thread read rebuilt it into, on its surface only", () => {
    const queryClient = new QueryClient();
    const shown = acquireFor(queryClient, buildThreadData());
    const other = acquireFor(queryClient, buildThreadData(), otherSurface);
    expect(other).not.toBe(shown);
    expect(currentChatRuntime(shown)).toBe(shown);

    const refreshed = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      threadRevision: "revision-refreshed",
    });
    const rebuilt = acquireFor(queryClient, refreshed);
    expect(rebuilt).not.toBe(shown);
    expect(currentChatRuntime(shown)).toBe(rebuilt);
    expect(currentChatRuntime(rebuilt)).toBe(rebuilt);
    // The other surface's runtime went with the stale read, and nothing
    // stands for it until that surface reads the thread again.
    expect(currentChatRuntime(other)).toBe(other);
    const otherRebuilt = acquireFor(queryClient, refreshed, otherSurface);
    expect(currentChatRuntime(other)).toBe(otherRebuilt);
    expect(currentChatRuntime(shown)).toBe(rebuilt);

    const again = acquireFor(
      queryClient,
      buildThreadData({
        lastActivityAt: "2026-07-08T10:00:09.000Z",
        threadRevision: "revision-again",
      }),
    );
    expect(currentChatRuntime(shown)).toBe(again);
    expect(currentChatRuntime(rebuilt)).toBe(again);
  });

  test("keeps a stored write it shows over a thread read that set out before it", () => {
    const queryClient = new QueryClient();
    const shown = acquireFor(queryClient, buildThreadData());
    // A read sets out, then the page shows a write the server stored.
    const older = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      threadRevision: "revision-before-save",
    });
    const saved = [
      {
        id: assistantMessageId,
        role: "assistant" as const,
        parts: [{ type: "text" as const, content: "Saved to the matter." }],
      },
    ];
    showSavedChatMessages(shown, saved);

    // The older read lands on every render without rebuilding the runtime.
    expect(acquireFor(queryClient, older)).toBe(shown);
    expect(acquireFor(queryClient, older)).toBe(shown);
    expect(currentChatRuntime(shown)).toBe(shown);
    expect<PersistedChatMessage[]>(shown.getSnapshot().messages).toEqual(saved);

    // A read that set out after the write rebuilds it as stored.
    const later = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:06.000Z",
      messages: saved,
      threadRevision: "revision-after-save",
    });
    const rebuilt = acquireFor(queryClient, later);
    expect(rebuilt).not.toBe(shown);
    expect(currentChatRuntime(shown)).toBe(rebuilt);
    expect<PersistedChatMessage[]>(rebuilt.getSnapshot().messages).toEqual(
      saved,
    );
  });

  const editedAnswer = {
    id: assistantMessageId,
    role: "assistant" as const,
    parts: [{ type: "text" as const, content: "Edited answer." }],
  };

  test("keeps an answer read after its edit over a thread read that set out before that read", () => {
    const queryClient = new QueryClient();
    const shown = acquireFor(queryClient, buildThreadData());
    // A thread read sets out, then the answer is read again after its edit.
    const older = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      threadRevision: "revision-before-edit",
    });
    showReadChatMessages(shown, [editedAnswer], nextChatThreadTick());

    expect(acquireFor(queryClient, older)).toBe(shown);
    expect<PersistedChatMessage[]>(shown.getSnapshot().messages).toEqual([
      editedAnswer,
    ]);

    const later = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:06.000Z",
      messages: [editedAnswer],
      threadRevision: "revision-after-edit",
    });
    expect(acquireFor(queryClient, later)).not.toBe(shown);
  });

  test("is rebuilt by a newer thread read after an older page or a local rewind", () => {
    const queryClient = new QueryClient();
    const shown = acquireFor(
      queryClient,
      buildThreadData({ messages: [editedAnswer] }),
    );
    const newer = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:05.000Z",
      messages: [editedAnswer],
      threadRevision: "revision-newer",
    });
    // Neither tells the runtime anything about the thread as stored now.
    showOlderChatMessages(shown, [
      {
        id: "older-question",
        role: "user",
        parts: [{ type: "text", content: "An earlier question" }],
      },
    ]);
    showLocalChatMessages(shown, (messages) => messages.slice(0, 1));
    expect(shown.getSnapshot().messages.map(({ id }) => id)).toEqual([
      "older-question",
    ]);

    expect(acquireFor(queryClient, newer)).not.toBe(shown);
  });
});

describe.each(MEMBER_WAITS)("a runtime waiting on $kind", (wait) => {
  test("reads started before the pause cannot dismiss the new wait", async () => {
    const { acquire, previousReadAt, streamingReadAt, runtime } =
      await pauseOn(wait);
    // A file-thread seed has no revision. The first transcript fetch
    // supplies one even when it still holds only the preceding turn.
    const previous = buildThreadData({
      readAt: previousReadAt,
      threadRevision: "revision-before-send",
    });
    expect(acquire(previous)).toBe(runtime);
    expect(acquire({ ...previous, readAt: streamingReadAt })).toBe(runtime);
    // The same server state read after the pause remains authoritative.
    expect(acquire({ ...previous, readAt: nextChatThreadTick() })).not.toBe(
      runtime,
    );
  });

  test("is kept when the thread read after the pause still holds the wait", async () => {
    const { acquire, requests, runtime } = await pauseOn(wait);
    const waiting = runtime.getSnapshot();
    const stored = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:00.000Z",
      messages: storedPausedMessages(waiting.messages, wait),
      threadRevision: "revision-paused",
    });

    expect(acquire(stored)).toBe(runtime);
    // Acknowledged: the same read on a later render keeps it too.
    expect(acquire(stored)).toBe(runtime);
    expect(runtime.getSnapshot().localRunQuestion).toBe(
      waiting.localRunQuestion,
    );
    // Nothing reads the paused turn from the server again.
    expect(requests).toHaveLength(1);
  });

  test("is replaced when the thread read no longer holds the wait", async () => {
    const { acquire, runtime } = await pauseOn(wait);
    const answeredElsewhere = buildThreadData({
      lastActivityAt: "2026-07-08T10:00:00.000Z",
      messages: [
        {
          id: "22222222-2222-4222-8222-2222222222d1",
          role: "user",
          parts: [{ type: "text", content: "Draft the lease" }],
        },
        {
          id: assistantMessageId,
          role: "assistant",
          parts: [{ type: "text", content: "Answered on another device." }],
        },
      ],
      threadRevision: "revision-answered",
    });

    const replaced = acquire(answeredElsewhere);
    expect(replaced).not.toBe(runtime);
    expect(replaced.getSnapshot().messages.at(-1)?.parts).toEqual([
      { type: "text", content: "Answered on another device." },
    ]);
  });
});

describe("a local run's question", () => {
  test("reads as its call and its request", async () => {
    const { runtime } = await pauseOn(
      USER_INPUT_WAITS[CHAT_LOCAL_RUN_QUESTION_TOOL],
    );
    const { localRunQuestion, messages } = runtime.getSnapshot();
    expect(openMemberWaitKeys({ localRunQuestion, messages })).toEqual([
      `part:${TOOL_CALL_ID}`,
      `interrupt:${LOCAL_RUN_REQUEST_ID}`,
    ]);
  });

  test("reads the same from the stored answer as from its stream", async () => {
    const wait = USER_INPUT_WAITS[CHAT_LOCAL_RUN_QUESTION_TOOL];
    const { runtime } = await pauseOn(wait);
    const live = runtime.getSnapshot();
    // The answer as a thread read returns it: its metadata as the stream
    // restated it, and no resume snapshot behind it.
    const stored = storedPausedMessages(live.messages, wait);
    expect(stored.at(-1)?.metadata).not.toHaveProperty("resumeSnapshot");
    const reloaded = createChatRuntime({
      activeTurnId: null,
      context: undefined,
      initialMessages: stored,
      key: threadRef,
      onError: () => undefined,
      onFinish: () => undefined,
      reloadThread: () => undefined,
    }).getSnapshot();

    expect(live.localRunQuestion).not.toBeNull();
    expect(reloaded.localRunQuestion).toEqual(live.localRunQuestion);
    expect(
      openMemberWaitKeys({
        localRunQuestion: reloaded.localRunQuestion,
        messages: reloaded.messages,
      }),
    ).toEqual(
      openMemberWaitKeys({
        localRunQuestion: live.localRunQuestion,
        messages: live.messages,
      }),
    );
  });
});
