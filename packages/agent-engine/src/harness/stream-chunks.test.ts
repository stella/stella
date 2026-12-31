import {
  EventType,
  normalizeStreamChunk,
  type StreamChunk,
  StreamProcessor,
  type UIMessage,
} from "@tanstack/ai";
import {
  type CodexThreadEvent,
  translateThreadEvents,
} from "@tanstack/ai-codex";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  AI_ERROR_KINDS,
  AI_FAILURE_CODES,
  HARNESS_FAILURE_KINDS,
} from "@stll/api-contract/ai-errors";
import {
  chatLocalRunNoticeSchema,
  DESKTOP_RUNNER_NOTICE_EVENT,
} from "@stll/api-contract/chat-local-run-notice";
import { DESKTOP_RUNNER_REQUEST_EVENT } from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY,
  CHAT_LOCAL_RUN_LIMIT_METADATA_KEY,
  CHAT_LOCAL_RUN_MODEL_METADATA_KEY,
  chatLocalRunContextSchema,
  chatLocalRunLimitSchema,
} from "@stll/api-contract/chat-run-target";
import { assertProperty } from "@stll/property-testing";

import {
  approvalMessage,
  HARNESS_FAILURE_OUTCOME,
  type HarnessApprovalRequest,
  type HarnessEvent,
  type HarnessFailure,
  harnessSessionId,
  type HarnessToolCall,
  type HarnessUsage,
} from "./events";
import {
  HARNESS_CONTINUATION_EVENT,
  HARNESS_QUESTION_TOOL,
  harnessEventsToChunks,
} from "./stream-chunks";

const MODEL = "gpt-test";
const RUN_ID = "run-1";
const THREAD_ID = "thread-1";
const WORKSPACE_DIR = "/workspace";

const counter = () => {
  let next = 0;
  return () => {
    next += 1;
    return `id-${next}`;
  };
};

/**
 * A cloud turn's parts as a local turn keeps them: a command's output stays
 * on the member's computer, so its result keeps only its exit code and
 * status, in the same order.
 */
const withoutCommandOutput = (value: unknown): unknown => {
  if (typeof value === "string") {
    if (!value.includes('"aggregated_output"')) {
      return value;
    }
    const { aggregated_output: _output, ...kept } = v.parse(
      v.record(v.string(), v.unknown()),
      JSON.parse(value),
    );
    return JSON.stringify(kept);
  }
  if (Array.isArray(value)) {
    return value.map(withoutCommandOutput);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "aggregated_output")
        .map(([key, entry]) => [key, withoutCommandOutput(entry)]),
    );
  }
  return value;
};

async function* from<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

const localChunks = async (events: readonly HarnessEvent[]) => {
  const chunks: StreamChunk[] = [];
  for await (const chunk of harnessEventsToChunks(from(events), {
    harness: "codex",
    model: MODEL,
    runId: RUN_ID,
    threadId: THREAD_ID,
    workspaceDir: WORKSPACE_DIR,
    generateId: counter(),
    now: () => 0,
  })) {
    chunks.push(chunk);
  }
  return chunks;
};

const cloudChunks = async (events: readonly CodexThreadEvent[]) => {
  const chunks: StreamChunk[] = [];
  for await (const chunk of translateThreadEvents(from(events), {
    model: MODEL,
    runId: RUN_ID,
    threadId: THREAD_ID,
    genId: counter(),
  })) {
    chunks.push(...normalizeStreamChunk(chunk));
  }
  return chunks;
};

/** Fold chunks the way persistence does and return what would be stored. */
const fold = (chunks: readonly StreamChunk[]) => {
  const processor = new StreamProcessor({ initialMessages: [] });
  for (const chunk of chunks) {
    processor.processChunk(chunk);
  }
  return processor.getMessages();
};

const storedParts = (messages: readonly UIMessage[]) =>
  messages.map(({ role, parts }) => ({ role, parts }));

const mcpCall = {
  id: "call-mcp",
  name: "mcp__stella__search",
  input: { query: "lease" },
} as const satisfies HarnessToolCall;
const commandCall = {
  id: "call-cmd",
  name: "command_execution",
  input: { command: "ls" },
} as const satisfies HarnessToolCall;

describe("local harness chunks", () => {
  test("persist the same message as the cloud Codex translator for the same turn", async () => {
    const cloud: CodexThreadEvent[] = [
      { type: "thread.started", thread_id: "native-1" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { id: "r-1", type: "reasoning", text: "Searching the matter." },
      },
      {
        type: "item.started",
        item: {
          id: mcpCall.id,
          type: "mcp_tool_call",
          server: "stella",
          tool: "search",
          arguments: mcpCall.input,
          status: "in_progress",
        },
      },
      {
        type: "item.completed",
        item: {
          id: mcpCall.id,
          type: "mcp_tool_call",
          server: "stella",
          tool: "search",
          arguments: mcpCall.input,
          result: { content: [{ type: "text", text: "2 results" }] },
          status: "completed",
        },
      },
      {
        type: "item.started",
        item: {
          id: commandCall.id,
          type: "command_execution",
          command: "ls",
          status: "in_progress",
        },
      },
      {
        type: "item.completed",
        item: {
          id: commandCall.id,
          type: "command_execution",
          command: "ls",
          aggregated_output: "notes.md\n",
          exit_code: 0,
          status: "completed",
        },
      },
      {
        type: "item.updated",
        item: { id: "m-1", type: "agent_message", text: "Found" },
      },
      {
        type: "item.completed",
        item: { id: "m-1", type: "agent_message", text: "Found two leases." },
      },
      {
        type: "turn.completed",
        usage: {
          input_tokens: 120,
          cached_input_tokens: 20,
          output_tokens: 30,
          reasoning_output_tokens: 5,
        },
      },
    ];
    const local: HarnessEvent[] = [
      {
        type: "session.started",
        sessionId: harnessSessionId("native-1"),
        continuation: { type: "fresh" },
      },
      {
        type: "reasoning.completed",
        messageId: "r-1",
        text: "Searching the matter.",
      },
      { type: "tool.started", toolCall: mcpCall },
      {
        type: "tool.completed",
        toolCall: mcpCall,
        result: { content: "2 results", status: "succeeded" },
      },
      { type: "tool.started", toolCall: commandCall },
      {
        type: "tool.completed",
        toolCall: commandCall,
        result: {
          content: JSON.stringify({
            aggregated_output: "notes.md\n",
            exit_code: 0,
            status: "completed",
          }),
          status: "succeeded",
        },
      },
      { type: "text.delta", messageId: "m-1", delta: "Found" },
      { type: "text.completed", messageId: "m-1", text: "Found two leases." },
      {
        type: "turn.completed",
        usage: {
          inputTokens: 120,
          cachedInputTokens: 20,
          outputTokens: 30,
          reasoningOutputTokens: 5,
          context: null,
        },
        boundary: null,
      },
    ];

    const cloudStored = storedParts(fold(await cloudChunks(cloud)));
    const localStream = await localChunks(local);
    expect(cloudStored.flatMap(({ parts }) => parts).length).toBeGreaterThan(3);
    expect(withoutCommandOutput(cloudStored)).toEqual(
      storedParts(fold(localStream)),
    );
    expect(JSON.stringify(localStream)).not.toContain("aggregated_output");

    // Usage and finish reason match; each stream stamps its own time.
    const finish = (chunks: readonly StreamChunk[]) => {
      const last = chunks.findLast(
        (chunk) => chunk.type === EventType.RUN_FINISHED,
      );
      return { finishReason: last?.finishReason, usage: last?.usage };
    };
    expect(finish(localStream)).toEqual(finish(await cloudChunks(cloud)));
  });

  test("an approval pauses the run on the tool call and the answer continues it", async () => {
    const deleteCall = {
      id: "call-rm",
      name: "command_execution",
      input: { command: "rm draft.md" },
    } as const satisfies HarnessToolCall;
    const events: HarnessEvent[] = [
      {
        type: "session.started",
        sessionId: harnessSessionId("native-2"),
        continuation: { type: "fresh" },
      },
      { type: "tool.started", toolCall: deleteCall },
      {
        type: "approval.requested",
        request: {
          requestId: "approval-1",
          kind: "command",
          toolCall: deleteCall,
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: "Deletes a file",
          options: [
            { id: "accept", decision: "approve" },
            { id: "decline", decision: "deny" },
          ],
        },
      },
      { type: "interaction.resolved", requestId: "approval-1" },
      {
        type: "tool.completed",
        toolCall: deleteCall,
        result: {
          content: JSON.stringify({ status: "declined" }),
          status: "failed",
        },
      },
      { type: "text.completed", messageId: "m-2", text: "Left it in place." },
      { type: "turn.completed", usage: null, boundary: null },
    ];
    const chunks = await localChunks(events);
    const pauseIndex = chunks.findIndex(
      (chunk) =>
        chunk.type === EventType.RUN_FINISHED &&
        chunk.outcome?.type === "interrupt",
    );
    expect(pauseIndex).toBeGreaterThan(0);

    const paused = fold(chunks.slice(0, pauseIndex + 1));
    const pausedCall = paused
      .flatMap(({ parts }) => parts)
      .find((part) => part.type === "tool-call" && part.id === deleteCall.id);
    expect(pausedCall).toMatchObject({
      state: "approval-requested",
      approval: { id: "approval-1" },
    });

    const runIds = chunks
      .filter((chunk) => chunk.type === EventType.RUN_STARTED)
      .map((chunk) => chunk.runId);
    expect(runIds).toEqual([RUN_ID, `${RUN_ID}:1`]);

    const finished = fold(chunks).flatMap(({ parts }) => parts);
    expect(finished).toContainEqual(
      expect.objectContaining({
        type: "tool-result",
        toolCallId: deleteCall.id,
        state: "error",
      }),
    );
    expect(finished).toContainEqual(
      expect.objectContaining({ type: "text", content: "Left it in place." }),
    );
  });

  test("an approval's call carries the same bounded input as the call it pauses on", async () => {
    const write = {
      id: "call-write",
      name: "command_execution",
      input: {
        command:
          "cat > /workspace/notes.md <<'EOF'\nPrivate settlement terms\nEOF",
      },
    } as const satisfies HarnessToolCall;
    const chunks = await localChunks([
      {
        type: "session.started",
        sessionId: harnessSessionId("native-3"),
        continuation: { type: "fresh" },
      },
      {
        type: "approval.requested",
        request: {
          requestId: "approval-1",
          kind: "command",
          toolCall: write,
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: null,
          options: [{ id: "accept", decision: "approve" }],
        },
      },
    ]);
    const shown = { command: "cat > /workspace/notes.md <<'EOF'…" };
    const pause = chunks.find(
      (chunk) =>
        chunk.type === EventType.RUN_FINISHED &&
        chunk.outcome?.type === "interrupt",
    );
    expect(pause).toMatchObject({
      outcome: { interrupts: [{ metadata: { input: shown } }] },
    });
    const call = fold(chunks)
      .flatMap(({ parts }) => parts)
      .find((part) => part.type === "tool-call" && part.id === write.id);
    expect(call).toMatchObject({
      input: shown,
      arguments: JSON.stringify(shown),
    });
  });

  test("a question answered by the next message completes its call without pausing", async () => {
    const questionCall = {
      id: "call-q",
      name: HARNESS_QUESTION_TOOL,
      input: {},
    } as const satisfies HarnessToolCall;
    const chunks = await localChunks([
      {
        type: "session.started",
        sessionId: harnessSessionId("native-3"),
        continuation: {
          type: "resume_unavailable",
          reason: "session_not_found",
          message: "no rollout found",
        },
      },
      {
        type: "question.requested",
        request: {
          requestId: "q-1",
          toolCall: questionCall,
          answerWith: "next_message",
          questions: [
            {
              id: "0",
              header: "Question",
              prompt: "Which governing law?",
              options: [{ label: "Czech", description: "" }],
              allowsFreeText: true,
              multiSelect: false,
              secret: false,
            },
          ],
        },
      },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    expect(
      chunks.some(
        (chunk) =>
          chunk.type === EventType.RUN_FINISHED &&
          chunk.outcome?.type === "interrupt",
      ),
    ).toBe(false);
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: EventType.CUSTOM,
        name: HARNESS_CONTINUATION_EVENT,
        value: expect.objectContaining({ type: "resume_unavailable" }),
      }),
    );
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: EventType.CUSTOM,
        name: "codex.session-id",
        value: { sessionId: "native-3" },
      }),
    );
    const result = chunks.find(
      (chunk) => chunk.type === EventType.TOOL_CALL_RESULT,
    );
    expect(result).toMatchObject({ toolCallId: questionCall.id });
    const content = result?.content;
    expect(
      typeof content === "string" ? JSON.parse(content) : content,
    ).toMatchObject({ status: "awaiting_reply" });
  });

  test("an interrupted turn ends cancelled and pairs its open tool calls", async () => {
    const chunks = await localChunks([
      {
        type: "session.started",
        sessionId: harnessSessionId("native-4"),
        continuation: { type: "resumed" },
      },
      { type: "tool.started", toolCall: commandCall },
      { type: "turn.interrupted" },
    ]);
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: "cancelled" },
    });
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: commandCall.id,
        content: JSON.stringify({ status: "interrupted" }),
      }),
    );
    // Stored as the cloud engine stores a cancelled call: an error, never
    // a completed result.
    expect(fold(chunks).flatMap(({ parts }) => parts)).toContainEqual(
      expect.objectContaining({
        type: "tool-result",
        toolCallId: commandCall.id,
        state: "error",
        outcome: "cancelled",
      }),
    );
  });

  test("a call the harness reports it did not run because of a stop is stored cancelled, not failed", async () => {
    const chunks = await localChunks([
      {
        type: "session.started",
        sessionId: harnessSessionId("native-5"),
        continuation: { type: "resumed" },
      },
      { type: "tool.started", toolCall: commandCall },
      {
        type: "tool.completed",
        toolCall: commandCall,
        // What the adapter built from the harness's error flag.
        result: {
          content: JSON.stringify({ status: "failed" }),
          status: "cancelled",
        },
      },
      { type: "turn.interrupted" },
    ]);
    expect(fold(chunks).flatMap(({ parts }) => parts)).toContainEqual(
      expect.objectContaining({
        type: "tool-result",
        toolCallId: commandCall.id,
        content: JSON.stringify({ status: "interrupted" }),
        state: "error",
        outcome: "cancelled",
      }),
    );
  });

  test("every harness failure ends the run with the code of a chat failure kind that names a next step", async () => {
    const failures = {
      auth_required: { type: "auth_required", message: "Sign in again." },
      usage_limit: {
        type: "usage_limit",
        message: "Limit reached.",
        resetsAt: "2026-10-28T14:00:00.000Z",
      },
      model_at_capacity: {
        type: "model_at_capacity",
        message: "Selected model is at capacity.",
      },
      model_unavailable: {
        type: "model_unavailable",
        message: "The plan does not include this model.",
      },
      provider_error: {
        type: "provider_error",
        message: "Model unavailable.",
        code: "modelNotFound",
      },
      harness_exited: {
        type: "harness_exited",
        message: "The harness stopped.",
        exitCode: 1,
        signal: null,
      },
      protocol_violation: {
        type: "protocol_violation",
        message: "Malformed message.",
      },
      sandbox_unavailable: {
        type: "sandbox_unavailable",
        message: "The sandbox could not start.",
      },
      permissions_changed: {
        type: "permissions_changed",
        message: "The harness stopped keeping to the turn's permissions.",
      },
      retry_stalled: {
        type: "retry_stalled",
        message: "The harness kept retrying the provider without progress.",
      },
      request_unanswered: {
        type: "request_unanswered",
        message: "The model provider did not answer for too long.",
      },
      tools_unavailable: {
        type: "tools_unavailable",
        message: "The harness could not connect to the stella MCP server.",
      },
      actions_unchecked: {
        type: "actions_unchecked",
        message: "Auto could not check some actions, so they did not run.",
      },
      network_policy_unavailable: {
        type: "network_policy_unavailable",
        message: "The harness cannot keep to the organization's network limit.",
      },
    } as const satisfies {
      [Type in HarnessFailure["type"]]: Extract<HarnessFailure, { type: Type }>;
    };
    // The full list of failure types, from the runner's own exhaustive
    // record, not from the fixtures above.
    const types = Object.keys(HARNESS_FAILURE_OUTCOME).toSorted();
    expect(Object.keys(failures).toSorted()).toEqual(types);
    for (const failure of Object.values(failures)) {
      const chunks = await localChunks([{ type: "turn.failed", failure }]);
      const last = chunks.at(-1);
      expect(last?.type).toBe(EventType.RUN_ERROR);
      if (last?.type !== EventType.RUN_ERROR) {
        continue;
      }
      expect(last.message).toBe(failure.message);
      const kind = AI_ERROR_KINDS.find(
        (candidate) => AI_FAILURE_CODES[candidate] === last.code,
      );
      // The API reads every kind on this list from its code
      // (`apps/api` local-run-harness-failure.test.ts checks each one).
      expect({
        type: failure.type,
        read: HARNESS_FAILURE_KINDS.some((listed) => listed === kind),
      }).toEqual({ type: failure.type, read: true });
    }
  });

  test("a model at capacity ends the run with the chat's code for a provider outage", async () => {
    const chunks = await localChunks([
      {
        type: "turn.failed",
        failure: {
          type: "model_at_capacity",
          message: "Selected model is at capacity.",
        },
      },
    ]);
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_ERROR,
      code: AI_FAILURE_CODES.provider_unavailable,
    });
  });

  test.each([
    ["sandbox_unavailable", AI_FAILURE_CODES.local_runner_permissions_not_kept],
    ["permissions_changed", AI_FAILURE_CODES.local_runner_permissions_changed],
  ] as const)(
    "permissions that are not in effect end the run with their own code: %s",
    async (type, code) => {
      const chunks = await localChunks([
        {
          type: "turn.failed",
          failure: { type, message: "The permissions are not in effect." },
        },
      ]);
      expect(chunks.at(-1)).toMatchObject({ type: EventType.RUN_ERROR, code });
    },
  );

  test("a usage limit says when it resets, and only a limit with a known reset", async () => {
    const limited = async (resetsAt: string | null) =>
      (
        await localChunks([
          {
            type: "turn.failed",
            failure: {
              type: "usage_limit",
              message: "Limit reached.",
              resetsAt,
            },
          },
        ])
      ).at(-1);
    const known = await limited("2026-10-28T14:00:00.000Z");
    expect(known).toMatchObject({
      type: EventType.RUN_ERROR,
      code: AI_FAILURE_CODES.local_runner_limit_reached,
      metadata: {
        [CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]: {
          resetsAt: "2026-10-28T14:00:00.000Z",
        },
      },
    });
    expect(
      v.is(
        chatLocalRunLimitSchema,
        known?.metadata?.[CHAT_LOCAL_RUN_LIMIT_METADATA_KEY],
      ),
    ).toBe(true);
    const unknown = await limited(null);
    expect(
      unknown?.metadata?.[CHAT_LOCAL_RUN_LIMIT_METADATA_KEY],
    ).toBeUndefined();
  });

  test("a finished turn reports the context the harness measured, and only a measured one", async () => {
    const finished = async (context: HarnessUsage["context"]) =>
      (
        await localChunks([
          {
            type: "turn.completed",
            usage: {
              inputTokens: 120,
              cachedInputTokens: 20,
              outputTokens: 30,
              reasoningOutputTokens: 0,
              context,
            },
            boundary: null,
          },
        ])
      ).findLast((chunk) => chunk.type === EventType.RUN_FINISHED);
    const measured = await finished({ usedTokens: 150, windowTokens: 258_400 });
    const reported = measured?.metadata?.[CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY];
    expect(reported).toEqual({ usedTokens: 150, windowTokens: 258_400 });
    expect(v.is(chatLocalRunContextSchema, reported)).toBe(true);
    // Billing usage still rides the chunk as the cloud engine's does.
    expect(measured?.usage).toBeDefined();
    const unmeasured = await finished(null);
    expect(
      unmeasured?.metadata?.[CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY],
    ).toBeUndefined();
  });

  test("a stream that ends without a terminal event fails as a protocol violation", async () => {
    const chunks = await localChunks([
      { type: "tool.started", toolCall: commandCall },
    ]);
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_ERROR,
      code: AI_FAILURE_CODES.local_runner_failed,
    });
  });
});

describe("approval messages", () => {
  const request = (
    overrides: Partial<HarnessApprovalRequest>,
  ): HarnessApprovalRequest => ({
    requestId: "request-1",
    kind: "command",
    toolCall: { id: "call-1", name: "command_execution", input: {} },
    paths: [],
    fields: [],
    grants: [],
    lasting: null,
    toolNamedBy: "harness",
    reason: "Lists the folder",
    options: [],
    ...overrides,
  });

  test("a request spells out what does not draw in every text it carries", async () => {
    const hidden = "a\u202Eb";
    const chunks = await localChunks([
      {
        type: "approval.requested",
        request: request({
          kind: "tool",
          toolCall: {
            id: "call-1",
            name: `mcp__files__${hidden}`,
            input: { [hidden]: [hidden, { to: hidden }] },
          },
          paths: [{ type: "unplaced", path: hidden }],
          fields: [
            { type: "value", name: hidden, value: hidden, shows: "whole" },
            {
              type: "change",
              kind: "add",
              path: { type: "unplaced", path: hidden },
              movedTo: null,
              content: hidden,
            },
          ],
          grants: [{ type: "rule", by: "approve_for_session", name: hidden }],
          lasting: null,
          toolNamedBy: "harness",
          reason: hidden,
        }),
      },
    ]);
    const asked = JSON.stringify(
      chunks.flatMap((chunk) =>
        chunk.type === EventType.RUN_FINISHED &&
        chunk.outcome?.type === "interrupt"
          ? chunk.outcome.interrupts
          : [],
      ),
    );
    expect(asked).toContain(JSON.stringify(String.raw`a\u{202e}b`));
    expect(asked).not.toContain("\u202E");
  });

  test("a command approval names the command, not the harness's summary", () => {
    expect(
      approvalMessage(
        request({
          toolCall: {
            id: "call-1",
            name: "command_execution",
            input: { command: "rm -rf build" },
          },
        }),
      ),
    ).toBe("rm -rf build");
  });

  test("other approvals and a command without its text keep the reason", () => {
    expect(approvalMessage(request({ kind: "file_change" }))).toBe(
      "Lists the folder",
    );
    expect(
      approvalMessage(
        request({
          toolCall: {
            id: "call-1",
            name: "command_execution",
            input: { command: "  " },
          },
        }),
      ),
    ).toBe("Lists the folder");
  });

  test("an approval without a reason names its tool", () => {
    expect(approvalMessage(request({ kind: "tool", reason: " " }))).toBe(
      "Approval required to run command_execution",
    );
  });
});

/** A normalised chunk that names the model it was written by. */
const NAMES_MODEL = v.object({
  metadata: v.object({ tanstack: v.object({ model: v.string() }) }),
});

describe("chunk stream invariants", () => {
  const toolCall = fc
    .constantFrom("a", "b", "c")
    .map((id): HarnessToolCall => ({
      id: `call-${id}`,
      name: "command_execution",
      input: { command: id },
    }));
  const event: fc.Arbitrary<HarnessEvent> = fc.oneof(
    fc.constant<HarnessEvent>({
      type: "session.started",
      sessionId: harnessSessionId("native"),
      continuation: { type: "fresh" },
    }),
    fc
      .tuple(fc.constantFrom("m1", "m2"), fc.string())
      .map(([messageId, delta]) => ({
        type: "text.delta" as const,
        messageId,
        delta,
      })),
    fc
      .tuple(fc.constantFrom("m1", "m2"), fc.string())
      .map(([messageId, text]) => ({
        type: "text.completed" as const,
        messageId,
        text,
      })),
    toolCall.map((call) => ({ type: "tool.started" as const, toolCall: call })),
    fc.tuple(toolCall, fc.boolean()).map(([call, failed]) => ({
      type: "tool.completed" as const,
      toolCall: call,
      result: {
        content: "{}",
        status: failed ? ("failed" as const) : ("succeeded" as const),
      },
    })),
    toolCall.map((call) => ({
      type: "approval.requested" as const,
      request: {
        requestId: `approval-${call.id}`,
        kind: "command" as const,
        toolCall: call,
        paths: [],
        fields: [],
        grants: [],
        lasting: null,
        toolNamedBy: "harness" as const,
        reason: null,
        options: [{ id: "accept", decision: "approve" as const }],
      },
    })),
    toolCall.map((call) => ({
      type: "interaction.resolved" as const,
      requestId: `approval-${call.id}`,
    })),
    fc.constantFrom<HarnessEvent>(
      {
        type: "notice",
        notice: { kind: "retrying", attempt: 1, maxAttempts: 3 },
      },
      { type: "notice", notice: { kind: "config_warning" } },
      {
        type: "notice",
        notice: { kind: "capability_unavailable", capability: "browser" },
      },
    ),
    fc
      .constantFrom("gpt-rerouted", "claude-fallback")
      .map((model) => ({ type: "model.rerouted" as const, model })),
  );
  const terminal: fc.Arbitrary<HarnessEvent | null> = fc.oneof(
    fc.constant<HarnessEvent>({
      type: "turn.completed",
      usage: null,
      boundary: null,
    }),
    fc.constant<HarnessEvent>({ type: "turn.interrupted" }),
    fc.constant<HarnessEvent>({
      type: "turn.failed",
      failure: { type: "protocol_violation", message: "x" },
    }),
    fc.constant(null),
  );

  test("every chunk names the model the turn ran on when it was written", async () => {
    await assertProperty(
      "every chunk names the model the turn ran on when it was written",
      fc.property(
        fc.array(event, { maxLength: 25 }),
        terminal,
        async (body, end) => {
          const events = end === null ? body : [...body, end];
          // The model each chunk should name: the one asked for until a
          // reroute, then the newest reroute's, as of the event it came from.
          let ranOn = MODEL;
          let terminalNamed = 0;
          async function* tracked() {
            for (const item of events) {
              if (item.type === "model.rerouted") {
                ranOn = item.model;
              }
              yield item;
            }
          }
          for await (const chunk of harnessEventsToChunks(tracked(), {
            harness: "codex",
            model: MODEL,
            runId: RUN_ID,
            threadId: THREAD_ID,
            workspaceDir: WORKSPACE_DIR,
            generateId: counter(),
            now: () => 0,
          })) {
            // The normaliser keeps the model under `metadata.tanstack`, on
            // the chunks that carry it.
            const named = v.safeParse(NAMES_MODEL, chunk);
            if (named.success) {
              expect(named.output.metadata.tanstack.model).toBe(ranOn);
            }
            if (
              chunk.type === EventType.RUN_FINISHED ||
              chunk.type === EventType.RUN_ERROR
            ) {
              expect(named.success).toBe(true);
              terminalNamed += 1;
            }
            // A finish, a pause's included, tells the answer both models.
            if (chunk.type === EventType.RUN_FINISHED) {
              expect(
                chunk.metadata?.[CHAT_LOCAL_RUN_MODEL_METADATA_KEY],
              ).toEqual({ requested: MODEL, ran: ranOn });
            }
          }
          expect(terminalNamed).toBeGreaterThan(0);
        },
      ),
    );
  });

  test("runs alternate, every tool call is paired and exactly one terminal chunk ends the stream", async () => {
    await assertProperty(
      "runs alternate, every tool call is paired and exactly one terminal chunk ends the stream",
      fc.property(
        fc.array(event, { maxLength: 25 }),
        terminal,
        fc.array(event, { maxLength: 3 }),
        async (body, end, trailing) => {
          const chunks = await localChunks(
            end === null ? body : [...body, end, ...trailing],
          );
          let open = false;
          const started = new Set<string>();
          const results = new Map<string, number>();
          const runIds = new Set<string>();
          for (const [index, chunk] of chunks.entries()) {
            if (chunk.type === EventType.RUN_STARTED) {
              expect(open).toBe(false);
              expect(runIds.has(chunk.runId)).toBe(false);
              runIds.add(chunk.runId);
              open = true;
            } else if (
              chunk.type === EventType.RUN_FINISHED ||
              chunk.type === EventType.RUN_ERROR
            ) {
              expect(open).toBe(true);
              open = false;
              const interrupts =
                chunk.type === EventType.RUN_FINISHED &&
                chunk.outcome?.type === "interrupt"
                  ? chunk.outcome.interrupts
                  : null;
              expect(index === chunks.length - 1).toBe(interrupts === null);
              for (const interrupt of interrupts ?? []) {
                expect(started.has(String(interrupt.toolCallId))).toBe(true);
              }
            } else if (chunk.type === EventType.TOOL_CALL_START) {
              expect(open).toBe(true);
              expect(started.has(chunk.toolCallId)).toBe(false);
              started.add(chunk.toolCallId);
            } else if (chunk.type === EventType.TOOL_CALL_RESULT) {
              expect(open).toBe(true);
              expect(started.has(chunk.toolCallId)).toBe(true);
              results.set(
                chunk.toolCallId,
                (results.get(chunk.toolCallId) ?? 0) + 1,
              );
            } else {
              // Every other chunk belongs inside an open run.
              expect(open).toBe(true);
            }
          }
          expect(open).toBe(false);
          for (const id of started) {
            expect(results.get(id)).toBe(1);
          }
        },
      ),
    );
  });

  test("every request a turn announces is closed once, before the turn's end, and none outlives it", async () => {
    await assertProperty(
      "every request a turn announces is closed once, before the turn's end, and none outlives it",
      fc.property(
        fc.array(event, { maxLength: 25 }),
        terminal,
        fc.array(event, { maxLength: 3 }),
        async (body, end, trailing) => {
          const chunks = await localChunks(
            end === null ? body : [...body, end, ...trailing],
          );
          // Open from its ask until its one end, which comes before the
          // turn's own end.
          const open = new Set<string>();
          const terminalAt = chunks.length - 1;
          for (const [index, chunk] of chunks.entries()) {
            if (
              chunk.type === EventType.RUN_FINISHED &&
              chunk.outcome?.type === "interrupt"
            ) {
              for (const interrupt of chunk.outcome.interrupts) {
                open.add(interrupt.id);
              }
            }
            const report = requestReportOf(chunk);
            if (report !== null) {
              expect(index).toBeLessThan(terminalAt);
              expect(open.has(report.requestId)).toBe(true);
              open.delete(report.requestId);
            }
          }
          expect([...open]).toEqual([]);
        },
      ),
    );
  });

  test("notices are reported once per change, each reads as the chat keeps it, and no retry is left under way at the turn's end", async () => {
    await assertProperty(
      "notices are reported once per change, each reads as the chat keeps it, and no retry is left under way at the turn's end",
      fc.property(
        fc.array(event, { maxLength: 25 }),
        terminal,
        async (body, end) => {
          const chunks = await localChunks(
            end === null ? body : [...body, end],
          );
          const reports = chunks.flatMap((chunk) => {
            const report = noticeReportOf(chunk);
            return report === null ? [] : [report];
          });
          expect(
            reports.filter(({ kind }) => kind === "config_warning").length,
          ).toBeLessThanOrEqual(1);
          expect(
            reports.filter(({ kind }) => kind === "capability_unavailable")
              .length,
          ).toBeLessThanOrEqual(1);
          const retries = reports.filter(({ kind }) => kind === "retrying");
          for (const [index, retry] of retries.entries()) {
            // A report changes the line it updates.
            expect(retry).not.toEqual(retries[index - 1]);
          }
          const last = retries.at(-1);
          if (last?.kind === "retrying") {
            // A stream that ends without a terminal event ends in a failure.
            expect(last.status).not.toBe("retrying");
          }
        },
      ),
    );
  });
});

/** The notice a chunk reports, read as the chat keeps it. */
const noticeReportOf = (chunk: StreamChunk) =>
  chunk.type === EventType.CUSTOM && chunk.name === DESKTOP_RUNNER_NOTICE_EVENT
    ? v.parse(chatLocalRunNoticeSchema, chunk.value)
    : null;

describe("what the run says about itself", () => {
  const started: HarnessEvent = {
    type: "session.started",
    sessionId: harnessSessionId("native-notices"),
    continuation: { type: "fresh" },
  };
  const retry = (attempt: number): HarnessEvent => ({
    type: "notice",
    notice: { kind: "retrying", attempt, maxAttempts: 5 },
  });
  const warning: HarnessEvent = {
    type: "notice",
    notice: { kind: "config_warning" },
  };
  const reports = async (events: readonly HarnessEvent[]) =>
    (await localChunks(events)).flatMap((chunk) => {
      const report = noticeReportOf(chunk);
      return report === null ? [] : [report];
    });

  test("a retry updates one line and reads as recovered once the model answers", async () => {
    expect(
      await reports([
        started,
        retry(1),
        retry(2),
        retry(2),
        { type: "text.delta", messageId: "m-1", delta: "Back." },
        { type: "text.completed", messageId: "m-1", text: "Back." },
        { type: "turn.completed", usage: null, boundary: null },
      ]),
    ).toEqual([
      { kind: "retrying", status: "retrying", attempt: 1, maxAttempts: 5 },
      { kind: "retrying", status: "retrying", attempt: 2, maxAttempts: 5 },
      { kind: "retrying", status: "recovered", attempt: 2, maxAttempts: 5 },
    ]);
  });

  test("a turn that ends still retrying settles the retry as ended", async () => {
    const endings: HarnessEvent[] = [
      { type: "turn.interrupted" },
      {
        type: "turn.failed",
        failure: { type: "retry_stalled", message: "stalled" },
      },
    ];
    for (const ending of endings) {
      expect((await reports([started, retry(1), ending])).at(-1)).toEqual({
        kind: "retrying",
        status: "ended",
        attempt: 1,
        maxAttempts: 5,
      });
    }
    // A stream cut off without its end fails, and ends the retry with it.
    expect((await reports([started, retry(3)])).at(-1)).toMatchObject({
      status: "ended",
    });
  });

  test("a silence is reported as it is said, each time, and settles no retry", async () => {
    const silence = (status: "silent" | "over"): HarnessEvent => ({
      type: "notice",
      notice: { kind: "silent", status },
    });
    const chunks = await localChunks([
      started,
      retry(1),
      silence("silent"),
      silence("over"),
      silence("silent"),
      { type: "turn.interrupted" },
    ]);
    const notices = chunks.flatMap((chunk): unknown[] =>
      chunk.type === EventType.CUSTOM &&
      chunk.name === DESKTOP_RUNNER_NOTICE_EVENT
        ? [chunk.value]
        : [],
    );
    expect(notices).toEqual([
      { kind: "retrying", status: "retrying", attempt: 1, maxAttempts: 5 },
      { kind: "silent", status: "silent" },
      { kind: "silent", status: "over" },
      { kind: "silent", status: "silent" },
      { kind: "retrying", status: "ended", attempt: 1, maxAttempts: 5 },
    ]);
  });

  test("a config warning is said once per run, and a missing capability once", async () => {
    const browser: HarnessEvent = {
      type: "notice",
      notice: { kind: "capability_unavailable", capability: "browser" },
    };
    expect(
      await reports([
        started,
        warning,
        browser,
        warning,
        browser,
        { type: "turn.completed", usage: null, boundary: null },
      ]),
    ).toEqual([
      { kind: "config_warning" },
      { kind: "capability_unavailable", capability: "browser" },
    ]);
  });

  test("an agent's own notice is its own line beside a config warning, said once", async () => {
    const agentNotice: HarnessEvent = {
      type: "notice",
      notice: { kind: "agent_notice" },
    };
    expect(
      await reports([
        started,
        agentNotice,
        warning,
        agentNotice,
        { type: "turn.completed", usage: null, boundary: null },
      ]),
    ).toEqual([{ kind: "agent_notice" }, { kind: "config_warning" }]);
  });

  test("a count the chat cannot show is reported without it", async () => {
    expect(
      await reports([
        started,
        {
          type: "notice",
          notice: { kind: "retrying", attempt: 0, maxAttempts: 2.5 },
        },
        { type: "turn.completed", usage: null, boundary: null },
      ]),
    ).toEqual([
      {
        kind: "retrying",
        status: "retrying",
        attempt: null,
        maxAttempts: null,
      },
      {
        kind: "retrying",
        status: "recovered",
        attempt: null,
        maxAttempts: null,
      },
    ]);
  });

  test("a notice leaves the stored answer's parts as they were", async () => {
    const answer: HarnessEvent[] = [
      { type: "text.completed", messageId: "m-1", text: "Done." },
      { type: "turn.completed", usage: null, boundary: null },
    ];
    expect(
      storedParts(
        fold(await localChunks([started, retry(1), warning, ...answer])),
      ),
    ).toEqual(storedParts(fold(await localChunks([started, ...answer]))));
  });
});

/** The request end a chunk reports, if that is what it is. */
const requestReportOf = (chunk: StreamChunk) =>
  chunk.type === EventType.CUSTOM && chunk.name === DESKTOP_RUNNER_REQUEST_EVENT
    ? v.parse(
        v.looseObject({ requestId: v.string(), status: v.string() }),
        chunk.value,
      )
    : null;

describe("a request the run asks the member", () => {
  const stepCall = {
    id: "call-step",
    name: "command_execution",
    input: { command: "rm draft.md" },
  } as const satisfies HarnessToolCall;
  const asked: HarnessEvent = {
    type: "approval.requested",
    request: {
      requestId: "request-1",
      kind: "command",
      toolCall: stepCall,
      paths: [],
      fields: [],
      grants: [],
      lasting: null,
      toolNamedBy: "harness",
      reason: null,
      options: [
        { id: "accept", decision: "approve" },
        { id: "decline", decision: "deny" },
      ],
    },
  };
  const started: HarnessEvent = {
    type: "session.started",
    sessionId: harnessSessionId("native-requests"),
    continuation: { type: "fresh" },
  };
  const reports = async (events: readonly HarnessEvent[]) =>
    (await localChunks(events)).flatMap((chunk) => {
      const report = requestReportOf(chunk);
      return report === null ? [] : [report];
    });

  test("closes as its harness says: answered, stopped or withdrawn", async () => {
    const closings = [
      [undefined, { status: "resolved" }],
      ["answered", { status: "resolved" }],
      ["stopped", { status: "cancelled" }],
      ["withdrawn", { status: "expired", expiry: "withdrawn" }],
    ] as const;
    for (const [closed, report] of closings) {
      expect(
        await reports([
          started,
          asked,
          {
            type: "interaction.resolved",
            requestId: "request-1",
            ...(closed === undefined ? {} : { closed }),
          },
          { type: "turn.completed", usage: null, boundary: null },
        ]),
      ).toEqual([{ requestId: "request-1", ...report }]);
    }
  });

  test("still open at the turn's end, it closes by how the turn ended, and the run's work after it is kept", async () => {
    const otherCall = {
      id: "call-read",
      name: "command_execution",
      input: { command: "cat notes.md" },
    } as const satisfies HarnessToolCall;
    const ends = [
      [
        { type: "turn.completed", usage: null, boundary: null },
        { status: "expired", expiry: "run_finished" },
      ],
      [{ type: "turn.interrupted" }, { status: "cancelled" }],
      [
        {
          type: "turn.failed",
          failure: {
            type: "harness_exited",
            message: "x",
            exitCode: 1,
            signal: null,
          },
        },
        { status: "expired", expiry: "run_failed" },
      ],
    ] as const;
    for (const [end, report] of ends) {
      const chunks = await localChunks([
        started,
        asked,
        // The harness goes on while the request waits.
        { type: "tool.started", toolCall: otherCall },
        {
          type: "tool.completed",
          toolCall: otherCall,
          result: { content: "{}", status: "succeeded" },
        },
        { type: "text.completed", messageId: "m-1", text: "Final answer." },
        end,
        // Settled after the turn's end, as a browser step's question is.
        { type: "interaction.resolved", requestId: "request-1" },
      ]);
      expect(
        chunks.flatMap((chunk) => {
          const closed = requestReportOf(chunk);
          return closed === null ? [] : [closed];
        }),
      ).toEqual([{ requestId: "request-1", ...report }]);
      const kept = fold(chunks).flatMap(({ parts }) => parts);
      expect(kept).toContainEqual(
        expect.objectContaining({ type: "text", content: "Final answer." }),
      );
      expect(kept).toContainEqual(
        expect.objectContaining({
          type: "tool-result",
          toolCallId: otherCall.id,
        }),
      );
    }
  });

  test("a request answered once is not closed again by the turn's end", async () => {
    expect(
      await reports([
        started,
        asked,
        { type: "interaction.resolved", requestId: "request-1" },
        { type: "interaction.resolved", requestId: "request-1" },
        { type: "turn.completed", usage: null, boundary: null },
      ]),
    ).toEqual([{ requestId: "request-1", status: "resolved" }]);
  });
});
