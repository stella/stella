import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  type ChatAgentPermissionLimit,
  runAgentPermissionsOf,
} from "@stll/api-contract/chat-agent-permissions";
import { createDetached } from "@stll/errors";
import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import { type HarnessRunPolicy, webSearchStandingPermission } from "../adapter";
import {
  harnessBoundary,
  type HarnessEvent,
  harnessSessionId,
} from "../events";
import { HARNESS_TOOL_NAMES } from "../tool-parts";
import type { Detached } from "../turn-lifecycle";
import { signInEndingNotice } from "./errors";
import {
  AssistantMessageSchema,
  ContentBlockSchema,
  ToolResultBlockSchema,
  UserMessageSchema,
} from "./protocol";
import { ClaudeCodeTurnSession, ClaudeTextRestated } from "./turn";

const SUBAGENT_CALL = "call-agent";
/** Text only a subagent wrote, thought or was returned. */
const PRIVATE_TEXT = "Clause 4 caps arrears at 4,200.";

const callId = fc.constantFrom("use-1", "use-2", "use-3");

const assistantBlock = fc.oneof(
  fc.constant({ type: "text", text: PRIVATE_TEXT }),
  fc.constant({ type: "thinking", thinking: PRIVATE_TEXT }),
  fc.record({
    type: fc.constant("tool_use"),
    id: callId,
    name: fc.constant("Read"),
    input: fc.constant({ file_path: "/workspace/drafts/lease.md" }),
  }),
  // A tool call of another shape than the pinned protocol's.
  fc.record(
    {
      type: fc.constant("tool_use"),
      id: fc.jsonValue(),
      name: fc.jsonValue(),
      input: fc.jsonValue(),
    },
    { requiredKeys: ["type"] },
  ),
);

const userBlock = fc.oneof(
  fc.constant({ type: "text", text: PRIVATE_TEXT }),
  fc.record({
    type: fc.constant("tool_result"),
    tool_use_id: callId,
    content: fc.constant(PRIVATE_TEXT),
  }),
  fc.record(
    {
      type: fc.constant("tool_result"),
      tool_use_id: fc.jsonValue(),
      content: fc.jsonValue(),
      is_error: fc.jsonValue(),
    },
    { requiredKeys: ["type"] },
  ),
);

/** A message of a subagent: well-formed, or of any other shape. */
const subagentMessage = fc
  .oneof(
    fc.record({
      type: fc.constant("assistant"),
      message: fc.oneof(
        fc.record({
          id: fc.constant("msg-sub"),
          content: fc.array(assistantBlock, { maxLength: 4 }),
        }),
        fc.jsonValue(),
      ),
    }),
    fc.record({
      type: fc.constant("user"),
      message: fc.oneof(
        fc.record({ content: fc.array(userBlock, { maxLength: 4 }) }),
        fc.record({ content: fc.constant(PRIVATE_TEXT) }),
        fc.jsonValue(),
      ),
    }),
    fc.record({ type: fc.constant("stream_event"), event: fc.jsonValue() }),
  )
  .map((message) => ({ ...message, parent_tool_use_id: SUBAGENT_CALL }));

/**
 * The parts of a subagent's message the adapter cannot read, by kind, in the
 * order it meets them: the message itself, or each tool call or result in it.
 */
const unreadableIn = (message: { type: string }): string[] => {
  if (message.type === "assistant") {
    const parsed = v.safeParse(AssistantMessageSchema, message);
    return parsed.success
      ? parsed.output.message.content
          .filter(
            (block) =>
              block.type === "tool_use" && !v.is(ContentBlockSchema, block),
          )
          .map(({ type }) => type)
      : ["assistant"];
  }
  if (message.type === "user") {
    const parsed = v.safeParse(UserMessageSchema, message);
    if (!parsed.success) {
      return ["user"];
    }
    const { content } = parsed.output.message;
    return typeof content === "string"
      ? []
      : content
          .filter(
            (block) =>
              block.type === "tool_result" &&
              !v.is(ToolResultBlockSchema, block),
          )
          .map(({ type }) => type);
  }
  return [];
};

/** A message the CLI writes: its type, and whatever else it carries. */
type CliMessage = { type: string } & Readonly<Record<string, unknown>>;

const SUCCESS: CliMessage = {
  type: "result",
  subtype: "success",
  is_error: false,
};
/** The uuid the turn's prompt went to the CLI with. */
const PROMPT_UUID = "prompt-uuid";

/** The uuid stella's context for the prompt went to the CLI with. */
const CONTEXT_UUID = "context-uuid";
/** The `--plugin-dir` a turn with skills passed. */
const SKILL_PLUGIN_DIR = "/config/stella-skill-plugins/turn-1";

/**
 * A turn of the adapter fed `messages`, then `last`: what it emits. With
 * `context`, the turn wrote stella's context ahead of its prompt;
 * `skillPluginDir` is the plugin its skills travel in, if it has any.
 */
const eventsOf = async (
  messages: readonly CliMessage[],
  last: CliMessage = SUCCESS,
  {
    context = false,
    detached = () => undefined,
    skillPluginDir = null,
  }: {
    context?: boolean;
    detached?: Detached;
    skillPluginDir?: string | null;
  } = {},
): Promise<HarnessEvent[]> => {
  const session = new ClaudeCodeTurnSession({
    workspaceDir: "/tmp/chat",
    gracePeriodMs: 10,
    detached,
    stellaServer: "stella",
    sandboxNetworkHosts: new Set<string>(),
    network: "open",
    skillPluginDir,
    approvedPlanMode: null,
    background: {
      keep: async () => await Promise.resolve(null),
      stopBackground: async () => {
        await Promise.resolve();
      },
    },
  });
  session.begin({
    sessionId: harnessSessionId("session-1"),
    continuation: { type: "fresh" },
    unavailable: [],
    unaskedStellaTools: new Set(),
  });
  if (context) {
    session.contextWritten(CONTEXT_UUID);
  }
  session.promptWritten(PROMPT_UUID);
  for (const message of messages) {
    session.handlers.message(message.type, message);
  }
  session.handlers.message(last.type, last);
  const events: HarnessEvent[] = [];
  for await (const event of session.turn().events) {
    events.push(event);
  }
  return events;
};

test("a successful result carrying only an iteration notice fails the turn", async () => {
  const events = await eventsOf([], {
    ...SUCCESS,
    result: "Iteration limit reached.",
  });
  expect(events.at(-1)).toMatchObject({
    type: "turn.failed",
    failure: { type: "provider_error" },
  });
});

describe("a Claude Code subagent's messages", () => {
  test("a subagent's message of any shape adds steps of the subagent or unsupported ones, never its text, and the turn completes", async () => {
    await assertProperty(
      "a subagent's message of any shape adds steps of the subagent or unsupported ones, never its text, and the turn completes",
      fc.property(
        fc.array(subagentMessage, { maxLength: 6 }),
        async (messages) => {
          const events = await eventsOf(messages);
          expect(events.map(({ type }) => type)).not.toContain("turn.failed");
          expect(events.at(-1)).toEqual({
            type: "turn.completed",
            usage: null,
            boundary: null,
          });
          // Exactly what the adapter cannot read is shown as unsupported, as
          // a step of the subagent; none is dropped.
          expect(
            events.flatMap((event) =>
              event.type === "tool.completed" &&
              event.toolCall.name === HARNESS_TOOL_NAMES.unsupportedItem
                ? [
                    {
                      input: event.toolCall.input,
                      parentCallId: event.toolCall.parentCallId,
                    },
                  ]
                : [],
            ),
          ).toEqual(
            messages.flatMap(unreadableIn).map((itemType) => ({
              input: { itemType },
              parentCallId: SUBAGENT_CALL,
            })),
          );
          // Every step is the subagent's, and nothing it wrote, thought or
          // was returned is the turn's.
          for (const event of events) {
            if (event.type === "tool.started") {
              expect(event.toolCall.parentCallId).toBe(SUBAGENT_CALL);
            }
          }
          expect(JSON.stringify(events)).not.toContain(PRIVATE_TEXT);
        },
      ),
    );
  });

  test("a main-thread message that cannot be read still ends the turn", async () => {
    const events = await eventsOf([{ type: "assistant" }]);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "protocol_violation" },
    });
  });
});

describe("the text of a Claude Code response", () => {
  const stream = (event: { type: string } & Record<string, unknown>) => ({
    type: "stream_event",
    event,
    parent_tool_use_id: null,
  });
  const opened = (index: number, type: "text" | "thinking") =>
    stream({
      type: "content_block_start",
      index,
      content_block: { type, [type]: "" },
    });
  const streamed = (index: number, text: string) =>
    stream({
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text },
    });
  const reported = (
    responseId: string,
    block: { type: string } & Record<string, unknown>,
  ): CliMessage => ({
    type: "assistant",
    message: { id: responseId, content: [block] },
    parent_tool_use_id: null,
  });
  const started = (responseId: string) =>
    stream({ type: "message_start", message: { id: responseId } });
  const STOPPED = stream({ type: "message_stop" });

  /** The turn's messages, each with its deltas and how often it ended. */
  const messagesOf = (events: readonly HarnessEvent[]) => {
    const messages = new Map<string, { written: string; ended: string[] }>();
    for (const event of events) {
      if (event.type !== "text.delta" && event.type !== "text.completed") {
        continue;
      }
      const message = messages.get(event.messageId) ?? {
        written: "",
        ended: [],
      };
      if (event.type === "text.delta") {
        message.written += event.delta;
      } else {
        message.ended.push(event.text);
      }
      messages.set(event.messageId, message);
    }
    return [...messages.values()];
  };

  test("a block reported after its response stopped is still one message", async () => {
    const events = await eventsOf([
      started("msg-1"),
      opened(0, "text"),
      streamed(0, "The second"),
      STOPPED,
      reported("msg-1", { type: "text", text: "The second goes on." }),
    ]);
    expect(messagesOf(events)).toEqual([
      { written: "The second goes on.", ended: ["The second goes on."] },
    ]);
  });

  test("a block reported in other words keeps the streamed ones, and the run's log says so", async () => {
    const logged: string[] = [];
    const events = await eventsOf(
      [
        started("msg-1"),
        opened(0, "text"),
        streamed(0, "The lease ends."),
        reported("msg-1", { type: "text", text: "The term ends." }),
        STOPPED,
      ],
      SUCCESS,
      {
        detached: createDetached((error, context) => {
          logged.push(
            `${context}: ${ClaudeTextRestated.is(error) ? error.message : "?"}`,
          );
        }),
      },
    );
    expect(messagesOf(events)).toEqual([
      { written: "The lease ends.", ended: ["The lease ends."] },
    ]);
    expect(logged).toEqual([
      "claude-turn.completeText: The harness restated a text with other words.",
    ]);
  });

  test("a response reported without a stream ends its message before the next one goes on", async () => {
    const events = await eventsOf([
      reported("msg-1", { type: "text", text: "First." }),
      reported("msg-2", { type: "thinking", thinking: "The annex." }),
    ]);
    expect(
      events.flatMap(({ type }) =>
        type === "text.completed" || type === "reasoning.completed"
          ? [type]
          : [],
      ),
    ).toEqual(["text.completed", "reasoning.completed"]);
  });

  test("a late report of an earlier response leaves the message of one without a stream open", async () => {
    const events = await eventsOf([
      started("msg-1"),
      opened(0, "text"),
      streamed(0, "First."),
      STOPPED,
      reported("msg-2", { type: "text", text: "The lease " }),
      reported("msg-1", { type: "text", text: "First." }),
      reported("msg-2", { type: "text", text: "ends in 2027." }),
    ]);
    expect(messagesOf(events)).toEqual([
      { written: "First.", ended: ["First."] },
      {
        written: "The lease ends in 2027.",
        ended: ["The lease ends in 2027."],
      },
    ]);
  });

  test.each([
    {
      late: "thought",
      blocks: [opened(0, "text"), streamed(0, "First."), opened(1, "thinking")],
      frames: [
        streamed(0, "The lease "),
        reported("msg-1", { type: "text", text: "First." }),
        reported("msg-1", { type: "thinking", thinking: "The annex." }),
        streamed(0, "ends in 2027."),
        STOPPED,
      ],
    },
    {
      late: "text",
      blocks: [opened(0, "text"), streamed(0, "First.")],
      frames: [
        streamed(0, "The lease "),
        STOPPED,
        reported("msg-1", { type: "text", text: "First." }),
      ],
    },
  ])(
    "a $late reported while the next response is written leaves that one's message open",
    async ({ blocks, frames }) => {
      const events = await eventsOf([
        started("msg-1"),
        ...blocks,
        STOPPED,
        started("msg-2"),
        opened(0, "text"),
        ...frames,
        reported("msg-2", { type: "text", text: "The lease ends in 2027." }),
      ]);
      expect(messagesOf(events)).toEqual([
        { written: "First.", ended: ["First."] },
        {
          written: "The lease ends in 2027.",
          ended: ["The lease ends in 2027."],
        },
      ]);
    },
  );

  /** A block of a response, reported `late` messages after it was written. */
  const blockArb = fc.record({
    type: fc.constantFrom(
      "text" as const,
      "text" as const,
      "thinking" as const,
    ),
    /** The words of a text, and how many of them the CLI streamed. */
    words: fc.integer({ min: 1, max: 3 }),
    streams: fc.nat({ max: 3 }),
    late: fc.oneof(
      { weight: 3, arbitrary: fc.constant(0) },
      { weight: 3, arbitrary: fc.nat({ max: 10 }) },
    ),
  });

  const responseArb = fc.record({
    /** The CLI streams a response and reports it, or only reports it. */
    comes: fc.constantFrom("streamed" as const, "reported" as const),
    blocks: fc.array(blockArb, { minLength: 1, maxLength: 4 }),
  });

  // Text blocks with nothing of their response in between are one passage.
  // What is written of a passage in a row is one message, however late the
  // CLI reports a block: only words of another passage part it, and the start
  // of a new response, if the passage's own came without a stream.
  test("a response's text is one message for each passage", async () => {
    await assertProperty(
      "a response's text is one message for each passage",
      fc.property(
        fc.array(responseArb, { minLength: 1, maxLength: 4 }),
        async (responses) => {
          const frames: CliMessage[] = [];
          const messages: {
            comes: "streamed" | "reported";
            /** `null` once nothing more can be of the message. */
            passage: string | null;
            text: string;
          }[] = [];
          type Source = {
            comes: "streamed" | "reported";
            responseId: string;
            passage: string;
          };
          const writes = ({ comes, passage }: Source, text: string) => {
            const last = messages.at(-1);
            if (last?.passage === passage) {
              last.text += text;
            } else if (text !== "") {
              messages.push({ comes, passage, text });
            }
          };
          const known = new Set<string>();
          const hears = (responseId: string) => {
            const last = messages.at(-1);
            if (!known.has(responseId) && last?.comes === "reported") {
              last.passage = null;
            }
            known.add(responseId);
          };
          const waiting: {
            due: number;
            report: CliMessage;
            source: Source;
            /** The words only the report brings. */
            rest: string;
          }[] = [];
          /** A report waits for those before it of the same response. */
          const deliver = (until: number) => {
            const at = waiting.findIndex(
              ({ due, source: { responseId } }, index) =>
                due <= until &&
                !waiting
                  .slice(0, index)
                  .some(({ source }) => source.responseId === responseId),
            );
            const next = waiting.at(at);
            if (at === -1 || next === undefined) {
              return;
            }
            waiting.splice(at, 1);
            frames.push(next.report);
            hears(next.source.responseId);
            writes(next.source, next.rest);
            deliver(until);
          };
          const send = (frame: CliMessage) => {
            frames.push(frame);
            deliver(frames.length);
          };
          for (const [at, { blocks, comes }] of responses.entries()) {
            const responseId = `msg-${String(at)}`;
            const streams = comes === "streamed";
            let passage = responseId;
            if (streams) {
              hears(responseId);
              send(started(responseId));
            }
            for (const [index, block] of blocks.entries()) {
              const name = `${responseId}-${String(index)}`;
              const words =
                block.type === "text"
                  ? Array.from(
                      { length: block.words },
                      (_, word) => `${name}-${String(word)}. `,
                    )
                  : [];
              if (block.type === "thinking") {
                passage = name;
              }
              const source = { comes, passage, responseId };
              const live = streams ? words.slice(0, block.streams) : [];
              if (streams) {
                send(opened(index, block.type));
              }
              for (const word of live) {
                writes(source, word);
                send(streamed(index, word));
              }
              waiting.push({
                due: frames.length + block.late,
                report: reported(responseId, {
                  type: block.type,
                  [block.type]: block.type === "text" ? words.join("") : name,
                }),
                source,
                rest: words.slice(live.length).join(""),
              });
              deliver(frames.length);
            }
            if (streams) {
              send(STOPPED);
            }
          }
          deliver(Number.POSITIVE_INFINITY);

          expect(messagesOf(await eventsOf(frames))).toEqual(
            messages.map(({ text }) => ({ written: text, ended: [text] })),
          );
        },
      ),
    );
  });
});

describe("the model a Claude Code turn ran on", () => {
  /** The notice the pinned CLI writes when it retries on its fallback model. */
  const fallbackNotice = (scope: "session" | "local" | null) => ({
    type: "system",
    subtype: "model_refusal_fallback",
    trigger: "refusal",
    direction: "retry",
    ...(scope === null ? {} : { scope }),
    original_model: "claude-asked",
    fallback_model: "claude-fallback",
    request_id: "request-1",
    content: "The model declined; retrying on the fallback model.",
    uuid: "00000000-0000-4000-8000-000000000001",
    session_id: "session-1",
  });
  const reroutes = async (scope: "session" | "local" | null) =>
    (await eventsOf([fallbackNotice(scope)])).filter(
      ({ type }) => type === "model.rerouted",
    );

  test("a fallback after a refusal names the fallback model, unless only a subagent fell back", async () => {
    expect(await reroutes("session")).toEqual([
      { type: "model.rerouted", model: "claude-fallback" },
    ]);
    // An older CLI leaves the scope out: the main thread fell back.
    expect(await reroutes(null)).toEqual([
      { type: "model.rerouted", model: "claude-fallback" },
    ]);
    expect(await reroutes("local")).toEqual([]);
  });
});

describe("calls the CLI takes back", () => {
  /** An assistant message at transcript entry `uuid` calling `ids`. */
  const calling = (uuid: string, ids: readonly string[], extra = {}) => ({
    type: "assistant",
    message: {
      id: `msg-${uuid}`,
      content: ids.map((id) => ({
        type: "tool_use",
        id,
        name: "Read",
        input: { file_path: "/workspace/drafts/lease.md" },
      })),
    },
    parent_tool_use_id: null,
    uuid,
    ...extra,
  });
  const completions = (events: readonly HarnessEvent[]) =>
    events.flatMap((event) =>
      event.type === "tool.completed"
        ? [{ id: event.toolCall.id, status: event.result.status }]
        : [],
    );

  test("a refused response's calls end as stopped once the fallback takes them back", async () => {
    const events = await eventsOf([
      calling("entry-1", ["use-1"]),
      {
        type: "system",
        subtype: "model_refusal_fallback",
        fallback_model: "claude-fallback",
        retracted_message_uuids: ["entry-1"],
      },
    ]);
    expect(completions(events)).toEqual([{ id: "use-1", status: "cancelled" }]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a retry closes the calls it supersedes, but not one it makes again", async () => {
    const events = await eventsOf([
      calling("entry-1", ["use-1", "use-2"]),
      calling("entry-2", ["use-2"], { supersedes: ["entry-1"] }),
      // Taken back once: a second notice names nothing left open.
      {
        type: "system",
        subtype: "model_refusal_fallback",
        fallback_model: "claude-fallback",
        retracted_message_uuids: ["entry-1"],
      },
    ]);
    expect(completions(events)).toEqual([{ id: "use-1", status: "cancelled" }]);
  });
});

describe("how a Claude Code result ends the turn", () => {
  test("ignores non-error <synthetic> assistant frames without overwriting the turn boundary, while still classifying error <synthetic> frames", async () => {
    const completed = await eventsOf([
      {
        type: "assistant",
        uuid: "entry-real",
        message: {
          id: "msg-real",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Real answer." }],
        },
      },
      {
        type: "assistant",
        uuid: "entry-synthetic",
        message: {
          id: "msg-synthetic",
          model: "<synthetic>",
          content: [{ type: "text", text: "No response requested." }],
        },
      },
    ]);
    expect(
      completed.flatMap((event) =>
        event.type === "text.completed" ? [event.text] : [],
      ),
    ).toEqual(["Real answer."]);
    expect(completed.at(-1)).toMatchObject({
      type: "turn.completed",
      boundary: harnessBoundary("entry-real"),
    });

    const message = "Invalid API key.";
    const failed = await eventsOf(
      [
        {
          type: "assistant",
          error: "authentication_failed",
          uuid: "entry-synthetic-error",
          message: {
            id: "msg-synthetic-error",
            model: "<synthetic>",
            content: [{ type: "text", text: message }],
          },
        },
      ],
      {
        type: "result",
        subtype: "success",
        is_error: true,
        result: message,
        api_error_status: 401,
      },
    );
    expect(failed.at(-1)).toEqual({
      type: "turn.failed",
      failure: { type: "auth_required", message },
    });
  });

  test.each([
    { status: 401, failure: { type: "auth_required" } },
    {
      status: 403,
      failure: { type: "provider_error", code: "authentication_failed" },
    },
  ])(
    "uses the HTTP status when the CLI reports an authentication error ($status)",
    async ({ status, failure }) => {
      const message = "Access to this service was refused.";
      const events = await eventsOf(
        [
          {
            type: "assistant",
            error: "authentication_failed",
            message: { id: "msg-refused", content: [] },
          },
        ],
        {
          type: "result",
          subtype: "success",
          is_error: true,
          result: message,
          api_error_status: status,
        },
      );
      expect(events.at(-1)).toEqual({
        type: "turn.failed",
        failure: { ...failure, message },
      });
    },
  );

  /** A 429 the CLI reports as a rate limit, with a rejected main window. */
  const rateLimited = async (extra: Readonly<Record<string, unknown>>) =>
    (
      await eventsOf(
        [
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              resetsAt: 1_893_456_000,
              rateLimitType: "five_hour",
            },
          },
          {
            type: "assistant",
            error: "rate_limit",
            message: { id: "msg-refused", content: [] },
          },
        ],
        {
          type: "result",
          subtype: "success",
          is_error: true,
          result: "The request was refused.",
          api_error_status: 429,
          ...extra,
        },
      )
    ).at(-1);

  test("a model the plan runs only on usage credits is unavailable, not a limit that resets", async () => {
    expect(
      await rateLimited({ api_error: "model_requires_usage_credits" }),
    ).toEqual({
      type: "turn.failed",
      failure: {
        type: "model_unavailable",
        message: "The request was refused.",
      },
    });
  });

  test.each([
    { tag: "no tag", extra: {} },
    { tag: "an unknown tag", extra: { api_error: "rate_limit" } },
    { tag: "a tag of another shape", extra: { api_error: { code: 1 } } },
  ])("a rate limit with $tag stays a limit that resets", async ({ extra }) => {
    expect(await rateLimited(extra)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "The request was refused.",
        resetsAt: "2030-01-01T00:00:00Z",
      },
    });
  });

  test("a success marked as an error that says to run /login needs a new sign-in", async () => {
    const result = "Not logged in · Please run /login";
    const events = await eventsOf([], {
      type: "result",
      subtype: "success",
      is_error: true,
      result,
    });
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: { type: "auth_required", message: result },
    });
  });

  test("a result of work the CLI started on its own does not end the turn; the turn's own result does", async () => {
    const events = await eventsOf(
      [
        {
          type: "result",
          subtype: "success",
          is_error: true,
          result: "A background task failed.",
          origin: { kind: "task-notification" },
          user_message_uuids: [],
        },
      ],
      { ...SUCCESS, origin: { kind: "human" } },
    );
    expect(events.map(({ type }) => type)).not.toContain("turn.failed");
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a cycle the CLI started that took in the turn's prompt is the turn's end", async () => {
    const events = await eventsOf([], {
      ...SUCCESS,
      origin: { kind: "task-notification" },
      user_message_uuids: [PROMPT_UUID],
    });
    expect(events.at(-1)?.type).toBe("turn.completed");
  });
});

describe("stella's context ahead of a Claude Code turn's prompt", () => {
  const ANSWER: CliMessage = {
    type: "assistant",
    message: {
      id: "msg-answer",
      content: [{ type: "text", text: "Both folders hold leases." }],
    },
    parent_tool_use_id: null,
  };
  const contextResult = (extra: Readonly<Record<string, unknown>>) => ({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    num_turns: 0,
    ...extra,
  });

  test("the result the CLI ends the context with is not the turn's end, however it names it", async () => {
    for (const named of [
      { user_message_uuids: [CONTEXT_UUID], user_message_uuid: CONTEXT_UUID },
      { user_message_uuid: CONTEXT_UUID },
      // A CLI that names no message: no model request, and a success.
      {},
    ]) {
      const events = await eventsOf(
        [contextResult(named), ANSWER],
        { ...SUCCESS, user_message_uuids: [PROMPT_UUID] },
        { context: true },
      );
      expect(events.map(({ type }) => type)).toEqual([
        "session.started",
        "text.delta",
        "text.completed",
        "turn.completed",
      ]);
    }
  });

  test("a result that answers the prompt ends the turn, context written or not", async () => {
    // A CLI that takes the context and the prompt in one turn.
    const merged = await eventsOf(
      [],
      { ...SUCCESS, user_message_uuids: [CONTEXT_UUID, PROMPT_UUID] },
      { context: true },
    );
    expect(merged.at(-1)?.type).toBe("turn.completed");
    // Without context, a result without uuids is the turn's, as before.
    const plain = await eventsOf([], contextResult({}));
    expect(plain.at(-1)?.type).toBe("turn.completed");
    // A failure that names nothing is never taken for the context's end.
    const failed = await eventsOf(
      [],
      contextResult({ subtype: "error_during_execution", is_error: true }),
      { context: true },
    );
    expect(failed.at(-1)?.type).toBe("turn.failed");
  });
});

describe("what a Claude Code session says about itself", () => {
  const init = (pluginErrors: unknown): CliMessage => ({
    type: "system",
    subtype: "init",
    session_id: "session-1",
    plugins: [],
    plugin_errors: pluginErrors,
  });
  const notices = (events: readonly HarnessEvent[]) =>
    events.filter(({ type }) => type === "notice");
  const SKILLS_UNAVAILABLE: HarnessEvent = {
    type: "notice",
    notice: { kind: "capability_unavailable", capability: "skills" },
  };

  test("a skill plugin that did not load, or loaded without its skills, is said once", async () => {
    const notLoaded = {
      plugin: "inline[0]",
      type: "path-not-found",
      message: "Plugin directory not found",
      path: SKILL_PLUGIN_DIR,
    };
    const partlyLoaded = {
      plugin: "local-skills@inline",
      type: "generic-error",
      message: "A skill failed to load",
    };
    for (const errors of [
      [notLoaded],
      [partlyLoaded],
      [notLoaded, partlyLoaded],
    ]) {
      const events = await eventsOf([init(errors), init(errors)], SUCCESS, {
        skillPluginDir: SKILL_PLUGIN_DIR,
      });
      expect(notices(events)).toEqual([SKILLS_UNAVAILABLE]);
      expect(events.at(-1)?.type).toBe("turn.completed");
    }
  });

  test("another plugin's error, a turn without skills or a start of another shape says nothing", async () => {
    const otherPlugin = {
      plugin: "inline[1]",
      type: "path-not-found",
      message: "Plugin directory not found",
      path: "/elsewhere/plugin",
    };
    const cases: [CliMessage, string | null][] = [
      [init([otherPlugin]), SKILL_PLUGIN_DIR],
      [init([{ ...otherPlugin, path: SKILL_PLUGIN_DIR }]), null],
      [init("not a list"), SKILL_PLUGIN_DIR],
      [init([{ plugin: 7, path: [] }]), SKILL_PLUGIN_DIR],
    ];
    for (const [message, dir] of cases) {
      const events = await eventsOf([message], SUCCESS, {
        skillPluginDir: dir,
      });
      expect(notices(events)).toEqual([]);
      expect(events.at(-1)?.type).toBe("turn.completed");
    }
  });

  test("a session the CLI could not save is no step of the turn", async () => {
    const events = await eventsOf([
      { type: "system", subtype: "session_writes_lost", session_id: "s" },
    ]);
    expect(
      events.filter(
        (event) =>
          event.type === "tool.completed" &&
          event.toolCall.name === HARNESS_TOOL_NAMES.unsupportedItem,
      ),
    ).toEqual([]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });
});

describe("a Claude Code sign-in that ends soon", () => {
  const NOW = Temporal.Instant.from("2026-12-08T09:00:00Z");
  const hoursFrom = (instant: Temporal.Instant, hours: number) =>
    instant.add({ hours }).toString();
  const signInNotices = (events: readonly HarnessEvent[]) =>
    events.flatMap((event) =>
      event.type === "notice" && event.notice.kind === "sign_in_ending"
        ? [event.notice]
        : [],
    );

  test("within ten days of its end, it ends from three days before the date the CLI reports", () => {
    expect(signInEndingNotice(hoursFrom(NOW, 120), NOW)).toEqual({
      kind: "sign_in_ending",
      from: hoursFrom(NOW, 48),
      until: hoursFrom(NOW, 120),
    });
    expect(signInEndingNotice(hoursFrom(NOW, 240), NOW)).toEqual({
      kind: "sign_in_ending",
      from: hoursFrom(NOW, 168),
      until: hoursFrom(NOW, 240),
    });
  });

  test("one that can end any time now ends from now, never before", () => {
    expect(signInEndingNotice(hoursFrom(NOW, 24), NOW)).toEqual({
      kind: "sign_in_ending",
      from: NOW.toString(),
      until: hoursFrom(NOW, 24),
    });
  });

  test("a date further off, already past or unreadable calls for no notice", () => {
    for (const reported of [
      hoursFrom(NOW, 241),
      NOW.toString(),
      hoursFrom(NOW, -24),
      "next week",
      "",
    ]) {
      expect(signInEndingNotice(reported, NOW)).toBeNull();
    }
  });

  test("a turn whose results report a sign-in ending soon says so once, before the turn ends", async () => {
    const ends = hoursFrom(Temporal.Now.instant(), 120);
    const events = await eventsOf(
      [
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "",
          num_turns: 0,
          user_message_uuids: [CONTEXT_UUID],
          credential_expires_at: ends,
        },
      ],
      {
        ...SUCCESS,
        user_message_uuids: [PROMPT_UUID],
        credential_expires_at: ends,
      },
      { context: true },
    );
    const told = signInNotices(events);
    expect(told).toHaveLength(1);
    expect(told[0]?.until).toBe(ends);
    const notice = events.findIndex(({ type }) => type === "notice");
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(notice).toBeLessThan(events.length - 1);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a sign-in further off, already past, unreadable or not reported says nothing, and the turn completes", async () => {
    const now = Temporal.Now.instant();
    for (const reported of [
      { credential_expires_at: hoursFrom(now, 24 * 30) },
      { credential_expires_at: hoursFrom(now, -1) },
      { credential_expires_at: "not a date" },
      {},
    ]) {
      const events = await eventsOf([], { ...SUCCESS, ...reported });
      expect(signInNotices(events)).toEqual([]);
      expect(events.at(-1)?.type).toBe("turn.completed");
    }
  });

  test("a failed turn still says the sign-in ends soon", async () => {
    const events = await eventsOf([], {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["The model request failed."],
      credential_expires_at: hoursFrom(Temporal.Now.instant(), 48),
    });
    expect(signInNotices(events)).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("turn.failed");
  });
});

describe("what an approval may be stored as", () => {
  const permissionsAt = (
    limit: ChatAgentPermissionLimit,
    understood: readonly "web_search"[],
  ) =>
    runAgentPermissionsOf({
      harness: "claude-code",
      limit,
      permissions: [],
      understood,
    });

  /** The request the CLI's question about `toolName` puts to the member. */
  const askedAt = async (
    { approvals, agentPermissions }: Partial<HarnessRunPolicy>,
    toolName: string,
  ) => {
    const session = new ClaudeCodeTurnSession({
      workspaceDir: "/tmp/chat",
      gracePeriodMs: 50,
      detached: () => undefined,
      stellaServer: "stella",
      sandboxNetworkHosts: new Set(),
      network: "open",
      skillPluginDir: null,
      approvedPlanMode: null,
      webSearchStanding: webSearchStandingPermission({
        fs: "workspace",
        network: "open",
        approvals: approvals ?? "ask",
        ...(agentPermissions === undefined ? {} : { agentPermissions }),
      }),
      background: {
        keep: async () => await Promise.resolve(null),
        stopBackground: async () => {
          await Promise.resolve();
        },
      },
    });
    session.begin({
      sessionId: harnessSessionId("session-1"),
      continuation: { type: "fresh" },
      unavailable: [],
      unaskedStellaTools: new Set(),
    });
    session.handlers.controlRequest("ctrl-1", "can_use_tool", {
      subtype: "can_use_tool",
      tool_name: toolName,
      input: { query: "weather" },
      tool_use_id: "tool-1",
    });
    session.handlers.message("result", SUCCESS);
    const events: HarnessEvent[] = [];
    for await (const event of session.turn().events) {
      events.push(event);
    }
    const asked = events.find((event) => event.type === "approval.requested");
    return asked?.type === "approval.requested"
      ? asked.request
      : panic("Nothing was asked");
  };
  const OFFERED = permissionsAt("none", ["web_search"]);

  test("the CLI's own web search names it at Ask where the run is offered it", async () => {
    expect(
      await askedAt({ agentPermissions: OFFERED }, "WebSearch"),
    ).toMatchObject({ standingPermission: { type: "web_search" } });
  });

  test.each([
    ["under the approvals limit", permissionsAt("approvals", ["web_search"])],
    ["under the network limit", permissionsAt("network", ["web_search"])],
    ["on a computer that does not list it", permissionsAt("none", [])],
    ["in a run sent no permissions", undefined],
  ])("none is named %s", async (_, agentPermissions) => {
    expect(
      await askedAt(
        agentPermissions === undefined ? {} : { agentPermissions },
        "WebSearch",
      ),
    ).not.toHaveProperty("standingPermission");
  });

  test("Plan, where a stored one changes nothing, names none", async () => {
    expect(
      await askedAt(
        { approvals: "plan", agentPermissions: OFFERED },
        "WebSearch",
      ),
    ).not.toHaveProperty("standingPermission");
  });

  test.each(["WebFetch", "Bash", "mcp__acme__WebSearch", "mcp__web_search"])(
    "%s names none",
    async (toolName) => {
      expect(
        await askedAt({ agentPermissions: OFFERED }, toolName),
      ).not.toHaveProperty("standingPermission");
    },
  );
});

describe("auto mode unchecked tool approvals", () => {
  test("a can_use_tool request marked auto_mode_unchecked offers only one-off approval options", async () => {
    const session = new ClaudeCodeTurnSession({
      workspaceDir: "/tmp/chat",
      gracePeriodMs: 50,
      detached: () => undefined,
      stellaServer: "stella",
      sandboxNetworkHosts: new Set(),
      network: "open",
      skillPluginDir: null,
      approvedPlanMode: null,
      background: {
        keep: async () => await Promise.resolve(null),
        stopBackground: async () => {
          await Promise.resolve();
        },
      },
    });
    const replies: unknown[] = [];
    const exited = Promise.resolve({ exitCode: 0, signal: null });
    session.attach({
      respond: (requestId, response) => {
        replies.push({ requestId, response });
      },
      respondError: () => undefined,
      sendUser: () => undefined,
      request: async () => {
        throw new Error("unexpected request");
      },
      closeInput: () => undefined,
      kill: async () => await exited,
      exited,
    });
    session.begin({
      sessionId: harnessSessionId("session-auto-unchecked"),
      continuation: { type: "fresh" },
      unavailable: [],
      unaskedStellaTools: new Set(),
    });
    session.handlers.controlRequest("ctrl-1", "can_use_tool", {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command: "ls" },
      tool_use_id: "tool-1",
      auto_mode_unchecked: true,
      permission_suggestions: [
        {
          type: "addRules",
          behavior: "allow",
          rules: [{ toolName: "Bash", ruleContent: "ls" }],
        },
      ],
    });
    const turn = session.turn();
    const collected: HarnessEvent[] = [];
    for await (const event of turn.events) {
      collected.push(event);
      if (event.type === "approval.requested") {
        await turn.respond({
          type: "approval",
          requestId: event.request.requestId,
          decision: "approve",
        });
        session.handlers.message("result", SUCCESS);
      }
    }
    const approval = collected.find(
      (event) => event.type === "approval.requested",
    );
    expect(approval?.type).toBe("approval.requested");
    if (approval?.type === "approval.requested") {
      expect(approval.request.options.map(({ decision }) => decision)).toEqual([
        "approve",
        "deny",
      ]);
    }
    expect(replies).toEqual([
      {
        requestId: "ctrl-1",
        response: { behavior: "allow", updatedInput: { command: "ls" } },
      },
    ]);
  });
});
