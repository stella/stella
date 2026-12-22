import { chat, EventType, toolDefinition } from "@tanstack/ai";
import type {
  AdapterYieldChunk,
  AnyTextAdapter,
  ModelMessage,
} from "@tanstack/ai";
import { afterEach, beforeEach, expect, test } from "bun:test";

import type { SandboxMcp } from "@stll/agent-engine";
import { CHAT_STEP_LEDGER_KEY } from "@stll/api-contract/chat-step-ledger";
import { createTestClock } from "@stll/test-kit";

import { createChatToolCallMetrics } from "@/api/handlers/chat/chat-tool-call-metrics";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import { SYNTHETIC_PRINCIPAL } from "@/api/lib/synthetic-principal/constants";
import {
  installRecordingAnalytics,
  type RecordingAnalytics,
} from "@/api/tests/helpers/recording-telemetry";

const clock = createTestClock();
const PRIVATE_MARKER = "PRIVATE_MARKER_51c7";
const CUSTOMER = { organizationId: "org_customer", userId: "user_customer" };

let recording: RecordingAnalytics;
beforeEach(() => {
  recording = installRecordingAnalytics();
});
afterEach(() => {
  recording.restore();
});

type ScriptedCall = { id: string; name: string };

/** A model that makes `calls` in one step and answers nothing after it. */
const callingAdapter = (calls: readonly ScriptedCall[]): AnyTextAdapter => {
  let step = 0;
  return {
    kind: "text",
    name: "tool-caller",
    model: "tool-caller",
    "~types": {
      providerOptions: {},
      inputModalities: ["text"],
      messageMetadataByModality: {},
      toolCapabilities: [],
      toolCallMetadata: {},
      systemPromptMetadata: undefined,
    },
    async *chatStream({ model, runId = "run-1", threadId }) {
      step += 1;
      const made = step === 1 ? calls : [];
      const timestamp = clock.now();
      yield {
        type: EventType.RUN_STARTED,
        runId,
        threadId,
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
      for (const { id, name } of made) {
        yield {
          type: EventType.TOOL_CALL_START,
          toolCallId: id,
          toolCallName: name,
          timestamp,
        } satisfies AdapterYieldChunk;
        yield {
          type: EventType.TOOL_CALL_END,
          toolCallId: id,
          input: { query: PRIVATE_MARKER },
          timestamp,
        } satisfies AdapterYieldChunk;
      }
      yield {
        type: EventType.RUN_FINISHED,
        runId,
        threadId,
        finishReason: made.length === 0 ? "stop" : "tool_calls",
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
    },
    structuredOutput: () => {
      throw new Error("Structured output is not part of this fixture");
    },
  };
};

const TOOLS = [
  toolDefinition({
    name: "execute_typescript",
    description: "Runs a script",
  }).server(() => ({
    result: PRIVATE_MARKER,
    [CHAT_STEP_LEDGER_KEY]: {
      calls: ["search_case_law", "search_case_law"].map((tool) => ({
        tool,
        queries: [PRIVATE_MARKER],
        filters: [],
        outcome: "ok",
        found: [],
        foundOmitted: 0,
      })),
      callsOmitted: 0,
    },
  })),
  toolDefinition({
    name: `mcp__${PRIVATE_MARKER}`,
    description: "A connector's tool",
  }).server(() => PRIVATE_MARKER),
  // No server side: the page runs it.
  toolDefinition({ name: "suggest_changes", description: "Edits" }),
];

const runTurn = async ({
  calls,
  history = [],
  principal = CUSTOMER,
  sandboxRun,
}: {
  calls: readonly ScriptedCall[];
  history?: ModelMessage[];
  principal?: typeof CUSTOMER;
  sandboxRun?: { mcp: SandboxMcp };
}) => {
  for await (const _chunk of chat({
    adapter: callingAdapter(calls),
    messages: [{ role: "user", content: PRIVATE_MARKER }, ...history],
    middleware: [createChatToolCallMetrics({ ...principal, sandboxRun })],
    threadId: "thread-1",
    tools: TOOLS,
  })) {
    // Drained: the middleware sees each chunk as the turn streams it.
  }
  return recording.events.filter(
    ({ event }) => event === SERVER_ANALYTICS_EVENTS.chatToolCalled,
  );
};

test("a turn counts the tools its model, scripts and page run, by stella's names alone", async () => {
  const events = await runTurn({
    calls: [
      { id: "call-1", name: "execute_typescript" },
      { id: "call-2", name: `mcp__${PRIVATE_MARKER}` },
      { id: "call-3", name: `skill__${PRIVATE_MARKER}` },
      { id: "call-4", name: PRIVATE_MARKER },
      { id: "call-5", name: "suggest_changes" },
    ],
  });

  expect(events.map(({ properties }) => properties)).toEqual([
    { tool: "execute_typescript", caller: "model" },
    { tool: "external_mcp", caller: "model" },
    { tool: "skill", caller: "model" },
    { tool: "unknown", caller: "model" },
    { tool: "suggest_changes", caller: "model" },
    { tool: "search_case_law", caller: "script" },
    { tool: "search_case_law", caller: "script" },
  ]);
  expect(JSON.stringify(events)).not.toContain(PRIVATE_MARKER);
});

test("a sandbox run's calls to stella's own server count by stella's names", async () => {
  const calls = [
    { id: "call-1", name: "mcp__stella__search_case_law" },
    { id: "call-2", name: `mcp__stella__skill__${PRIVATE_MARKER}` },
    { id: "call-3", name: `mcp__stella__${PRIVATE_MARKER}` },
    { id: "call-4", name: "mcp__stella_other__search_case_law" },
  ];

  const events = await runTurn({
    calls,
    sandboxRun: {
      mcp: {
        serverName: "stella",
        url: "https://mcp.example.test/mcp",
        token: PRIVATE_MARKER,
      },
    },
  });

  expect(events.map(({ properties }) => properties)).toEqual([
    { tool: "search_case_law", caller: "model" },
    { tool: "skill", caller: "model" },
    { tool: "unknown", caller: "model" },
    { tool: "external_mcp", caller: "model" },
  ]);
  expect(JSON.stringify(events)).not.toContain(PRIVATE_MARKER);
});

test("a connector that shares the server's name stays external outside a sandbox", async () => {
  const events = await runTurn({
    calls: [{ id: "call-1", name: "mcp__stella__search_case_law" }],
  });

  expect(events.map(({ properties }) => properties)).toEqual([
    { tool: "external_mcp", caller: "model" },
  ]);
});

test("a call the history already holds is not counted again", async () => {
  const events = await runTurn({
    calls: [
      { id: "call-1", name: "suggest_changes" },
      { id: "call-2", name: "execute_typescript" },
    ],
    history: [
      {
        role: "assistant",
        content: null,
        toolCalls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "suggest_changes", arguments: "{}" },
          },
        ],
      },
      { role: "tool", toolCallId: "call-1", content: "applied" },
    ],
  });

  expect(events.map(({ properties }) => properties)).toEqual([
    { tool: "execute_typescript", caller: "model" },
    { tool: "search_case_law", caller: "script" },
    { tool: "search_case_law", caller: "script" },
  ]);
});

test("the service's own turns are not product usage", async () => {
  expect(
    await runTurn({
      calls: [{ id: "call-1", name: "suggest_changes" }],
      principal: {
        organizationId: SYNTHETIC_PRINCIPAL.org.id,
        userId: SYNTHETIC_PRINCIPAL.user.id,
      },
    }),
  ).toEqual([]);
});
