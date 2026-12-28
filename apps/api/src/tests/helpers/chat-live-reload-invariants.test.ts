import { EventType, toolDefinition } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai-client";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { ClientMessage } from "@/api/handlers/chat/message-page";
import { presentStoredHistory } from "@/api/handlers/chat/stream-message-identity";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { toSafeId } from "@/api/lib/branded-types";
import {
  buildEngineChunks,
  buildEngineSnapshot,
  unsafeFixture,
} from "@/api/tests/helpers/chat-fixtures";
import {
  diffLiveAgainstReload,
  findUnservedSnapshotMessages,
  findUnstoredWireResults,
  findWireIdentityViolations,
} from "@/api/tests/helpers/chat-live-reload-invariants";
import { CHAT_ORACLE } from "@/api/tests/helpers/chat-oracles";

// Every change a user can see, or act on in a different order, differs
// between the live view and a reload. Each case changes one thing.

type Part = UIMessage["parts"][number];

const text = (content: string): Part => ({ content, type: "text" });

const call = (id: string, output?: unknown): Part => ({
  arguments: JSON.stringify({ name: id }),
  id,
  input: { name: id },
  name: "mcp__external__delete",
  state: output === undefined ? "input-complete" : "complete",
  type: "tool-call",
  ...(output === undefined ? {} : { output }),
});

const result = (toolCallId: string): Part => ({
  content: "{}",
  state: "complete",
  toolCallId,
  type: "tool-result",
});

const thinking = (content: string): Part => ({ content, type: "thinking" });

const assistant = (id: string, parts: Part[]): UIMessage => ({
  id,
  parts,
  role: "assistant",
});

/** A turn as a reload shows it: text and tool cards interleaved. */
const reloaded = [
  assistant("turn", [
    thinking("Look first"),
    text("Checking the drafts."),
    call("call-1", { deleted: "call-1" }),
    result("call-1"),
    text("Now the second."),
    call("call-2"),
  ]),
];

describe("comparing the live view with a reload", () => {
  test("passes the same parts in the same order", () => {
    expect(
      diffLiveAgainstReload({
        live: structuredClone(reloaded),
        reload: reloaded,
      }),
    ).toEqual([]);
  });

  test("compares activity payloads, type and ownership across reload", () => {
    const activity = {
      type: "activity",
      activityType: "review",
      content: { stage: "reading", progress: 1 },
      subagentRunId: "child-run",
    } satisfies Part;
    const reload = [assistant("turn", [activity])];
    expect(
      diffLiveAgainstReload({
        live: [
          assistant("turn", [
            { ...activity, content: { progress: 1, stage: "reading" } },
          ]),
        ],
        reload,
      }),
    ).toEqual([]);
    for (const parts of [
      [],
      [{ ...activity, activityType: "search" }],
      [{ ...activity, content: { stage: "done", progress: 1 } }],
      [{ ...activity, subagentRunId: "other-run" }],
      [activity, activity],
    ]) {
      expect(
        diffLiveAgainstReload({ live: [assistant("turn", parts)], reload })
          .length,
      ).toBeGreaterThan(0);
    }
  });

  test("ignores the key order of a tool output", () => {
    const withOutput = (output: unknown) => [
      assistant("turn", [call("call-1", output)]),
    ];

    expect(
      diffLiveAgainstReload({
        live: withOutput({ a: 1, b: { c: 2, d: 3 } }),
        reload: withOutput({ b: { d: 3, c: 2 }, a: 1 }),
      }),
    ).toEqual([]);
  });

  const differing: [string, UIMessage[]][] = [
    [
      "text on the other side of a tool card",
      [
        assistant("turn", [
          thinking("Look first"),
          text("Checking the drafts."),
          call("call-1", { deleted: "call-1" }),
          result("call-1"),
          call("call-2"),
          text("Now the second."),
        ]),
      ],
    ],
    [
      "text ahead of an earlier call",
      [
        assistant("turn", [
          thinking("Look first"),
          text("Checking the drafts."),
          text("Now the second."),
          call("call-1", { deleted: "call-1" }),
          result("call-1"),
          call("call-2"),
        ]),
      ],
    ],
    [
      "tool cards in another order",
      [
        assistant("turn", [
          thinking("Look first"),
          text("Checking the drafts."),
          call("call-2"),
          result("call-1"),
          text("Now the second."),
          call("call-1", { deleted: "call-1" }),
        ]),
      ],
    ],
    [
      "text segments in another order",
      [
        assistant("turn", [
          thinking("Look first"),
          text("Now the second."),
          call("call-1", { deleted: "call-1" }),
          result("call-1"),
          text("Checking the drafts."),
          call("call-2"),
        ]),
      ],
    ],
    [
      "reasoning on another message",
      [
        assistant("reasoning", [thinking("Look first")]),
        assistant("turn", [
          text("Checking the drafts."),
          call("call-1", { deleted: "call-1" }),
          result("call-1"),
          text("Now the second."),
          call("call-2"),
        ]),
      ],
    ],
    [
      "a missing tool result",
      [
        assistant("turn", [
          thinking("Look first"),
          text("Checking the drafts."),
          call("call-1", { deleted: "call-1" }),
          text("Now the second."),
          call("call-2"),
        ]),
      ],
    ],
    [
      "a card in another state",
      [
        assistant("turn", [
          thinking("Look first"),
          text("Checking the drafts."),
          call("call-1"),
          result("call-1"),
          text("Now the second."),
          call("call-2"),
        ]),
      ],
    ],
  ];

  test.each(differing)("reports %s", (_label, live) => {
    expect(
      diffLiveAgainstReload({ live, reload: reloaded }).map(
        ({ oracle }) => oracle,
      ),
    ).toContain(CHAT_ORACLE.liveEqualsReload);
  });
});

describe("the wire identity oracle", () => {
  const user: UIMessage = {
    id: "user-1",
    parts: [text("Delete both drafts")],
    role: "user",
  };

  test("passes unique native segment ids and still flags duplicate assistant ids", () => {
    const snapshot = buildEngineSnapshot([user, ...reloaded]);
    // v1 allocates a unique wire id to each result-boundary segment.
    const assistants = snapshot.messages.filter(
      (message) => message.role === "assistant",
    );
    expect(assistants.map(({ id }) => id)).toEqual(["turn", "turn-segment-1"]);
    expect(
      assistants.map((message) => message.toolCalls?.map(({ id }) => id)),
    ).toEqual([["call-1"], ["call-2"]]);
    expect(findWireIdentityViolations([snapshot])).toEqual([]);

    const duplicated = unsafeFixture(
      "Duplicate assistant ids remain invalid even though v1 no longer emits them.",
      {
        ...snapshot,
        messages: snapshot.messages.map((message) =>
          message.role === "assistant" ? { ...message, id: "turn" } : message,
        ),
      },
    );
    expect(
      findWireIdentityViolations([duplicated]).map(({ oracle }) => oracle),
    ).toEqual([CHAT_ORACLE.wireSnapshotIdentity]);
  });

  test("passes the engine's snapshot of a message without tool results", () => {
    const snapshot = buildEngineSnapshot([
      user,
      assistant("turn", [text("Which draft?"), call("call-1")]),
    ]);

    expect(findWireIdentityViolations([snapshot])).toEqual([]);
  });

  test("passes the native interrupt snapshot with distinct historical segment ids", async () => {
    const approvalTool = toolDefinition({
      description: "Deletes a draft once the user approves",
      inputSchema: toTanStackToolSchema(v.object({ name: v.string() })),
      name: "mcp__external__delete",
      needsApproval: true,
    }).server(async ({ name }) => await Promise.resolve({ deleted: name }));
    const chunks = await buildEngineChunks({
      // An earlier answer that goes on after its tool result, so the engine
      // splits it when it replays the history.
      messages: [
        user,
        assistant("turn", [
          text("Checking the drafts."),
          call("call-1", { deleted: "call-1" }),
          result("call-1"),
          text("The first is gone."),
        ]),
        { id: "user-2", parts: [text("And the second")], role: "user" },
      ],
      tools: [approvalTool],
      turns: [
        {
          arguments: JSON.stringify({ name: "call-2" }),
          toolCallId: "call-2",
          toolName: "mcp__external__delete",
          type: "tool-call",
        },
      ],
    });
    const historicalSegments = chunks.flatMap((chunk) =>
      chunk.type === EventType.MESSAGES_SNAPSHOT
        ? chunk.messages.filter(
            (message) =>
              message.role === "assistant" &&
              (message.content === "Checking the drafts." ||
                message.content === "The first is gone."),
          )
        : [],
    );
    expect(historicalSegments.map(({ id }) => id)).toEqual([
      "turn",
      "turn-segment-1",
    ]);
    expect(historicalSegments.map((message) => message.content)).toEqual([
      "Checking the drafts.",
      "The first is gone.",
    ]);
    expect(findWireIdentityViolations(chunks)).toEqual([]);
  });

  test("flags a malformed snapshot that lists one tool call twice", () => {
    const malformed = unsafeFixture(
      "No engine lists a call twice in one message; the oracle must still catch it.",
      {
        messages: [
          {
            id: "turn",
            role: "assistant" as const,
            toolCalls: [
              {
                function: { arguments: "{}", name: "lookup" },
                id: "call-1",
                type: "function" as const,
              },
              {
                function: { arguments: "{}", name: "lookup" },
                id: "call-1",
                type: "function" as const,
              },
            ],
          },
        ],
        type: EventType.MESSAGES_SNAPSHOT,
      } satisfies StreamChunk,
    );

    expect(findWireIdentityViolations([malformed])).toEqual([
      {
        detail: {
          chunk: 0,
          messageIds: [],
          toolCallIds: ["call-1"],
          toolResultIds: [],
        },
        oracle: CHAT_ORACLE.wireSnapshotIdentity,
      },
    ]);
  });
});

describe("the stored results oracle", () => {
  const user: UIMessage = {
    id: "user-1",
    parts: [text("Draft the NDA")],
    role: "user",
  };
  /** A call its turn left without a result, as the stored thread keeps it. */
  const unanswered: Part = {
    arguments: JSON.stringify({ name: "call-1" }),
    id: "call-1",
    name: "mcp__external__delete",
    state: "error",
    type: "tool-call",
  };

  test("flags a snapshot that answers a call the thread stores unanswered", () => {
    const snapshot = buildEngineSnapshot([
      user,
      assistant("turn", [unanswered, result("call-1")]),
    ]);
    // The fixture must reach the fault: the engine's snapshot answers it.
    expect(
      snapshot.messages.some(
        (message) => message.role === "tool" && message.toolCallId === "call-1",
      ),
    ).toBe(true);

    expect(
      findUnstoredWireResults({
        chunks: [snapshot],
        stored: [user, assistant("turn", [unanswered])],
      }),
    ).toEqual([
      {
        detail: { chunk: 0, unstored: ["call-1"] },
        oracle: CHAT_ORACLE.wireResultsStored,
      },
    ]);
  });

  test("passes a snapshot whose results the thread stores", () => {
    const answered = [
      user,
      assistant("turn", [
        call("call-1", { deleted: "call-1" }),
        result("call-1"),
      ]),
    ];

    expect(
      findUnstoredWireResults({
        chunks: [buildEngineSnapshot(answered)],
        stored: answered,
      }),
    ).toEqual([]);
  });
});

describe("the served snapshot oracle", () => {
  const served = {
    createdAt: "2026-01-02T03:04:05.000Z",
    edited: false,
    id: toSafeId<"chatMessage">("01a0e22c-ba01-7525-803d-b57dcb87e6fb"),
    metadata: { turnOutcome: { type: "completed" } },
    parts: [{ content: "Draft the NDA", type: "text" }],
    role: "user",
    revision: 0,
  } satisfies ClientMessage;
  const asEngineHolds: UIMessage = {
    id: served.id,
    parts: [text("Draft the NDA")],
    role: "user",
  };

  /**
   * The engine's snapshot of the message, as the stream presents it. The
   * stream carries a stored message only when the turn's acceptance rewrote
   * it, which is the default here.
   */
  const presented = async (
    rewritten: readonly ClientMessage[] = [served],
  ): Promise<StreamChunk[]> => {
    const chunks: StreamChunk[] = [];
    for await (const chunk of presentStoredHistory({
      history: {
        loadServed: async () =>
          await Promise.resolve(Result.ok(new Map([[served.id, served]]))),
        rewrittenOnAcceptance: rewritten,
      },
      source: (async function* () {
        yield await Promise.resolve(buildEngineSnapshot([asEngineHolds]));
      })(),
    })) {
      chunks.push(chunk);
    }
    return chunks;
  };

  test("flags the engine's snapshot of a message the page serves", () => {
    const snapshot = buildEngineSnapshot([asEngineHolds]);
    // The fixture must reach the fault: the engine's copy has no timestamp.
    expect(snapshot.messages[0]).not.toHaveProperty("createdAt");

    expect(
      findUnservedSnapshotMessages({
        answerId: null,
        chunks: [snapshot],
        served: [served],
      }).map(({ oracle }) => oracle),
    ).toEqual([CHAT_ORACLE.wireSnapshotServed]);
  });

  test("passes a snapshot that carries the history as served", async () => {
    expect(
      findUnservedSnapshotMessages({
        answerId: null,
        chunks: await presented(),
        served: [served],
      }),
    ).toEqual([]);
  });

  test("passes the engine's copy of the turn's own answer, and of no other message", () => {
    const chunks = [buildEngineSnapshot([asEngineHolds])];
    const oraclesFor = (answerId: string) =>
      findUnservedSnapshotMessages({
        answerId,
        chunks,
        served: [served],
      }).map(({ oracle }) => oracle);

    expect(oraclesFor(served.id)).toEqual([]);
    expect(oraclesFor("another-answer")).toEqual([
      CHAT_ORACLE.wireSnapshotServed,
    ]);
  });

  const snapshotIds = (chunks: readonly StreamChunk[]) =>
    chunks.flatMap((chunk) =>
      chunk.type === EventType.MESSAGES_SNAPSHOT
        ? [chunk.messages.map(({ id }) => id)]
        : [],
    );

  test("the engine's snapshot leaves out a stored message the page holds", async () => {
    // The page keeps a message a snapshot leaves out, so repeating the
    // stored history would only grow every snapshot with the thread.
    expect(snapshotIds(await presented([]))).toEqual([[]]);
  });

  test("every snapshot carries a message acceptance rewrote, as stored", async () => {
    // The page restores an omitted message from the copy it posted, from
    // before the rewrite: the opening and the engine's snapshot both carry it.
    expect(snapshotIds(await presented())).toEqual([[served.id], [served.id]]);
  });

  // Any field the page serves differently is a disagreement, not only the
  // timestamp. The id is what pairs the two.
  test.each(Object.keys(served).filter((field) => field !== "id"))(
    "flags a snapshot whose %s disagrees with the page",
    async (field) => {
      expect(
        findUnservedSnapshotMessages({
          answerId: null,
          chunks: await presented(),
          served: [{ ...served, [field]: "differs" }],
        }).map(({ oracle }) => oracle),
        // The opening snapshot and the engine's both carry the message.
      ).toEqual([
        CHAT_ORACLE.wireSnapshotServed,
        CHAT_ORACLE.wireSnapshotServed,
      ]);
    },
  );
});
