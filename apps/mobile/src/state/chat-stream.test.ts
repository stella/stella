import { panic, Result } from "better-result";
import { afterEach, describe, expect, jest, test } from "bun:test";

import {
  AI_ERROR_KINDS,
  AI_FAILURE_CODES,
  aiRunFailure,
} from "@stll/api-contract/ai-errors";
import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
  CHAT_COMMAND_MAX_RETRIES,
} from "@stll/api-contract/chat-command";
import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import {
  CHAT_CONTEXT_NOTICE_EVENTS,
  CHAT_CONTEXT_NOTICE_METADATA_KEY,
} from "@stll/api-contract/chat-context-notice";
import type { ChatContextNotice } from "@stll/api-contract/chat-context-notice";
import {
  CHAT_LOCAL_RUN_QUESTION_TOOL,
  localRunQuestionResultContent,
} from "@stll/api-contract/chat-local-run-question";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
  closedLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import { CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY } from "@stll/api-contract/chat-local-run-tool";
import { CHAT_SEND_QUEUES_INSTEAD_CODE } from "@stll/api-contract/chat-queue";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_LOCAL_RUN_STEER_TOOL,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  CHAT_TURN_STEERING_EVENT,
} from "@stll/api-contract/chat-send-intent";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";
import {
  SSE_HEARTBEAT_FRAME,
  SSE_HEARTBEAT_INTERVAL_MS,
  SSE_SILENCE_BOUND_MS,
} from "@stll/api-contract/sse-heartbeat";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import { ALL_ANNOUNCED_FIELDS } from "@/test-support/request-fields";

import { answerBlocks } from "./chat-answer";
import type { AnswerBlock } from "./chat-answer";
import { toChatEntry } from "./chat-messages";
import { queuesInstead } from "./chat-queue";
import { createTurnRecovery } from "./chat-recovery";
import {
  answerEntry,
  applyChatEvent,
  cancelChatTurn,
  chatRegenerateBody,
  chatSendBody,
  continueChatTurn,
  createSseParser,
  EMPTY_ANSWER,
  joinChatTurn,
  parseChatEvent,
  probeChatTurn,
  regenerateChatTurn,
  sendChatMessage,
  streamConnectTimeout,
} from "./chat-stream";
import type {
  ChatEvent,
  SaidMessage,
  StreamedAnswer,
  StreamFetch,
} from "./chat-stream";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

/** A source whose refresh answers `access-1`, so a retried request shows it. */
const sourceFor = () => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch: async () =>
      Response.json({
        access_token: "access-1",
        expires_in: 3600,
        refresh_token: "refresh-2",
        token_type: "Bearer",
      }),
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
};

const THREAD_ID = "00000000-0000-7000-8000-000000000002";
const MESSAGE_ID = "00000000-0000-7000-8000-000000000001";
const ANSWER_ID = "00000000-0000-7000-8000-000000000003";
const TURN_ID = "00000000-0000-7000-8000-000000000004";

const newCommands = () =>
  createChatCommandLedger({ digest: async (content) => content });

/** The shape of a recorded run: text, a tool, more text, then the end. */
const RUN_EVENTS = [
  { type: "CUSTOM", name: "run.accepted", value: {} },
  { type: "RUN_STARTED", runId: "run-1", threadId: THREAD_ID },
  { type: "TEXT_MESSAGE_START", messageId: ANSWER_ID, role: "assistant" },
  {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: ANSWER_ID,
    delta: "Checking the ",
  },
  { type: "TEXT_MESSAGE_CONTENT", messageId: ANSWER_ID, delta: "register" },
  { type: "TEXT_MESSAGE_END", messageId: ANSWER_ID },
  {
    type: "TOOL_CALL_START",
    toolCallId: "call-1",
    toolCallName: "list_templates",
  },
  { type: "TOOL_CALL_ARGS", toolCallId: "call-1", delta: "{}" },
  { type: "TOOL_CALL_END", toolCallId: "call-1" },
  {
    type: "TOOL_CALL_RESULT",
    messageId: ANSWER_ID,
    toolCallId: "call-1",
    content: '{"templates":[]}',
    role: "tool",
  },
  { type: "TEXT_MESSAGE_START", messageId: ANSWER_ID, role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: ANSWER_ID, delta: "Two found." },
  { type: "TEXT_MESSAGE_END", messageId: ANSWER_ID },
  { type: "RUN_FINISHED", runId: "run-1", threadId: THREAD_ID },
];

const sse = (events: readonly unknown[], firstId = 1) =>
  events
    .map(
      (event, index) =>
        `id: ${index + firstId}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");

const streamOf = (chunks: readonly string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

const reduce = (events: readonly ChatEvent[]): StreamedAnswer => {
  let answer = EMPTY_ANSWER;
  for (const event of events) {
    answer = applyChatEvent(answer, event);
  }
  return answer;
};

/** The answer's texts, in order. */
const textsOf = (answer: StreamedAnswer): string[] =>
  answer.parts.flatMap((part) => (part.type === "text" ? [part.content] : []));

describe("reading server-sent events", () => {
  test("yields the same events wherever the body is cut", () => {
    const body = `: heartbeat\r\nid: 7\r\ndata: {"a":1}\r\n\r\ndata: line one\ndata: line two\nretry: 10\n\n`;
    const whole = createSseParser()(body);
    expect(whole).toEqual([
      { id: "7", data: '{"a":1}' },
      { id: "7", data: "line one\nline two" },
    ]);
    for (let cut = 0; cut <= body.length; cut += 1) {
      const parse = createSseParser();
      expect([...parse(body.slice(0, cut)), ...parse(body.slice(cut))]).toEqual(
        whole,
      );
    }
  });

  test("holds an event until its blank line arrives", () => {
    const parse = createSseParser();
    expect(parse('id: 1\ndata: {"x":1}\n')).toEqual([]);
    expect(parse("\n")).toEqual([{ id: "1", data: '{"x":1}' }]);
  });
});

describe("an answer's context notice", () => {
  const NOTICE = {
    type: "session-not-resumed",
  } as const satisfies ChatContextNotice;
  /** One event of each kind the server stamps the notice on. */
  const STAMPED = {
    TEXT_MESSAGE_START: {
      type: "TEXT_MESSAGE_START",
      messageId: ANSWER_ID,
      role: "assistant",
    },
    TEXT_MESSAGE_CONTENT: {
      type: "TEXT_MESSAGE_CONTENT",
      messageId: ANSWER_ID,
      delta: "Done.",
    },
    TEXT_MESSAGE_END: { type: "TEXT_MESSAGE_END", messageId: ANSWER_ID },
    REASONING_MESSAGE_CONTENT: {
      type: "REASONING_MESSAGE_CONTENT",
      messageId: "reasoning-1",
      delta: "Check the register.",
    },
  } as const satisfies Record<
    (typeof CHAT_CONTEXT_NOTICE_EVENTS)[number],
    Readonly<Record<string, string>>
  >;
  const parsed = (event: object): ChatEvent =>
    parseChatEvent(JSON.stringify(event)) ??
    panic("A stamped event must be one an answer is drawn from");

  test("is read from every event the server stamps it on, kept, and withdrawn by null", () => {
    for (const type of CHAT_CONTEXT_NOTICE_EVENTS) {
      const shown = reduce([
        parsed({
          ...STAMPED[type],
          metadata: { [CHAT_CONTEXT_NOTICE_METADATA_KEY]: NOTICE },
        }),
        // A later event without the notice leaves it standing.
        parsed(STAMPED.TEXT_MESSAGE_CONTENT),
      ]);
      expect(
        answerEntry(shown, "2026-10-20T10:00:00.000Z").contextNotice,
      ).toEqual(NOTICE);
      const withdrawn = applyChatEvent(
        shown,
        parsed({
          ...STAMPED[type],
          metadata: { [CHAT_CONTEXT_NOTICE_METADATA_KEY]: null },
        }),
      );
      expect(withdrawn.contextNotice).toBeNull();
    }
  });
});

describe("whether the turn takes a message mid-turn", () => {
  test("is read from the event the server sends with the turn's start, and leaves the answer as it was", () => {
    const told = parseChatEvent(
      JSON.stringify({
        type: "CUSTOM",
        name: CHAT_TURN_STEERING_EVENT,
        value: { steering: CHAT_TURN_STEERING.steerable },
      }),
    );
    expect(told).toEqual({
      type: "CUSTOM",
      name: CHAT_TURN_STEERING_EVENT,
      value: { steering: CHAT_TURN_STEERING.steerable },
    });
    expect(applyChatEvent(EMPTY_ANSWER, told ?? panic("Not read"))).toBe(
      EMPTY_ANSWER,
    );
    // One it cannot read is not drawn from.
    expect(
      parseChatEvent(
        JSON.stringify({
          type: "CUSTOM",
          name: CHAT_TURN_STEERING_EVENT,
          value: { steering: "sometimes" },
        }),
      ),
    ).toBeUndefined();
  });
});

describe("what the run on the person's computer asks", () => {
  const CALL_ID = "local:run-1:item_cmd";
  const approval = {
    requestId: "00000000-0000-7000-8000-0000000000a1",
    toolCallId: CALL_ID,
    status: "pending",
    ask: {
      kind: "approval",
      message: "Run the formatter over the draft",
      scope: {
        type: "known",
        paths: [],
        command: null,
        fields: [],
        grants: [],
        lasting: null,
      },
      reason: null,
      toolName: "command_execution",
      toolNamedBy: "harness",
      input: { command: "format draft.txt" },
      approvalKind: null,
      decisions: ["approve", "deny"],
    },
  } as const satisfies ChatLocalRunRequest;
  const expired = closedLocalRunRequest(approval, {
    status: "expired",
    expiry: "run_finished",
  });
  /** The stream restating every request of the answer, as the API does. */
  const restated = (...requests: ChatLocalRunRequest[]) => ({
    type: "TEXT_MESSAGE_START",
    messageId: ANSWER_ID,
    role: "assistant",
    metadata: { [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: requests },
  });
  /** The events the answer is drawn from, as the phone reads them. */
  const parsed = (events: readonly unknown[]): ChatEvent[] =>
    events.flatMap((event) => parseChatEvent(JSON.stringify(event)) ?? []);
  /** A run that asks about its step, then finishes without the answer. */
  const asking = [
    { type: "RUN_STARTED", runId: "run-1", threadId: THREAD_ID },
    { type: "TEXT_MESSAGE_START", messageId: ANSWER_ID, role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: ANSWER_ID, delta: "Formatting" },
    { type: "TEXT_MESSAGE_END", messageId: ANSWER_ID },
    {
      type: "TOOL_CALL_START",
      toolCallId: CALL_ID,
      toolCallName: "command_execution",
    },
  ];
  const finishing = [
    { type: "TEXT_MESSAGE_CONTENT", messageId: ANSWER_ID, delta: " Done." },
    { type: "RUN_FINISHED", runId: "run-1", threadId: THREAD_ID },
  ];

  test("is restated on the answer without adding to what it says", () => {
    const plain = reduce(parsed([...asking, ...finishing]));
    const live = reduce(parsed([...asking, restated(approval)]));
    expect(live.localRunRequests).toEqual([approval]);
    expect(live.parts).toEqual(reduce(parsed(asking)).parts);

    const ended = reduce(
      parsed([
        ...asking,
        restated(approval),
        ...finishing.slice(0, 1),
        restated(expired),
        ...finishing.slice(1),
      ]),
    );
    // The last restatement is what the answer keeps, and nothing else moved.
    expect(ended.localRunRequests).toEqual([expired]);
    const withoutRequests: StreamedAnswer = { ...ended, localRunRequests: [] };
    expect(withoutRequests).toEqual(plain);
    expect(answerEntry(ended, "2026-10-20T10:00:00.000Z")).toEqual(
      answerEntry(plain, "2026-10-20T10:00:00.000Z"),
    );
  });

  test("keeps the person's answer to its question, live and once stored", () => {
    const questionCall = "local:run-1:item_ask";
    const law = {
      id: "law",
      header: "Governing law",
      prompt: "Which law governs the lease?",
      options: [{ label: "Czech", description: "" }],
      allowsFreeText: true,
      multiSelect: false,
      secret: false,
    };
    const key = { ...law, id: "key", prompt: "The key?", secret: true };
    const request = {
      requestId: "00000000-0000-7000-8000-0000000000a2",
      toolCallId: questionCall,
      status: "resolved",
      ask: { kind: "question", questions: [law, key] },
    } as const satisfies ChatLocalRunRequest;
    const content = localRunQuestionResultContent([law, key], {
      law: ["Austrian law, in German"],
      key: ["open sesame"],
    });
    const live = reduce(
      parsed([
        ...asking.slice(0, 2),
        {
          type: "TOOL_CALL_START",
          toolCallId: questionCall,
          toolCallName: CHAT_LOCAL_RUN_QUESTION_TOOL,
        },
        restated(request),
        { type: "TOOL_CALL_END", toolCallId: questionCall },
        {
          type: "TOOL_CALL_RESULT",
          messageId: "result",
          toolCallId: questionCall,
          content,
        },
        ...finishing,
      ]),
    );
    const answered: AnswerBlock = {
      type: "asked",
      key: questionCall,
      questions: [
        {
          key: "law",
          question: law.prompt,
          answers: ["Austrian law, in German"],
        },
        {
          key: "key",
          question: key.prompt,
          answers: ["[secret answer]"],
          secret: true,
        },
      ],
      reply: null,
    };
    const shown = answerEntry(live, "2026-10-20T10:00:00.000Z").blocks;
    expect(shown).toContainEqual(answered);
    expect(JSON.stringify(shown)).not.toContain("open sesame");
    // The stored message, whose metadata keeps the same requests.
    const stored = toChatEntry({
      id: ANSWER_ID,
      role: "assistant",
      createdAt: "2026-10-20T10:00:00.000Z",
      metadata: { [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [request] },
      parts: [
        {
          type: "tool-call",
          id: questionCall,
          name: CHAT_LOCAL_RUN_QUESTION_TOOL,
          arguments: "{}",
          state: "complete",
          output: content,
        },
      ],
    });
    expect(stored?.blocks).toEqual([answered]);
  });

  test("a restatement that does not read names no request, and a start without one opens text", () => {
    const live = reduce(parsed([...asking, restated(approval)]));
    const unread = applyChatEvent(
      live,
      parsed([
        {
          type: "TEXT_MESSAGE_START",
          messageId: ANSWER_ID,
          role: "assistant",
          metadata: {
            [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [
              { ...approval, status: "answered" },
            ],
          },
        },
      ])[0] ?? panic("Not read"),
    );
    expect(unread.localRunRequests).toEqual([]);
    expect(unread.parts).toEqual(live.parts);

    const opened = applyChatEvent(
      live,
      parsed([
        {
          type: "TEXT_MESSAGE_START",
          messageId: ANSWER_ID,
          role: "assistant",
          metadata: {},
        },
      ])[0] ?? panic("Not read"),
    );
    expect(opened.parts).toEqual([
      ...live.parts,
      { type: "text", content: "" },
    ]);
    expect(opened.localRunRequests).toEqual([approval]);
  });
});

describe("drawing an answer from its events", () => {
  const events = RUN_EVENTS.flatMap(
    (event) => parseChatEvent(JSON.stringify(event)) ?? [],
  );

  test("keeps the texts, the tools between them in order, and the end", () => {
    const answer = reduce(events);
    expect(answer).toEqual({
      messageId: ANSWER_ID,
      parts: [
        { type: "text", content: "Checking the register" },
        {
          type: "tool-call",
          id: "call-1",
          name: "list_templates",
          state: "complete",
          output: { templates: [] },
        },
        { type: "text", content: "Two found." },
      ],
      status: "finished",
      contextNotice: null,
      localRunRequests: [],
      localRunNotices: [],
      localRunSilent: false,
    });
    expect(answerEntry(answer, "2026-10-20T10:00:00.000Z")).toEqual({
      id: ANSWER_ID,
      role: "assistant",
      createdAt: "2026-10-20T10:00:00.000Z",
      text: "Checking the register\n\nTwo found.",
      blocks: [
        // Written before the step, it reads as the run's plan.
        { type: "intent", key: "0", text: "Checking the register" },
        {
          type: "steps",
          key: "1",
          steps: [{ type: "tool", label: "list_templates", status: "done" }],
          summary: [{ phrase: "sourcesChecked", count: 1 }],
        },
        { type: "text", key: "2", markdown: "Two found." },
      ],
      files: [],
      drafts: [],
      contextNotice: null,
    });
  });

  test("a step is running until its result comes back, and failed when the result says so", () => {
    // Up to the tool call's start: no result yet.
    const started = reduce(
      events.slice(
        0,
        events.findIndex(({ type }) => type === "TOOL_CALL_START") + 1,
      ),
    );
    expect(answerEntry(started, "2026-10-20T10:00:00.000Z").blocks[1]).toEqual({
      type: "steps",
      key: "1",
      steps: [{ type: "tool", label: "list_templates", status: "running" }],
      summary: [{ phrase: "steps", count: 1 }],
    });
    const failed = applyChatEvent(started, {
      type: "TOOL_CALL_RESULT",
      toolCallId: "call-1",
      content: '{"error":"Unavailable"}',
    });
    expect(answerEntry(failed, "2026-10-20T10:00:00.000Z").blocks[1]).toEqual({
      type: "steps",
      key: "1",
      steps: [{ type: "tool", label: "list_templates", status: "failed" }],
      summary: [{ phrase: "steps", count: 1 }],
    });
    // A local agent's step that failed or was cancelled says so in the
    // result's state, not its content; the stored message keeps it errored.
    for (const content of ['{"status":"failed"}', '{"status":"interrupted"}']) {
      const errored = applyChatEvent(started, {
        type: "TOOL_CALL_RESULT",
        toolCallId: "call-1",
        content,
        state: "output-error",
      });
      expect(
        answerEntry(errored, "2026-10-20T10:00:00.000Z").blocks[1],
      ).toEqual({
        type: "steps",
        key: "1",
        steps: [{ type: "tool", label: "list_templates", status: "failed" }],
        summary: [{ phrase: "steps", count: 1 }],
      });
    }
  });

  test("a coding agent's subagent groups its steps while the answer arrives, as the stored answer does", () => {
    const subagentInput = {
      tool: "Agent",
      detail: { kind: "subagent", description: "Check the lease" },
    };
    const stepInput = { command: "rg lease" };
    // The start of a subagent's call names the subagent's step beside it,
    // with whatever else a start carries, none of which is kept.
    const inSubagent = {
      [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: "agent",
    };
    const argumentDeltas = (args: string) => {
      const middle = Math.floor(args.length / 2);
      return [args.slice(0, middle), args.slice(middle)];
    };
    const stepsOf = (
      id: string,
      name: string,
      input: unknown,
      metadata?: object,
    ): readonly unknown[] => [
      {
        type: "TOOL_CALL_START",
        toolCallId: id,
        toolCallName: name,
        ...(metadata === undefined ? {} : { metadata }),
      },
      // A native step's arguments arrive whole; split, they read the same.
      ...argumentDeltas(JSON.stringify(input)).map((delta) => ({
        type: "TOOL_CALL_ARGS",
        toolCallId: id,
        delta,
      })),
      { type: "TOOL_CALL_END", toolCallId: id },
    ];
    const result = (id: string) => ({
      type: "TOOL_CALL_RESULT",
      toolCallId: id,
      content: '{"status":"completed"}',
    });
    const answer = reduce(
      [
        ...stepsOf("agent", "harness_native_tool", subagentInput),
        ...stepsOf("step", "command_execution", stepInput, {
          ...inSubagent,
          tanstack: { model: "test-model" },
        }),
        // A step whose input alone names the subagent is not its step.
        ...stepsOf("loose", "command_execution", {
          command: "ls",
          parentCallId: "agent",
        }),
        // Another tool's arguments are not kept.
        ...stepsOf("other", "list_templates", { query: "lease" }),
        result("loose"),
        result("step"),
        result("agent"),
      ].flatMap((event) => parseChatEvent(JSON.stringify(event)) ?? []),
    );
    expect(answer.parts).toEqual([
      {
        type: "tool-call",
        id: "agent",
        name: "harness_native_tool",
        state: "complete",
        input: subagentInput,
        output: { status: "completed" },
      },
      {
        type: "tool-call",
        id: "step",
        name: "command_execution",
        state: "complete",
        input: stepInput,
        metadata: inSubagent,
        output: { status: "completed" },
      },
      {
        type: "tool-call",
        id: "loose",
        name: "command_execution",
        state: "complete",
        input: { command: "ls", parentCallId: "agent" },
        output: { status: "completed" },
      },
      {
        type: "tool-call",
        id: "other",
        name: "list_templates",
        state: "input-streaming",
      },
    ]);
    expect(answerEntry(answer, "2026-10-20T10:00:00.000Z").blocks).toEqual([
      {
        type: "subagent",
        key: "subagent:agent",
        description: "Check the lease",
        agentType: null,
        status: "done",
        conversationCallId: "agent",
        stepCount: 1,
        steps: [
          {
            type: "local",
            label: "command_execution",
            titleKind: null,
            subtitle: { type: "text", text: "rg lease" },
            status: "done",
            contentCallId: "step",
          },
        ],
      },
      {
        type: "steps",
        key: "2",
        steps: [
          {
            type: "local",
            label: "command_execution",
            titleKind: null,
            subtitle: { type: "text", text: "ls" },
            status: "done",
            contentCallId: "loose",
          },
          { type: "tool", label: "list_templates", status: "running" },
        ],
        summary: [{ phrase: "steps", count: 2 }],
      },
    ]);
  });

  test("a message the person steered the turn with shows as it streams, as it does once stored", () => {
    const text = "Also check the annex.";
    const [head, tail] = [`{"text":"Also`, ` check the annex."}`];
    const blocks = answerBlocks(
      reduce([
        {
          type: "TOOL_CALL_START",
          toolCallId: "steer_1",
          toolCallName: CHAT_LOCAL_RUN_STEER_TOOL,
        },
        { type: "TOOL_CALL_ARGS", toolCallId: "steer_1", delta: head },
        { type: "TOOL_CALL_ARGS", toolCallId: "steer_1", delta: tail },
        { type: "TOOL_CALL_END", toolCallId: "steer_1" },
        {
          type: "TOOL_CALL_RESULT",
          toolCallId: "steer_1",
          content: '{"status":"delivered"}',
        },
      ]).parts,
    );
    expect(blocks).toMatchObject([{ type: "steered", text }]);
  });

  test("a subagent still open when the run fails or is stopped reads as stopped, and one waiting for the person stays open", () => {
    const open = (
      id: string,
      name: string,
      input: unknown,
      parentCallId?: string,
    ): readonly unknown[] => [
      {
        type: "TOOL_CALL_START",
        toolCallId: id,
        toolCallName: name,
        ...(parentCallId === undefined
          ? {}
          : {
              metadata: {
                [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: parentCallId,
              },
            }),
      },
      { type: "TOOL_CALL_ARGS", toolCallId: id, delta: JSON.stringify(input) },
      { type: "TOOL_CALL_END", toolCallId: id },
    ];
    const statusAfter = (end: unknown) =>
      answerEntry(
        reduce(
          [
            ...open("agent", "harness_native_tool", {
              tool: "Agent",
              detail: { kind: "subagent", description: "Check the lease" },
            }),
            ...open(
              "step",
              "command_execution",
              { command: "rg lease" },
              "agent",
            ),
            end,
          ].flatMap((event) => parseChatEvent(JSON.stringify(event)) ?? []),
        ),
        "2026-10-20T10:00:00.000Z",
      ).blocks.flatMap((block) =>
        block.type === "subagent"
          ? [`${block.status}:${String(block.stepCount)}`]
          : [],
      );
    // Cut off, its step is still its own: the link outlasts the end.
    expect(
      statusAfter({ type: "RUN_ERROR", message: "Provider failed" }),
    ).toEqual(["interrupted:1"]);
    expect(
      statusAfter({ type: "RUN_FINISHED", outcome: { type: "cancelled" } }),
    ).toEqual(["interrupted:1"]);
    // The stored thread, read next, says what the turn waits for.
    expect(
      statusAfter({ type: "RUN_FINISHED", outcome: { type: "interrupt" } }),
    ).toEqual(["running:1"]);
  });

  test("is still streaming until the run says it finished", () => {
    expect(reduce(events.slice(0, -1)).status).toBe("streaming");
  });

  test("tells a stop, a question for the web app, and a failure apart", () => {
    const end = (event: unknown) =>
      reduce([parseChatEvent(JSON.stringify(event)) ?? []].flat()).status;
    expect(end({ type: "RUN_FINISHED", outcome: { type: "cancelled" } })).toBe(
      "stopped",
    );
    expect(end({ type: "RUN_FINISHED", outcome: { type: "interrupt" } })).toBe(
      "needs-input",
    );
    expect(end({ type: "RUN_ERROR", message: "Provider failed" })).toBe(
      "failed",
    );
  });

  test("a failure says why by the message its error event carries", () => {
    const failureAfter = (event: unknown) =>
      reduce([parseChatEvent(JSON.stringify(event)) ?? []].flat()).failure;
    for (const kind of AI_ERROR_KINDS) {
      const failure = aiRunFailure(kind);
      expect(failureAfter({ type: "RUN_ERROR", ...failure })).toBe(kind);
      // A delivery failure carries the REST code beside the same message.
      expect(
        failureAfter({
          type: "RUN_ERROR",
          ...failure,
          code: AI_FAILURE_CODES[kind],
        }),
      ).toBe(kind);
    }
    // A message this build does not know, or none, still reads as a failure.
    expect(failureAfter({ type: "RUN_ERROR", message: "newer_kind" })).toBe(
      "unknown",
    );
    expect(failureAfter({ type: "RUN_ERROR" })).toBe("unknown");
    expect(
      failureAfter({ type: "RUN_FINISHED", outcome: { type: "completed" } }),
    ).toBeUndefined();
  });

  test("passes over events it does not draw, and data that is not JSON", () => {
    expect(parseChatEvent('{"type":"MESSAGES_SNAPSHOT","messages":[]}')).toBe(
      undefined,
    );
    expect(parseChatEvent("not json")).toBe(undefined);
  });
});

describe("answering the latest message again", () => {
  const PARTS = [{ type: "text", content: "Which leases end this year?" }];

  test("sends the stored message back as a regeneration, which says where the thread was shown to run", () => {
    const body = chatRegenerateBody({
      shownPlace: { kind: "cloud" },
      anonymized: false,
      matterId: undefined,
      retry: {
        answerId: ANSWER_ID,
        messageId: MESSAGE_ID,
        parts: PARTS,
      },
      runId: "run-2",
      threadId: THREAD_ID,
    });
    expect(body.forwardedProps).toEqual({
      threadId: THREAD_ID,
      runId: "run-2",
      sendMode: "rawOverride",
      expectedThread: "stored",
      shownPlace: { kind: "cloud" },
      message: { id: MESSAGE_ID, role: "user", parts: PARTS },
      turnIntent: "regenerate",
    });
    // The server refuses an envelope whose copies disagree.
    expect(body.data).toEqual(body.forwardedProps);
    expect(body.messages).toEqual([{ id: MESSAGE_ID, role: "user" }]);
  });

  test("keeps a matter and anonymization", () => {
    expect(
      chatRegenerateBody({
        anonymized: true,
        matterId: "matter-1",
        retry: {
          answerId: ANSWER_ID,
          messageId: MESSAGE_ID,
          parts: PARTS,
        },
        runId: "run-2",
        threadId: THREAD_ID,
      }).forwardedProps,
    ).toEqual({
      threadId: THREAD_ID,
      runId: "run-2",
      workspaceId: "matter-1",
      sendMode: "anonymized",
      expectedThread: "stored",
      message: { id: MESSAGE_ID, role: "user", parts: PARTS },
      turnIntent: "regenerate",
    });
  });
});

describe("the send envelope", () => {
  test("names a matter's thread's matter in the forwarded input", () => {
    const body = chatSendBody({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      matterId: "matter-1",
      messageId: MESSAGE_ID,
      runId: "run-1",
      text: "Check the register",
      threadId: THREAD_ID,
    });
    expect(body.forwardedProps).toMatchObject({
      threadId: THREAD_ID,
      workspaceId: "matter-1",
    });
    expect(body.data).toEqual(body.forwardedProps);
    expect(body).not.toHaveProperty("workspaceId");
    expect(
      chatSendBody({
        expectedThread: CHAT_THREAD_EXPECTATION.new,
        anonymized: false,
        matterId: undefined,
        messageId: MESSAGE_ID,
        runId: "run-1",
        text: "Check the register",
        threadId: THREAD_ID,
      }).forwardedProps,
    ).not.toHaveProperty("workspaceId");
  });

  test("repeats the forwarded input as data and names the message", () => {
    const body = chatSendBody({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      matterId: undefined,
      messageId: MESSAGE_ID,
      runId: "run-1",
      text: "Check the register",
      threadId: THREAD_ID,
    });
    expect(body.data).toEqual(body.forwardedProps);
    expect(body.forwardedProps).toEqual({
      threadId: THREAD_ID,
      runId: "run-1",
      sendMode: "rawOverride",
      expectedThread: "new",
      message: {
        id: MESSAGE_ID,
        role: "user",
        parts: [{ type: "text", content: "Check the register" }],
      },
    });
    expect(body.messages).toEqual([
      { id: MESSAGE_ID, role: "user", content: "Check the register" },
    ]);
  });

  test("carries attached files after the text, and files alone without it", () => {
    const pdf = {
      name: "Lease.pdf",
      mimeType: "application/pdf",
      dataUrl: "data:application/pdf;base64,JVBERg==",
    };
    const filePart = {
      type: "document",
      source: {
        type: "url",
        value: "data:application/pdf;base64,JVBERg==",
        mimeType: "application/pdf",
      },
      metadata: { filename: "Lease.pdf" },
    };
    const withText = chatSendBody({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      files: [pdf],
      matterId: undefined,
      messageId: MESSAGE_ID,
      runId: "run-1",
      text: "Summarise this",
      threadId: THREAD_ID,
    });
    expect(withText.forwardedProps.message.parts).toEqual([
      { type: "text", content: "Summarise this" },
      filePart,
    ]);
    expect(withText.data).toEqual(withText.forwardedProps);
    // The envelope names the message; the file goes up once per copy of
    // the forwarded input, not again here.
    expect(withText.messages).toEqual([
      { id: MESSAGE_ID, role: "user", content: "Summarise this" },
    ]);
    expect(
      chatSendBody({
        expectedThread: CHAT_THREAD_EXPECTATION.new,
        anonymized: false,
        files: [pdf],
        matterId: undefined,
        messageId: MESSAGE_ID,
        runId: "run-1",
        text: "",
        threadId: THREAD_ID,
      }).forwardedProps.message.parts,
    ).toEqual([filePart]);
  });

  test("waits for a body with files to go up, within the longest upload", () => {
    expect(streamConnectTimeout(0)).toBe(20_000);
    expect(streamConnectTimeout(2000)).toBe(20_040);
    // A 10 MB file, encoded and carried twice, on a slow network.
    expect(streamConnectTimeout(28_000_000)).toBe(5 * 60_000);
    expect(streamConnectTimeout(5_000_000)).toBe(120_000);
  });

  test("keeps a thread that sent anonymized text anonymized", () => {
    const body = chatSendBody({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: true,
      matterId: undefined,
      messageId: MESSAGE_ID,
      runId: "run-1",
      text: "Check the register",
      threadId: THREAD_ID,
    });
    expect(body.forwardedProps.sendMode).toBe("anonymized");
    expect(body.data.sendMode).toBe("anonymized");
  });
});

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
};

const streamingFetch = (
  answer: (call: Call) => Response,
): { fetch: StreamFetch; calls: Call[] } => {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      const call = {
        url,
        method: init.method,
        headers: init.headers,
        body: init.body,
      };
      calls.push(call);
      return answer(call);
    },
  };
};

const CODEX: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

describe("sending a message", () => {
  test("posts the envelope and streams the answer, naming the turn first", async () => {
    const order: string[] = [];
    const events: ChatEvent[] = [];
    const body = sse(RUN_EVENTS);
    const { calls, fetch } = streamingFetch(
      () =>
        new Response(streamOf([body.slice(0, 50), body.slice(50)]), {
          headers: { [CHAT_RESPONSE_HEADER.turnId]: TURN_ID },
        }),
    );
    const sent = await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      commands: newCommands(),
      fetch,
      matterId: undefined,
      newMessageId: MESSAGE_ID,
      onEvent: (event) => {
        order.push("event");
        events.push(event);
      },
      onMessageId: () => {},
      onTurn: (turnId) => {
        order.push(`turn ${turnId}`);
      },
      runId: "run-1",
      signal: new AbortController().signal,
      source: { ...sourceFor(), requestFields: ALL_ANNOUNCED_FIELDS },
      text: "Check the register",
      threadId: THREAD_ID,
    });

    expect(sent.isOk() ? sent.value : sent.error).toEqual({
      lastEventId: String(RUN_EVENTS.length),
    });
    expect(order[0]).toBe(`turn ${TURN_ID}`);
    expect(textsOf(reduce(events))).toEqual([
      "Checking the register",
      "Two found.",
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://stella.example.com/v1/chat");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers["Authorization"]).toBe("Bearer access-0");
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual(
      chatSendBody({
        expectedThread: CHAT_THREAD_EXPECTATION.new,
        anonymized: false,
        matterId: undefined,
        messageId: MESSAGE_ID,
        runId: "run-1",
        text: "Check the register",
        threadId: THREAD_ID,
      }),
    );
  });

  test("runs once more on a fresh token when the server rejects the first", async () => {
    const { calls, fetch } = streamingFetch((call) =>
      call.headers["Authorization"] === "Bearer access-0"
        ? new Response(null, { status: 401 })
        : new Response(streamOf([sse(RUN_EVENTS)])),
    );
    const sent = await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      commands: newCommands(),
      fetch,
      matterId: undefined,
      newMessageId: MESSAGE_ID,
      onEvent: () => {},
      onMessageId: () => {},
      onTurn: () => {},
      runId: "run-1",
      signal: new AbortController().signal,
      source: sourceFor(),
      text: "Hello",
      threadId: THREAD_ID,
    });
    expect(sent.isOk()).toBe(true);
    expect(calls.map((call) => call.headers["Authorization"])).toEqual([
      "Bearer access-0",
      "Bearer access-1",
    ]);
  });

  test("names where the turn runs, and tries again as the same message wherever that try would run", async () => {
    const commands = newCommands();
    const { calls, fetch } = streamingFetch(() => {
      throw new TypeError("Network request failed");
    });
    const named: string[] = [];
    for (const runTarget of [undefined, CODEX]) {
      await sendChatMessage({
        expectedThread: CHAT_THREAD_EXPECTATION.new,
        anonymized: false,
        commands,
        fetch,
        matterId: undefined,
        newMessageId: `message-${named.length}`,
        onEvent: () => {},
        onMessageId: (messageId) => {
          named.push(messageId);
        },
        onTurn: () => {},
        runId: "run-1",
        runTarget,
        shownPlace: { kind: "local", harness: "codex" },
        signal: new AbortController().signal,
        source: sourceFor(),
        text: "Hello",
        threadId: THREAD_ID,
        wait: async () => await Promise.resolve(),
      });
    }
    expect(named).toEqual(["message-0", "message-0"]);
    const last: unknown = JSON.parse(String(calls.at(-1)?.body));
    expect(last).toMatchObject({
      forwardedProps: {
        runTarget: CODEX,
        shownPlace: { kind: "local", harness: "codex" },
      },
    });
  });

  test("reports the status of a refused send", async () => {
    const { fetch } = streamingFetch(() => new Response("{}", { status: 409 }));
    const sent = await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      commands: newCommands(),
      fetch,
      matterId: undefined,
      newMessageId: MESSAGE_ID,
      onEvent: () => {},
      onMessageId: () => {},
      onTurn: () => {},
      runId: "run-1",
      signal: new AbortController().signal,
      source: sourceFor(),
      text: "Hello",
      threadId: THREAD_ID,
    });
    expect(
      Result.isError(sent) && sent.error.error._tag === "ApiRequestError"
        ? sent.error.error.status
        : undefined,
    ).toBe(409);
  });

  test("reports the code of a refused send, which says to queue it instead", async () => {
    const { fetch } = streamingFetch(
      () =>
        new Response(
          JSON.stringify({
            code: CHAT_SEND_QUEUES_INSTEAD_CODE.turnAwaitingMember,
            message: "A turn waits on you",
          }),
          { status: 409 },
        ),
    );
    const sent = await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      commands: newCommands(),
      fetch,
      matterId: undefined,
      newMessageId: MESSAGE_ID,
      onEvent: () => {},
      onMessageId: () => {},
      onTurn: () => {},
      runId: "run-1",
      signal: new AbortController().signal,
      source: sourceFor(),
      text: "Hello",
      threadId: THREAD_ID,
    });
    expect(Result.isError(sent) && queuesInstead(sent.error)).toBe(true);
  });

  test("names the turn of a send refused after the server stored it, and none before", async () => {
    const send = async (response: Response) => {
      const named: string[] = [];
      const { fetch } = streamingFetch(() => response);
      const sent = await sendChatMessage({
        expectedThread: CHAT_THREAD_EXPECTATION.new,
        anonymized: false,
        commands: newCommands(),
        fetch,
        matterId: undefined,
        newMessageId: MESSAGE_ID,
        onEvent: () => {},
        onMessageId: () => {},
        onTurn: (turnId) => {
          named.push(turnId);
        },
        runId: "run-1",
        signal: new AbortController().signal,
        source: sourceFor(),
        text: "Hello",
        threadId: THREAD_ID,
      });
      expect(Result.isError(sent)).toBe(true);
      return named;
    };
    // Accepted, then refused: the thread holds the message.
    expect(
      await send(
        new Response("{}", {
          status: 429,
          headers: { [CHAT_RESPONSE_HEADER.turnId]: TURN_ID },
        }),
      ),
    ).toEqual([TURN_ID]);
    // Refused before anything was stored.
    expect(await send(new Response("{}", { status: 409 }))).toEqual([]);
  });

  test("ends quietly on abort, keeping the last event id it read", async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    // Like a platform fetch, the body errors once its request is aborted.
    const fetch: StreamFetch = async (_url, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(encoder.encode(sse(RUN_EVENTS)));
            init.signal.addEventListener("abort", () => {
              stream.error(init.signal.reason);
            });
          },
        }),
      );
    const deltas: string[] = [];
    const sent = await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      commands: newCommands(),
      fetch,
      matterId: undefined,
      newMessageId: MESSAGE_ID,
      onEvent: (event) => {
        if (event.type === "TEXT_MESSAGE_CONTENT") {
          deltas.push(event.delta);
          controller.abort();
        }
      },
      onMessageId: () => {},
      onTurn: () => {},
      runId: "run-1",
      signal: controller.signal,
      source: sourceFor(),
      text: "Hello",
      threadId: THREAD_ID,
    });
    expect(deltas).toEqual(["Checking the "]);
    expect(sent.isOk() ? sent.value : sent.error).toEqual({
      lastEventId: "4",
    });
  });
});

describe("a send whose response is lost", () => {
  const lostThen = (answer: () => Response, lost = 1) => {
    let losses = lost;
    return streamingFetch((call) => {
      if (call.method === "POST" && losses > 0) {
        losses -= 1;
        throw new TypeError("Network request failed");
      }
      return answer();
    });
  };

  const send = async (fetch: StreamFetch, onTurn = (_turnId: string) => {}) =>
    await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      anonymized: false,
      commands: newCommands(),
      fetch,
      matterId: undefined,
      newMessageId: MESSAGE_ID,
      onEvent: () => {},
      onMessageId: () => {},
      onTurn,
      runId: "run-1",
      signal: new AbortController().signal,
      source: sourceFor(),
      text: "Hello",
      threadId: THREAD_ID,
    });

  test("is sent again at once under the same command id", async () => {
    const { calls, fetch } = lostThen(
      () => new Response(streamOf([sse(RUN_EVENTS)])),
    );
    const sent = await send(fetch);
    expect(sent.isOk()).toBe(true);
    expect(calls.map((call) => call.headers[CHAT_COMMAND_ID_HEADER])).toEqual([
      MESSAGE_ID,
      MESSAGE_ID,
    ]);
    expect(calls[1]?.body).toBe(calls[0]?.body ?? "");
  });

  test(`is sent at most ${String(CHAT_COMMAND_MAX_RETRIES + 1)} times, then fails`, async () => {
    const { calls, fetch } = lostThen(
      () => new Response(streamOf([sse(RUN_EVENTS)])),
      CHAT_COMMAND_MAX_RETRIES + 1,
    );
    const sent = await send(fetch);
    expect(Result.isError(sent) && sent.error.error._tag).toBe(
      "ApiRequestError",
    );
    expect(calls).toHaveLength(CHAT_COMMAND_MAX_RETRIES + 1);
  });

  test("whose retry is a replay names the first attempt's turn, which the phone follows", async () => {
    const named: string[] = [];
    const { fetch } = lostThen(
      () =>
        new Response(
          JSON.stringify({
            code: CHAT_COMMAND_ERROR_CODE.replayed,
            message: "The command was accepted earlier; join its turn",
          }),
          { headers: { [CHAT_RESPONSE_HEADER.turnId]: TURN_ID }, status: 409 },
        ),
    );
    const sent = await send(fetch, (turnId) => {
      named.push(turnId);
    });
    expect(named).toEqual([TURN_ID]);
    expect(Result.isError(sent) && sent.error.undelivered).toBeNull();
  });

  test("is not sent again once a refusal arrived", async () => {
    const { calls, fetch } = streamingFetch(
      () => new Response("{}", { status: 409 }),
    );
    expect(Result.isError(await send(fetch))).toBe(true);
    expect(calls).toHaveLength(1);
  });

  test("a regeneration carries no command id", async () => {
    const { calls, fetch } = streamingFetch(
      () => new Response(streamOf([sse(RUN_EVENTS)])),
    );
    await regenerateChatTurn({
      anonymized: false,
      fetch,
      matterId: undefined,
      onEvent: () => {},
      onTurn: () => {},
      retry: {
        answerId: ANSWER_ID,
        messageId: MESSAGE_ID,
        parts: [],
      },
      runId: "run-2",
      signal: new AbortController().signal,
      source: sourceFor(),
      threadId: THREAD_ID,
    });
    expect(calls[0]?.headers[CHAT_COMMAND_ID_HEADER]).toBeUndefined();
  });
});

describe("what a command that failed is known to have come to", () => {
  type Attempt = (call: Call) => Response;

  /** A phone's sends of the same words, each answered as `attempts` say. */
  const openPhone = (attempts: readonly Attempt[]) => {
    const { calls, fetch } = streamingFetch((call) => {
      const attempt = attempts[calls.length - 1];
      return attempt === undefined ? lost() : attempt(call);
    });
    const commands = newCommands();
    let ids = 0;
    const newId = () => {
      ids += 1;
      return `command-${String(ids)}`;
    };
    const thread = {
      anonymized: false,
      commands,
      fetch,
      matterId: undefined,
      onEvent: () => {},
      runId: "run-1",
      source: sourceFor(),
      threadId: THREAD_ID,
    };
    const send = async (said: Partial<SaidMessage> = {}) => {
      const sent = await sendChatMessage({
        expectedThread: CHAT_THREAD_EXPECTATION.new,
        ...thread,
        newMessageId: newId(),
        onMessageId: () => {},
        onTurn: () => {},
        signal: new AbortController().signal,
        text: "Hello",
        ...said,
      });
      return Result.isError(sent) ? sent.error.undelivered : null;
    };
    const commandIds = () =>
      calls.map(({ headers }) => headers[CHAT_COMMAND_ID_HEADER]);
    return { commandIds, commands, newId, send, thread };
  };

  const lost = (): never => {
    throw new TypeError("Network request failed");
  };
  const refused =
    (status: number): Attempt =>
    () =>
      new Response("{}", { status });
  const refusedWithoutReceipt =
    (status: number): Attempt =>
    ({ headers }) =>
      new Response("{}", {
        headers: {
          [CHAT_RESPONSE_HEADER.commandNotAccepted]:
            headers[CHAT_COMMAND_ID_HEADER] ?? "",
        },
        status,
      });

  test.each([
    {
      name: "refused",
      attempts: [refused(429)],
      undelivered: "not_sent",
      next: "another",
    },
    {
      name: "failed by a server that holds no receipt",
      attempts: [refusedWithoutReceipt(500)],
      undelivered: "not_sent",
      next: "another",
    },
    {
      name: "answered by a gateway",
      attempts: [refused(504)],
      undelivered: "unknown",
      next: "the same",
    },
    {
      name: "lost, then refused",
      attempts: [lost, refused(409)],
      undelivered: "unknown",
      next: "the same",
    },
    {
      name: "lost, then refused by a server that holds no receipt yet",
      attempts: [lost, refusedWithoutReceipt(409)],
      undelivered: "unknown",
      next: "the same",
    },
    {
      name: "never answered",
      attempts: [lost, lost, lost],
      undelivered: "unknown",
      next: "the same",
    },
  ] as const)(
    "$name is $undelivered, and the next try goes out under $next id",
    async ({ attempts, next, undelivered }) => {
      const { commandIds, send } = openPhone([...attempts, refused(409)]);
      expect(await send()).toBe(undelivered);
      await send();
      const ids = commandIds();
      expect(ids).toHaveLength(attempts.length + 1);
      expect(new Set(ids.slice(0, attempts.length)).size).toBe(1);
      expect(ids.at(-1) === ids[0]).toBe(next === "the same");
    },
  );

  test("a request refused for its access token was not sent by that one", async () => {
    const { commandIds, send } = openPhone([refused(401), refused(409)]);
    expect(await send()).toBe("not_sent");
    expect(commandIds()).toEqual(["command-1", "command-1"]);
  });

  test("a send the member leaves before its answer keeps its id", async () => {
    const { commandIds, send, thread } = openPhone([refused(409)]);
    const leaving = new AbortController();
    const posted = Promise.withResolvers<undefined>();
    const sent = sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...thread,
      fetch: async () => {
        posted.resolve(undefined);
        return await Promise.withResolvers<Response>().promise;
      },
      newMessageId: MESSAGE_ID,
      onMessageId: () => {},
      onTurn: () => {},
      signal: leaving.signal,
      text: "Hello",
    });
    await posted.promise;
    leaving.abort();
    expect((await sent).isOk()).toBe(true);
    expect(await send()).toBe("unknown");
    expect(commandIds()).toEqual([MESSAGE_ID]);
  });

  test("a send left before it went out leaves nothing open", async () => {
    const { commandIds, send, thread } = openPhone([refused(409)]);
    const left = await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...thread,
      newMessageId: MESSAGE_ID,
      onMessageId: () => {},
      onTurn: () => {},
      signal: AbortSignal.abort(),
      text: "Hello",
    });
    expect(left.isOk()).toBe(true);
    expect(await send()).toBe("not_sent");
    expect(commandIds()).toEqual(["command-1"]);
  });

  test("a send whose command could not be prepared did not go out", async () => {
    const { commandIds, thread } = openPhone([]);
    const sent = await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...thread,
      commands: createChatCommandLedger({
        digest: async () => await Promise.reject(new Error("No digest")),
      }),
      newMessageId: MESSAGE_ID,
      onMessageId: () => {},
      onTurn: () => {},
      signal: new AbortController().signal,
      text: "Hello",
    });
    expect(Result.isError(sent) && sent.error.undelivered).toBe("not_sent");
    expect(commandIds()).toEqual([]);
  });

  const LEASE = {
    name: "Lease.pdf",
    mimeType: "application/pdf",
    dataUrl: "data:application/pdf;base64,TGVhc2U=",
  } as const;
  /** Every part of a message, said differently than in the send before. */
  const SAID_DIFFERENTLY = {
    anonymized: { anonymized: true },
    files: {
      files: [{ ...LEASE, dataUrl: "data:application/pdf;base64,QW5uZXg=" }],
    },
    matterId: { matterId: "matter-2" },
    text: { text: "Hello again" },
    threadId: { threadId: "thread-2" },
  } as const satisfies {
    [TPart in keyof SaidMessage]-?: Required<Pick<SaidMessage, TPart>>;
  };

  test.each(Object.entries(SAID_DIFFERENTLY))(
    "a send that may have arrived shares no id with one of another %s",
    async (_part, change) => {
      const { commandIds, send } = openPhone([
        refused(504),
        refused(504),
        refused(504),
      ]);
      const said = { files: [LEASE] };
      await send(said);
      await send({ ...said, ...change });
      await send(said);
      const [first, other, again] = commandIds();
      expect(other).not.toBe(first);
      expect(again).toBe(first);
    },
  );

  test("a message tried again adds the message its first try added", async () => {
    const { send, thread } = openPhone([refused(504), refused(504)]);
    await send();
    const named: string[] = [];
    await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...thread,
      newMessageId: MESSAGE_ID,
      onMessageId: (messageId) => {
        named.push(messageId);
      },
      onTurn: () => {},
      signal: new AbortController().signal,
      text: "Hello",
    });
    expect(named).toEqual(["command-1"]);
  });

  test("an answer the turn gave back names no turn and was not sent", async () => {
    const inTurn =
      (kept?: string): Attempt =>
      () =>
        new Response("{}", {
          headers: {
            [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
            ...(kept === undefined
              ? {}
              : { [CHAT_RESPONSE_HEADER.interruptsCommitted]: kept }),
          },
          status: 429,
        });
    const { commandIds, newId, thread } = openPhone([
      inTurn(),
      inTurn("approval_save"),
    ]);
    const answer = async () => {
      const named: string[] = [];
      const read = await continueChatTurn({
        ...thread,
        newCommandId: newId(),
        continuation: {
          messageId: MESSAGE_ID,
          parentRunId: null,
          parts: [],
          resume: [{ interruptId: "approval_save" }],
          shownCallInputs: [],
        },
        onTurn: (turnId) => {
          named.push(turnId);
        },
        runTarget: undefined,
        signal: new AbortController().signal,
      });
      return {
        named,
        undelivered: Result.isError(read) && read.error.undelivered,
      };
    };
    expect(await answer()).toEqual({ named: [], undelivered: "not_sent" });
    expect(await answer()).toEqual({ named: [TURN_ID], undelivered: null });
    // The turn took the first id, so the answer given again needs its own.
    expect(commandIds()).toEqual(["command-1", "command-2"]);
  });
});

describe("recovering the current turn", () => {
  const recovery = () => {
    const controller = new AbortController();
    const waiting = Promise.withResolvers<number>();
    const pending = new Set<() => void>();
    const reader = createTurnRecovery(controller.signal, (run, delay) => {
      pending.add(run);
      waiting.resolve(delay);
      return () => {
        pending.delete(run);
      };
    });
    const events: ChatEvent[] = [];
    /** How many events had come each time no stream was open. */
    const unheardAfter: number[] = [];
    const options = {
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      matterId: undefined,
      lastEventId: "4",
      onEvent: (event: ChatEvent) => {
        events.push(event);
      },
      onUnheard: () => {
        unheardAfter.push(events.length);
      },
      active: () => true,
      streaming: () => reduce(events).status === "streaming",
    };
    return {
      controller,
      events,
      options,
      pending,
      reader,
      unheardAfter,
      waiting: waiting.promise,
    };
  };

  test("every stream that breaks leaves the run unheard, not only the first", async () => {
    const { events, options, reader, unheardAfter } = recovery();
    let probes = 0;
    let joins = 0;
    const join = streamingFetch(() => {
      joins += 1;
      return new Response(
        streamOf([sse(RUN_EVENTS.slice(3 + joins, 4 + joins), 4 + joins)]),
      );
    });
    const resumed = await reader.resume({
      ...options,
      fetch: async () => {
        probes += 1;
        return Response.json({ type: probes < 3 ? "running" : "transcript" });
      },
      streamingFetch: join.fetch,
    });
    expect(resumed.isOk()).toBe(true);
    expect(events).toHaveLength(2);
    expect(unheardAfter).toEqual([0, 1, 2]);
  });

  test("a network wake interrupts backoff once and resumes after the last delivered event", async () => {
    const { events, options, pending, reader, waiting } = recovery();
    let probes = 0;
    const join = streamingFetch(
      () => new Response(streamOf([sse(RUN_EVENTS.slice(4), 5)])),
    );
    const resumed = reader.resume({
      ...options,
      fetch: async () => {
        probes += 1;
        return probes === 1
          ? new Response("", { status: 503 })
          : Response.json({ type: "running" });
      },
      streamingFetch: join.fetch,
    });
    expect(await waiting).toBe(1000);
    reader.appStateChanged("inactive");
    reader.appStateChanged("active");
    expect(pending.size).toBe(1);
    reader.online();
    reader.online();
    expect((await resumed).isOk()).toBe(true);
    expect(pending.size).toBe(0);
    expect(probes).toBe(2);
    expect(
      join.calls.map(({ method, headers }) => [
        method,
        headers["Last-Event-ID"],
      ]),
    ).toEqual([["GET", "4"]]);
    expect(
      events
        .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
        .map((event) => event.delta),
    ).toEqual(["register", "Two found."]);
  });

  test("empty joins back off and foreground recovery reconciles with the stored transcript", async () => {
    const { options, reader, waiting, pending } = recovery();
    let probes = 0;
    const join = streamingFetch(() => new Response(streamOf([])));
    const resumed = reader.resume({
      ...options,
      fetch: async () => {
        probes += 1;
        return Response.json({ type: probes === 1 ? "running" : "transcript" });
      },
      streamingFetch: join.fetch,
    });
    expect(await waiting).toBe(1000);
    reader.appStateChanged("background");
    reader.appStateChanged("inactive");
    reader.appStateChanged("active");
    expect((await resumed).isOk()).toBe(true);
    expect(probes).toBe(2);
    expect(join.calls).toHaveLength(1);
    expect(pending.size).toBe(0);
  });

  test("a retired turn releases its wait and ignores a later foreground signal", async () => {
    const { controller, options, pending, reader, waiting } = recovery();
    let probes = 0;
    const resumed = reader.resume({
      ...options,
      fetch: async () => {
        probes += 1;
        return Response.json({ type: "preparing" });
      },
      streamingFetch: async () => new Response(""),
    });
    await waiting;
    controller.abort();
    reader.appStateChanged("active");
    await resumed;
    expect(pending.size).toBe(0);
    expect(probes).toBe(1);
  });

  test("a background turn waits for foreground and ends on refusal without joining", async () => {
    const { options, reader, pending } = recovery();
    let active = false;
    const calls: string[] = [];
    const resumed = reader.resume({
      ...options,
      active: () => active,
      fetch: async (url) => {
        calls.push(url);
        return new Response("", { status: 403 });
      },
      streamingFetch: async (url) => {
        calls.push(url);
        return new Response("");
      },
    });
    expect(calls).toEqual([]);
    active = true;
    reader.appStateChanged("active");
    expect((await resumed).isErr()).toBe(true);
    expect(calls).toEqual([
      `https://stella.example.com/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/resume`,
    ]);
    expect(pending.size).toBe(0);
  });
});

describe("rejoining a turn", () => {
  test("keeps the last event id it read when the stream breaks", async () => {
    const encoder = new TextEncoder();
    // The connection drops after the first text arrived, mid-turn.
    const { fetch } = streamingFetch(() => {
      let pulled = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(stream) {
            if (pulled) {
              stream.error(new TypeError("The network connection was lost."));
              return;
            }
            pulled = true;
            stream.enqueue(encoder.encode(sse(RUN_EVENTS.slice(0, 4))));
          },
        }),
      );
    });
    const events: ChatEvent[] = [];
    const joined = await joinChatTurn({
      fetch,
      lastEventId: undefined,
      matterId: undefined,
      onEvent: (event) => {
        events.push(event);
      },
      signal: new AbortController().signal,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    expect(textsOf(reduce(events))).toEqual(["Checking the "]);
    expect(
      Result.isError(joined)
        ? [joined.error.error._tag, joined.error.lastEventId]
        : joined.value,
    ).toEqual(["ApiRequestError", "4"]);
  });

  test("asks for the events after the last one read", async () => {
    const { calls, fetch } = streamingFetch(
      () => new Response(streamOf([sse(RUN_EVENTS.slice(4), 5)])),
    );
    const events: ChatEvent[] = [];
    const joined = await joinChatTurn({
      fetch,
      lastEventId: "4",
      matterId: "matter-1",
      onEvent: (event) => {
        events.push(event);
      },
      signal: new AbortController().signal,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    expect(joined.isOk() ? joined.value : joined.error).toEqual({
      lastEventId: String(RUN_EVENTS.length),
    });
    expect(calls[0]?.url).toBe(
      `https://stella.example.com/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/join?workspaceId=matter-1`,
    );
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.headers["Last-Event-ID"]).toBe("4");
    expect(reduce(events).status).toBe("finished");
  });

  test("replays from the start when nothing was read", async () => {
    const { calls, fetch } = streamingFetch(
      () => new Response(streamOf([sse(RUN_EVENTS)])),
    );
    await joinChatTurn({
      fetch,
      lastEventId: undefined,
      matterId: undefined,
      onEvent: () => {},
      signal: new AbortController().signal,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    expect(calls[0]?.headers["Last-Event-ID"]).toBe("-1");
  });

  test("reads where the turn stands", async () => {
    const urls: string[] = [];
    const fetch: Fetch = async (url) => {
      urls.push(url);
      return Response.json({ type: "running", turnId: TURN_ID, runId: "r" });
    };
    const probe = await probeChatTurn({
      fetch,
      matterId: undefined,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    expect(probe.isOk() ? probe.value : probe.error).toBe("running");
    expect(urls).toEqual([
      `https://stella.example.com/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/resume`,
    ]);
  });
});

describe("a stream's liveness", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  /** A turn's stream the test writes to, joined by one request. */
  const joinHeldStream = () => {
    const encoder = new TextEncoder();
    const requests: AbortSignal[] = [];
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let asked = Promise.withResolvers<undefined>();
    const fetch: StreamFetch = async (_url, init) => {
      requests.push(init.signal);
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            start(controller) {
              stream = controller;
              // Like a platform fetch, the body errors once its request is
              // aborted.
              init.signal.addEventListener("abort", () => {
                controller.error(init.signal.reason);
              });
            },
            // No queue of its own, so a pull is the app asking for bytes.
            pull() {
              asked.resolve(undefined);
            },
          },
          { highWaterMark: 0 },
        ),
      );
    };
    const events: ChatEvent[] = [];
    const joined = joinChatTurn({
      fetch,
      lastEventId: undefined,
      matterId: undefined,
      onEvent: (event) => {
        events.push(event);
      },
      signal: new AbortController().signal,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    return {
      events,
      joined,
      requests,
      /** The app has read all that was written and waits for more. */
      waiting: async () => {
        await asked.promise;
      },
      write: (text: string) => {
        asked = Promise.withResolvers<undefined>();
        stream?.enqueue(encoder.encode(text));
      },
      close: () => stream?.close(),
    };
  };

  test("a turn silent for hours keeps its one stream while keep-alive frames arrive", async () => {
    jest.useFakeTimers();
    const turn = joinHeldStream();
    await turn.waiting();
    turn.write(sse(RUN_EVENTS.slice(0, 4)));
    const beats = (4 * 60 * 60 * 1000) / SSE_HEARTBEAT_INTERVAL_MS;
    for (let beat = 0; beat < beats; beat += 1) {
      await turn.waiting();
      jest.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS);
      turn.write(SSE_HEARTBEAT_FRAME);
    }
    await turn.waiting();
    turn.write(sse(RUN_EVENTS.slice(4), 5));
    await turn.waiting();
    turn.close();

    const joined = await turn.joined;
    expect(joined.isOk() ? joined.value : joined.error).toEqual({
      lastEventId: String(RUN_EVENTS.length),
    });
    // The same events as a stream that arrives all at once.
    const whole: ChatEvent[] = [];
    await joinChatTurn({
      fetch: async () => new Response(streamOf([sse(RUN_EVENTS)])),
      lastEventId: undefined,
      matterId: undefined,
      onEvent: (event) => {
        whole.push(event);
      },
      signal: new AbortController().signal,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    expect(whole.length).toBeGreaterThan(0);
    expect(turn.events).toEqual(whole);
    expect(turn.requests.map(({ aborted }) => aborted)).toEqual([false]);
  });

  test("a stream that falls silent breaks at the bound, keeping the last event id it read", async () => {
    jest.useFakeTimers();
    const turn = joinHeldStream();
    await turn.waiting();
    turn.write(sse(RUN_EVENTS.slice(0, 4)));
    await turn.waiting();

    // One millisecond short of the bound the app still waits.
    jest.advanceTimersByTime(SSE_SILENCE_BOUND_MS - 1);
    expect(turn.requests.map(({ aborted }) => aborted)).toEqual([false]);

    jest.advanceTimersByTime(1);
    const joined = await turn.joined;
    expect(
      Result.isError(joined)
        ? [joined.error.error._tag, joined.error.lastEventId]
        : joined.value,
    ).toEqual(["ApiRequestError", "4"]);
    // The connection is released, and a rejoin picks up after event 4.
    expect(turn.requests.map(({ aborted }) => aborted)).toEqual([true]);
    expect(textsOf(reduce(turn.events))).toEqual(["Checking the "]);
  });
});

describe("stopping a turn", () => {
  test("posts the cancel and accepts the server's answer", async () => {
    const calls: { url: string; method: string | undefined }[] = [];
    const fetch: Fetch = async (url, init) => {
      calls.push({ url, method: init?.method });
      return Response.json({ turn: {} }, { status: 202 });
    };
    const stopped = await cancelChatTurn({
      fetch,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    expect(stopped.isOk()).toBe(true);
    expect(calls).toEqual([
      {
        url: `https://stella.example.com/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/cancel`,
        method: "POST",
      },
    ]);
  });
});

describe("stopping a turn whose answer is lost", () => {
  test("asks again for the same turn", async () => {
    let lost = 2;
    const urls: string[] = [];
    const fetch: Fetch = async (url) => {
      urls.push(url);
      if (lost > 0) {
        lost -= 1;
        throw new TypeError("Network request failed");
      }
      return Response.json({ turn: {} }, { status: 202 });
    };
    const stopped = await cancelChatTurn({
      fetch,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    expect(stopped.isOk()).toBe(true);
    expect(new Set(urls)).toEqual(
      new Set([
        `https://stella.example.com/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/cancel`,
      ]),
    );
    expect(urls).toHaveLength(3);
  });

  test("does not ask again once the server refused", async () => {
    let asked = 0;
    const fetch: Fetch = async () => {
      asked += 1;
      return new Response("{}", { status: 404 });
    };
    const stopped = await cancelChatTurn({
      fetch,
      source: sourceFor(),
      threadId: THREAD_ID,
      turnId: TURN_ID,
    });
    expect(stopped.isErr()).toBe(true);
    expect(asked).toBe(1);
  });
});

test("stream and cancel requests propagate an unavailable session", async () => {
  const source = { ...sourceFor(), session: () => undefined };
  let requests = 0;
  const fetch: Fetch = async () => {
    requests += 1;
    return new Response(null, { status: 503 });
  };
  const joined = await joinChatTurn({
    fetch,
    source,
    lastEventId: "last-event",
    matterId: undefined,
    onEvent: () => {},
    signal: new AbortController().signal,
    threadId: THREAD_ID,
    turnId: TURN_ID,
  });
  expect(joined.isErr() ? joined.error.error._tag : joined.value).toBe(
    "SignedOutError",
  );
  expect(joined.isErr() ? joined.error.lastEventId : undefined).toBe(
    "last-event",
  );
  const cancelled = await cancelChatTurn({
    fetch,
    source,
    threadId: THREAD_ID,
    turnId: TURN_ID,
  });
  expect(cancelled.isErr() ? cancelled.error._tag : cancelled.value).toBe(
    "SignedOutError",
  );
  expect(requests).toBe(0);
});

test("a 202 queued send response finishes cleanly with queued true", async () => {
  const events: unknown[] = [];
  const turns: string[] = [];
  const fetch: StreamFetch = async () =>
    Response.json(
      {
        queued: true,
        item: { id: MESSAGE_ID, position: 1 },
        hold: { reason: "computer-away" },
      },
      { status: 202 },
    );
  const sent = await sendChatMessage({
    expectedThread: CHAT_THREAD_EXPECTATION.new,
    anonymized: false,
    commands: createChatCommandLedger({
      digest: async (content) => content,
    }),
    fetch,
    files: [],
    matterId: undefined,
    newMessageId: MESSAGE_ID,
    onEvent: (event) => {
      events.push(event);
    },
    onMessageId: () => {},
    onTurn: (turnId) => {
      turns.push(turnId);
    },
    runId: "run-1",
    signal: new AbortController().signal,
    source: sourceFor(),
    text: "Run later",
    threadId: THREAD_ID,
  });
  expect(sent.isOk()).toBe(true);
  if (sent.isOk()) {
    expect(sent.value).toEqual({ lastEventId: undefined, queued: true });
  }
  expect(events).toEqual([]);
  expect(turns).toEqual([]);
});
