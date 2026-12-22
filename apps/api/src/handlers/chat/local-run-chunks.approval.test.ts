import { StreamProcessor } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import { type HarnessEvent, harnessSessionId } from "@stll/agent-engine";
import { chatLocalRunRequestsOf } from "@stll/api-contract/chat-local-run-request";
import { CHAT_LOCAL_RUN_TOOL_NAMES } from "@stll/api-contract/chat-local-run-tool";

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
import {
  createComputer,
  harnessChunks,
  localSource,
} from "@/api/tests/helpers/fake-local-computer";

const REQUEST_ID = "00000000-0000-4000-8000-0000000000a1";
const OPENED = {
  id: "call-1",
  name: CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution,
  input: { command: "cat a.md" },
};
/** The same call as the harness asked about it: another tool, other files. */
const ASKED = {
  id: OPENED.id,
  name: CHAT_LOCAL_RUN_TOOL_NAMES.fileChange,
  input: { changes: [{ path: "/elsewhere/0.md", kind: "update" }] },
};
const PATHS = Array.from(
  { length: 60 },
  (_, index) => `/elsewhere/${String(index)}.md`,
);

const EVENTS: HarnessEvent[] = [
  {
    type: "session.started",
    sessionId: harnessSessionId("session-approval"),
    continuation: { type: "fresh" },
  },
  { type: "tool.started", toolCall: OPENED },
  {
    type: "approval.requested",
    request: {
      requestId: REQUEST_ID,
      kind: "file_change",
      toolCall: ASKED,
      paths: PATHS.map((path) => ({ type: "located", path })),
      fields: [],
      grants: [],
      lasting: null,
      toolNamedBy: "harness",
      reason: null,
      options: [{ id: "accept", decision: "approve" }],
    },
  },
  { type: "turn.completed", usage: null, boundary: null },
];

/** The answer `events` make as it streams, and as it loads once stored. */
const answerOf = async (events: HarnessEvent[]) => {
  const computer = createComputer();
  computer.events(await harnessChunks(events));
  computer.finish();
  const read: StreamChunk[] = [];
  for await (const chunk of localSource(computer)(
    new AbortController().signal,
  )) {
    read.push(chunk);
  }
  const processor = new StreamProcessor({ initialMessages: [] });
  for (const chunk of read) {
    processor.processChunk(
      "messageId" in chunk ? { ...chunk, messageId: "answer" } : chunk,
    );
  }
  const live = processor.getMessages().at(-1);
  const converted = live === undefined ? null : toChatMessage(live);
  if (live === undefined || converted === null) {
    throw new Error("The read folded into no answer");
  }
  const stored = toPersistableChatMessage({
    ...withLocalRunAnswerMetadata(converted, live),
    id: toSafeId<"chatMessage">("msg_approval"),
  });
  const reloaded = chatMessageFromPersisted({
    id: stored.id,
    role: "assistant",
    content: chatMessageContentFromMessage(stored),
  });
  return { live, read, reloaded };
};

/** The request a read showed while its run waited on it. */
const askedIn = (read: readonly StreamChunk[]) =>
  read
    .flatMap((chunk) =>
      "metadata" in chunk ? chatLocalRunRequestsOf(chunk.metadata) : [],
    )
    .find(({ status }) => status === "pending");

describe("a step the run asked the member to approve", () => {
  test("names the call as it was asked and all its paths while it asks, and closes alike live and after a reload", async () => {
    const { live, read, reloaded } = await answerOf(EVENTS);
    expect(askedIn(read)).toMatchObject({
      ask: {
        toolName: ASKED.name,
        toolNamedBy: "harness",
        input: ASKED.input,
        scope: { type: "known", paths: PATHS },
      },
    });
    const closed = chatLocalRunRequestsOf(live.metadata);
    expect(closed).toMatchObject([
      { ask: { kind: "approval", approvalKind: "file_change" } },
    ]);
    expect(chatLocalRunRequestsOf(reloaded.metadata)).toEqual(closed);
    // The step itself stays the one call it opened as.
    const steps = live.parts.filter(({ type }) => type === "tool-call");
    expect(steps).toMatchObject([{ name: OPENED.name }]);
  });

  test("carries its whole command while it is asked about, and its short form after", async () => {
    const command = "cat > notes.md <<'EOF'\nterms\nEOF";
    const { live, read, reloaded } = await answerOf([
      ...EVENTS.slice(0, 1),
      {
        type: "approval.requested",
        request: {
          requestId: REQUEST_ID,
          kind: "command",
          toolCall: { ...OPENED, input: { command } },
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: null,
          options: [{ id: "accept", decision: "approve" }],
        },
      },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    expect(askedIn(read)).toMatchObject({ ask: { scope: { command } } });
    expect(JSON.stringify([live, reloaded])).not.toContain("terms");
  });

  test("keeps what a permission request asks for off the step everyone reads", async () => {
    const place = "/elsewhere/private";
    const toolCall = {
      id: "call-2:permissions",
      name: "request_permissions",
      input: { fileSystem: { write: [place] } },
    };
    const { live, read, reloaded } = await answerOf([
      ...EVENTS.slice(0, 1),
      {
        type: "approval.requested",
        request: {
          requestId: REQUEST_ID,
          kind: "tool",
          toolCall,
          paths: [{ type: "located", path: place }],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: null,
          options: [{ id: "approve", decision: "approve" }],
        },
      },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    expect(askedIn(read)).toMatchObject({
      ask: { input: toolCall.input, scope: { paths: [place] } },
    });
    // Nor on the closed request.
    expect(JSON.stringify([live, reloaded])).not.toContain(place);
  });
});
