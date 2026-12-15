import { afterEach, beforeEach, expect, test } from "bun:test";

import { ASK_USER_TOOL_NAME } from "@stll/api-contract/chat";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import {
  createChatRuntime,
  resetChatRequestStateForTests,
} from "@/features/chat/chat-runtime";
import { buildWireSnapshot } from "@/features/chat/chat-test-fixtures";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

// A page opened on a turn that waits on the member holds the answer as the
// server stored it, which differs from what a stream carries: a stored
// reference link names its matter, a streamed one the turn's own token.

const THREAD_ID = toChatThreadId("thread-loaded-wait");
const TURN_ID = "018f0000-0000-7000-8000-0000000000b1";
const PARKED_RUN_ID = "run-parked";
const QUESTION_ID = "018f0000-0000-7000-8000-0000000000e1";
const ANSWER_ID = "018f0000-0000-7000-8000-0000000000d1";
const FIRST_CALL_ID = "call-first";
const NEXT_CALL_ID = "call-next";
const ASK_INPUT = {
  questions: [{ question: "Which side?", reason: "It decides the draft." }],
};
const ASK_ANSWER = { answers: [{ answer: "Buyer", question: "Which side?" }] };

const clientToolInterrupt = (toolCallId: string, runId: string) => ({
  id: `client_tool_${toolCallId}`,
  message: `Client tool ${ASK_USER_TOOL_NAME} is ready to run`,
  metadata: {
    input: ASK_INPUT,
    kind: "client_tool",
    "tanstack:interruptBinding": {
      generation: 0,
      interruptId: `client_tool_${toolCallId}`,
      interruptedRunId: runId,
      kind: "client-tool-execution",
      outputSchemaHash: "server-owned",
      responseSchemaHash: "server-owned",
      toolCallId,
      toolName: ASK_USER_TOOL_NAME,
      v: 1,
    },
    toolName: ASK_USER_TOOL_NAME,
  },
  reason: "tanstack:client_tool_execution",
  responseSchema: {},
  toolCallId,
});

const askCall = (id: string) =>
  ({
    arguments: JSON.stringify(ASK_INPUT),
    id,
    input: ASK_INPUT,
    name: ASK_USER_TOOL_NAME,
    state: "input-complete",
    type: "tool-call",
  }) satisfies PersistedChatMessage["parts"][number];

const question = {
  id: QUESTION_ID,
  parts: [{ content: "Draft the agreement", type: "text" }],
  role: "user",
} satisfies PersistedChatMessage;

const resumeSnapshot = {
  pendingInterrupts: [clientToolInterrupt(FIRST_CALL_ID, PARKED_RUN_ID)],
  resumeState: { runId: PARKED_RUN_ID, threadId: THREAD_ID },
};

const storedMessages: PersistedChatMessage[] = [
  question,
  {
    id: ANSWER_ID,
    metadata: { resumeSnapshot },
    parts: [
      {
        content:
          "I’ll look in [Nordwind](#stella-workspace=01a27069-77e3-776a-9586-9633a4b53e72).",
        type: "text",
      },
      askCall(FIRST_CALL_ID),
    ],
    role: "assistant",
  },
];

/** The continuation's stream: the next card, then the answer as the server
 *  holds it, then the pause on that card. */
const continuation = (runId: string) => [
  { runId, threadId: THREAD_ID, type: "RUN_STARTED" },
  {
    parentMessageId: ANSWER_ID,
    toolCallId: NEXT_CALL_ID,
    toolCallName: ASK_USER_TOOL_NAME,
    toolName: ASK_USER_TOOL_NAME,
    type: "TOOL_CALL_START",
  },
  {
    delta: JSON.stringify(ASK_INPUT),
    toolCallId: NEXT_CALL_ID,
    type: "TOOL_CALL_ARGS",
  },
  {
    input: ASK_INPUT,
    toolCallId: NEXT_CALL_ID,
    toolCallName: ASK_USER_TOOL_NAME,
    toolName: ASK_USER_TOOL_NAME,
    type: "TOOL_CALL_END",
  },
  buildWireSnapshot([
    question,
    {
      id: ANSWER_ID,
      parts: [
        {
          content: "I’ll look in [Nordwind](#stella-workspace-ref=mat_1).",
          type: "text",
        },
        { ...askCall(FIRST_CALL_ID), output: ASK_ANSWER, state: "complete" },
        {
          content: JSON.stringify(ASK_ANSWER),
          state: "complete",
          toolCallId: FIRST_CALL_ID,
          type: "tool-result",
        },
        askCall(NEXT_CALL_ID),
      ],
      role: "assistant",
    },
  ]),
  {
    finishReason: "tool_calls",
    outcome: {
      interrupts: [clientToolInterrupt(NEXT_CALL_ID, runId)],
      type: "interrupt",
    },
    runId,
    threadId: THREAD_ID,
    type: "RUN_FINISHED",
  },
];

const previousFetch = globalThis.fetch;
beforeEach(() => {
  resetChatRequestStateForTests();
});
afterEach(() => {
  globalThis.fetch = previousFetch;
});

test("answering a card on a page opened while its turn waited shows the next card", async () => {
  const posted: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      await Promise.resolve();
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/resume")) {
        return Response.json({
          resumeSnapshot,
          turnId: TURN_ID,
          type: "transcript",
        });
      }
      posted.push(`${init?.method ?? "GET"} ${url.pathname}`);
      const body: unknown = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      );
      const runId =
        typeof body === "object" && body !== null && "runId" in body
          ? String(body.runId)
          : "run-continued";
      return new Response(
        continuation(runId)
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(""),
        {
          headers: {
            [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
            "Content-Type": "text/event-stream",
          },
        },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
  const errors: Error[] = [];
  const runtime = createChatRuntime({
    activeTurnId: toSafeId<"chatTurn">(TURN_ID),
    context: undefined,
    initialMessages: storedMessages,
    key: { scope: "global", threadId: THREAD_ID },
    onError: (error) => {
      errors.push(error);
    },
    onFinish: () => undefined,
    reloadThread: () => undefined,
  });
  const probed = Promise.withResolvers<undefined>();
  const unsubscribe = runtime.subscribe(() => {
    if (!runtime.getSnapshot().reconnecting) {
      probed.resolve(undefined);
    }
  });
  try {
    await probed.promise;
    await runtime.addToolResult({
      output: ASK_ANSWER,
      tool: ASK_USER_TOOL_NAME,
      toolCallId: FIRST_CALL_ID,
    });
    expect(errors).toEqual([]);
    expect(posted).toEqual(["POST /v1/chat"]);
    expect(
      runtime
        .getSnapshot()
        .messages.at(-1)
        ?.parts.flatMap((part) =>
          part.type === "tool-call" ? [`${part.id} ${part.state}`] : [],
        ),
      JSON.stringify({ oracle: "chat.live.tool-parts-once" }),
    ).toEqual([`${FIRST_CALL_ID} complete`, `${NEXT_CALL_ID} input-complete`]);
  } finally {
    unsubscribe();
  }
});
