import { StreamProcessor } from "@tanstack/ai";
import type { StreamChunk, UIMessage } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import { type HarnessEvent, harnessSessionId } from "@stll/agent-engine";
import {
  CHAT_LOCAL_RUN_TOOL_NAMES,
  chatLocalRunToolResultContent,
} from "@stll/api-contract/chat-local-run-tool";

import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import {
  toChatMessage,
  withLocalRunAnswerMetadata,
} from "@/api/handlers/chat/stream-chat";
import { toSafeId } from "@/api/lib/branded-types";
import { diffLiveAgainstReload } from "@/api/tests/helpers/chat-live-reload-invariants";
import {
  createComputer,
  harnessChunks,
  localSource,
} from "@/api/tests/helpers/fake-local-computer";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// A subagent's message that changes after its step ended is shown, as it then
// reads, in a later step of the same subagent (the agent engine's ACP turn).
// Each step has one result, so the later step is an ordinary one: it must
// stream and reload alike, and the earlier step must keep what it showed.
// A subagent that works on after the prompt's answer keeps the turn open:
// its step ends after the call that started it, and after the answer's text.

const SUBAGENT = "child-a";
const FIRST_STEP = `${SUBAGENT}:subagent:1`;
const LATER_STEP = `${SUBAGENT}:subagent:2`;
/** The send names the turn's answer once; the stored message keeps it. */
const LIVE_ANSWER_ID = "msg_late_report";

const subagentStep = (id: string) => ({
  id,
  name: CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
  input: {
    tool: "subagent",
    detail: { kind: "subagent", description: "Reads the leases." },
  },
  parentCallId: "task-1",
});

const completedStep = (id: string, report: string): HarnessEvent => ({
  type: "tool.completed",
  toolCall: subagentStep(id),
  result: {
    content: chatLocalRunToolResultContent({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
      result: { status: "completed" },
    }),
    status: "succeeded",
    // As the ACP turn ends a step: the subagent's report, nothing dropped.
    localOutput: {
      type: "conversation",
      entries: [{ role: "report", text: report }],
      droppedBytes: 0,
    },
  },
});

const task = {
  id: "task-1",
  name: CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
  input: { tool: "Task", detail: null },
};

/** The ACP turn's events for a report that went on after its step ended. */
const turnEvents: readonly HarnessEvent[] = [
  {
    type: "session.started",
    sessionId: harnessSessionId("session-late-report"),
    continuation: { type: "fresh" },
  },
  { type: "tool.started", toolCall: task },
  { type: "tool.started", toolCall: subagentStep(FIRST_STEP) },
  completedStep(FIRST_STEP, "Both leases end in 2027."),
  { type: "tool.started", toolCall: subagentStep(LATER_STEP) },
  completedStep(
    LATER_STEP,
    "Both leases end in 2027. The second one renews for a year.",
  ),
  {
    type: "tool.completed",
    toolCall: task,
    result: {
      content: chatLocalRunToolResultContent({
        name: CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
        result: { status: "completed" },
      }),
      // The call that started the subagent keeps no output of its own.
      status: "succeeded",
    },
  },
  { type: "text.delta", messageId: "answer", delta: "The leases end " },
  {
    type: "text.completed",
    messageId: "answer",
    text: "The leases end in 2027.",
  },
  { type: "turn.completed", usage: null, boundary: null },
];

/**
 * The ACP turn's events when the agent answers while a subagent it started
 * in the background still works: the subagent's step ends last.
 */
const afterAnswerEvents: readonly HarnessEvent[] = [
  {
    type: "session.started",
    sessionId: harnessSessionId("session-after-answer"),
    continuation: { type: "fresh" },
  },
  { type: "tool.started", toolCall: task },
  {
    type: "tool.completed",
    toolCall: task,
    result: {
      content: chatLocalRunToolResultContent({
        name: CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
        result: { status: "completed" },
      }),
      status: "succeeded",
    },
  },
  { type: "text.delta", messageId: "answer", delta: "A subagent reads " },
  {
    type: "text.completed",
    messageId: "answer",
    text: "A subagent reads the leases.",
  },
  { type: "tool.started", toolCall: subagentStep(FIRST_STEP) },
  completedStep(FIRST_STEP, "Both leases end in 2027."),
  { type: "turn.completed", usage: null, boundary: null },
];

const readAll = async (source: AsyncIterable<StreamChunk>) => {
  const chunks: StreamChunk[] = [];
  for await (const chunk of source) {
    chunks.push(chunk);
  }
  return chunks;
};

/** The answer as the page folds the read while it streams. */
const liveAnswer = (chunks: readonly StreamChunk[]): UIMessage => {
  const processor = new StreamProcessor({ initialMessages: [] });
  for (const chunk of chunks) {
    processor.processChunk(
      "messageId" in chunk ? { ...chunk, messageId: LIVE_ANSWER_ID } : chunk,
    );
  }
  return processor.getMessages().at(-1) ?? panicNoAnswer();
};

const panicNoAnswer = (): never => {
  throw new Error("The read folded into no answer");
};

/** The answer stored the way a send stores it, then read back. */
const reloaded = (streamed: UIMessage) => {
  const converted = toChatMessage(streamed) ?? panicNoAnswer();
  const message = toPersistableChatMessage({
    ...withLocalRunAnswerMetadata(converted, streamed),
    id: toSafeId<"chatMessage">(LIVE_ANSWER_ID),
  });
  return chatMessageFromPersisted({
    id: message.id,
    role: "assistant",
    content: chatMessageContentFromMessage(message),
  });
};

/** Each tool call a message shows, by id, with where it stands. */
const toolCalls = (message: { parts: readonly unknown[] }) =>
  message.parts.flatMap((part) =>
    typeof part === "object" &&
    part !== null &&
    "type" in part &&
    part.type === "tool-call" &&
    "id" in part &&
    "state" in part
      ? [{ id: part.id, state: part.state }]
      : [],
  );

/** The calls a message shows a result for. */
const toolResultIds = (message: { parts: readonly unknown[] }) =>
  message.parts.flatMap((part) =>
    typeof part === "object" &&
    part !== null &&
    "type" in part &&
    part.type === "tool-result" &&
    "toolCallId" in part
      ? [part.toolCallId]
      : [],
  );

describe("a subagent's message that changes after its step ended", () => {
  test("shows in a later step that streams and reloads as the earlier one does", async () => {
    const computer = createComputer();
    computer.events(await harnessChunks([...turnEvents]));
    computer.finish();
    const read = await readAll(
      localSource(computer)(new AbortController().signal),
    );
    const live = liveAnswer(read);
    const stored = reloaded(live);

    // The fixture reaches the case: two steps of the same subagent, named
    // within the run.
    expect(
      toolCalls(live).map(({ id }) => String(id).split("_").at(-1)),
    ).toEqual(["task-1", FIRST_STEP, LATER_STEP]);
    // Each step keeps its own card and result: its content, kept and sent by
    // the computer under the step's id, opens from either view alike.
    expect(toolCalls(stored)).toEqual(toolCalls(live));
    expect(toolResultIds(stored)).toEqual(toolResultIds(live));
    expect(toolResultIds(live)).toHaveLength(3);
    expect(
      diffLiveAgainstReload({
        live: [live],
        reload: [asTestRaw<UIMessage>(stored)],
      }),
    ).toEqual([]);
  });
});

describe("a subagent that works on after the prompt's answer", () => {
  test("shows its step after the answer's text, streamed and reloaded alike", async () => {
    const computer = createComputer();
    computer.events(await harnessChunks([...afterAnswerEvents]));
    computer.finish();
    const read = await readAll(
      localSource(computer)(new AbortController().signal),
    );
    const live = liveAnswer(read);
    const stored = reloaded(live);

    expect(
      toolCalls(live).map(({ id }) => String(id).split("_").at(-1)),
    ).toEqual(["task-1", FIRST_STEP]);
    expect(toolCalls(stored)).toEqual(toolCalls(live));
    expect(toolResultIds(stored)).toEqual(toolResultIds(live));
    expect(toolResultIds(live)).toHaveLength(2);
    expect(
      diffLiveAgainstReload({
        live: [live],
        reload: [asTestRaw<UIMessage>(stored)],
      }),
    ).toEqual([]);
  });
});
