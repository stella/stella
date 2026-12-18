import { normalizeApprovalSchema } from "@tanstack/ai/client";
import type { QueryClient } from "@tanstack/react-query";
import type * as v from "valibot";

import { ASK_USER_TOOL_NAME } from "@stll/api-contract/chat";
import { CONNECT_CONNECTOR_TOOL_NAME } from "@stll/api-contract/chat-connector";
import { CHAT_LOCAL_RUN_QUESTION_TOOL } from "@stll/api-contract/chat-local-run-question";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import { REQUEST_SECRET_TOOL_NAME } from "@stll/api-contract/chat-secret";
import type { UserInputChatToolName } from "@stll/api-contract/chat-tool-activity";
import type { chatResumeSnapshotSchema } from "@stll/chat/resume-contract";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import type { ChatThreadOptionsContext } from "@/features/chat/chat-query-contract";
import { acquireChatRuntime } from "@/features/chat/chat-runtime-registry";
import { nextChatThreadTick } from "@/features/chat/queries";
import type { ChatThreadFetched } from "@/features/chat/queries";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

/** The payloadless approval the API describes each approval its tools ask
 *  for with, which the page binds as a server tool approval. */
const PAYLOADLESS_APPROVAL = normalizeApprovalSchema(undefined);

export const threadId = toChatThreadId("thread-member-wait");
export const threadRef = { scope: "global", threadId } as const;
export const activeOrganizationId = "org_test";
export const context = { allowMissingThread: true };
export const assistantMessageId = "11111111-1111-4111-8111-111111111111";
export const TOOL_CALL_ID = "tool-wait";
export const RUN_ID = "run-wait";

export const buildThreadData = (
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

export const LOCAL_RUN_REQUEST_ID = "00000000-0000-7000-8000-0000000000a1";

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
export type MemberWait = {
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
export const USER_INPUT_WAITS = {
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

export const MEMBER_WAITS: (MemberWait & { kind: string })[] = [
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
export const storedPausedMessages = (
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
const userMessageId = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-2222222222d1",
);

export const streamMemberWait = async (
  wait: MemberWait,
  queryClient: QueryClient,
) => {
  const requests: string[] = [];
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(await request.text());
      return new Response(stream.readable, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
    { preconnect: globalThis.fetch.preconnect },
  );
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
      id: userMessageId,
    })
  ).unwrap("The fixture starts the handoff on an idle chat runtime");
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
  const acquire = (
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
  return { acquire, previousReadAt, streamingReadAt, requests, runtime };
};

export const answeredThread = () =>
  buildThreadData({
    lastActivityAt: "2026-07-08T10:00:00.000Z",
    messages: [
      {
        id: userMessageId,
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
