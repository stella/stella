import { StreamProcessor } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import { type HarnessEvent, harnessSessionId } from "@stll/agent-engine";
import type { ChatAgentPermissionSubject } from "@stll/api-contract/chat-agent-permission-subject";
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
  adoptedSource,
  createComputer,
  harnessChunks,
  isAsk,
  localSource,
} from "@/api/tests/helpers/fake-local-computer";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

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

/** What a chat reads of the run that wrote `chunks`. */
const readOf = async (chunks: Awaited<ReturnType<typeof harnessChunks>>) => {
  const computer = createComputer();
  computer.events(chunks);
  computer.finish();
  const read: StreamChunk[] = [];
  for await (const chunk of localSource(computer)(
    new AbortController().signal,
  )) {
    read.push(chunk);
  }
  return read;
};

/** The answer `events` make as it streams, and as it loads once stored. */
const answerOf = async (events: HarnessEvent[]) =>
  storedAnswerOf(await readOf(await harnessChunks(events)));

/** The answer `read` folds into, and what a reload shows of it. */
const storedAnswerOf = (read: StreamChunk[]) => {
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

  describe("the permission an answer may be stored as", () => {
    const searchAsked = (
      standingPermission?: ChatAgentPermissionSubject,
    ): HarnessEvent[] => [
      ...EVENTS.slice(0, 1),
      {
        type: "approval.requested",
        request: {
          requestId: REQUEST_ID,
          kind: "tool",
          toolCall: {
            id: "call-3",
            name: CHAT_LOCAL_RUN_TOOL_NAMES.webSearch,
            input: { query: "weather" },
          },
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          ...(standingPermission === undefined ? {} : { standingPermission }),
          reason: null,
          options: [{ id: "accept", decision: "approve" }],
        },
      },
      { type: "turn.completed", usage: null, boundary: null },
    ];
    /** What a reload shows while the run still waits. */
    const reloadedWhileAsking = (read: StreamChunk[]) => {
      const asked = read.findIndex((chunk) => askedIn([chunk]) !== undefined);
      return chatLocalRunRequestsOf(
        storedAnswerOf(read.slice(0, asked + 1)).reloaded.metadata,
      );
    };

    test("reaches the chat live and is still there after a reload", async () => {
      const { read } = await answerOf(searchAsked({ type: "web_search" }));
      const live = askedIn(read);
      expect(live).toMatchObject({
        status: "pending",
        ask: {
          standingPermission: {
            harness: "codex",
            subject: { type: "web_search" },
          },
        },
      });
      expect(reloadedWhileAsking(read)).toEqual(
        live === undefined ? [] : [live],
      );
    });

    test("only the turn names the program, ignoring desktop metadata", async () => {
      const chunks = await harnessChunks(searchAsked({ type: "web_search" }));
      const fromComputer: unknown = JSON.parse(
        JSON.stringify(chunks).replaceAll(
          '"standingPermission":',
          '"harness":"antigravity","standingPermission":',
        ),
      );
      const read = await readOf(asTestRaw<typeof chunks>(fromComputer));
      const permission = { harness: "codex", subject: { type: "web_search" } };
      expect(askedIn(read)?.ask).toMatchObject({
        standingPermission: permission,
      });
    });

    test("a task taking over a running turn keeps its program on a pending and a new ask", async () => {
      const events = searchAsked({ type: "web_search" });
      const second = events.find(
        (event) => event.type === "approval.requested",
      );
      if (second === undefined) {
        throw new Error("Missing approval fixture");
      }
      const chunks = await harnessChunks([
        ...events.slice(0, -1),
        {
          ...second,
          request: {
            ...second.request,
            requestId: "00000000-0000-4000-8000-0000000000a2",
            toolCall: { ...second.request.toolCall, id: "call-4" },
          },
        },
        ...events.slice(-1),
      ]);
      const cut = chunks.findIndex(isAsk) + 1;
      expect(cut).toBeGreaterThan(0);
      const computer = createComputer();
      computer.events(chunks);
      computer.finish();
      computer.releaseAt(cut);
      const read: StreamChunk[] = [];
      for await (const chunk of adoptedSource(computer)(
        new AbortController().signal,
      )) {
        read.push(chunk);
      }
      const pending = read
        .map((chunk) =>
          "metadata" in chunk ? chatLocalRunRequestsOf(chunk.metadata) : [],
        )
        .find(
          (requests) =>
            requests.filter((request) => request.status === "pending")
              .length === 2,
        );
      const ask = {
        standingPermission: {
          harness: "codex",
          subject: { type: "web_search" },
        },
      };
      expect(pending).toMatchObject([
        { requestId: REQUEST_ID, ask },
        { requestId: "00000000-0000-4000-8000-0000000000a2", ask },
      ]);
    });

    test("is absent where the computer names none", async () => {
      const { read } = await answerOf(searchAsked());
      expect(askedIn(read)?.ask).toMatchObject({ kind: "approval" });
      expect(JSON.stringify(read)).not.toContain("standingPermission");
      expect(JSON.stringify(reloadedWhileAsking(read))).not.toContain(
        "standingPermission",
      );
    });

    test("a kind this API does not know is dropped, and the request is still asked", async () => {
      const chunks = await harnessChunks(searchAsked({ type: "web_search" }));
      const newer: unknown = JSON.parse(
        JSON.stringify(chunks).replaceAll(
          '"standingPermission":{"type":"web_search"}',
          '"standingPermission":{"type":"a_later_kind"}',
        ),
      );
      const read = await readOf(asTestRaw<typeof chunks>(newer));
      expect(askedIn(read)).toMatchObject({
        status: "pending",
        ask: { kind: "approval", decisions: ["approve"] },
      });
      expect(JSON.stringify(read)).not.toContain("a_later_kind");
    });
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
