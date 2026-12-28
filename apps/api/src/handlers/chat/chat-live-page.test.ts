import { EventType, maxIterations, toolDefinition } from "@tanstack/ai";
import type { AdapterYieldChunk, UIMessage } from "@tanstack/ai";
import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { type HarnessEvent, harnessSessionId } from "@stll/agent-engine";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { CHAT_LOCAL_RUN_TOOL_NAMES } from "@stll/api-contract/chat-local-run-tool";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { toPersistableChatMessage } from "@/api/handlers/chat/chat-message-parts";
import { settleHistoryForRun } from "@/api/handlers/chat/chat-turn-settlement";
import { guardProviderHistory } from "@/api/handlers/chat/provider-history";
import {
  processServerChatStream,
  toChatMessage,
} from "@/api/handlers/chat/stream-chat";
import { createTurnMessageIdMapper } from "@/api/handlers/chat/stream-message-identity";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { withProviderStreamContract } from "@/api/lib/chat/provider-stream-contract";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { streamChatChunks } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  expectToSettleOn,
  loadPage,
  openPageThatStays,
  QUESTION,
  serveLog,
  THREAD_ID,
  waitUntil,
} from "@/api/tests/helpers/chat-log-page";
import { scriptedAdapterBase } from "@/api/tests/helpers/chat-round-trip";
import { loadWebChat } from "@/api/tests/helpers/chat-web-client";
import { harnessChunks } from "@/api/tests/helpers/fake-local-computer";
import {
  adoptedAnswer,
  notedSource,
  releasedAnswer,
  type SettledAnswer,
  uninterruptedAnswer,
} from "@/api/tests/helpers/local-turn-answer";
import { installTestFetch } from "@/api/tests/helpers/test-fetch";

// The web app's own chat runtime follows a turn from its first event to its
// last. Whatever the turn does, the open page shows the answer the store
// holds: after every step of the turn, where a stop would store it, and at
// the end, where a reload reads it.

/** What a turn does next, on whichever computer it runs. */
type Move =
  /** A word of the message being written, or the first of the next one. */
  | { type: "word"; message: "same" | "next"; cut: boolean }
  | { type: "call_starts" }
  | { type: "calls_end" }
  | { type: "reasoning" };

const word = (message: "same" | "next"): Move => ({
  type: "word",
  message,
  cut: false,
});

const moveArb: fc.Arbitrary<Move> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("word" as const),
      message: fc.constantFrom("same" as const, "next" as const),
      /** The word comes in two deltas. */
      cut: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constantFrom("call_starts" as const, "calls_end" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant("reasoning" as const) }),
  },
);

/**
 * Every turn has, somewhere in it, a call whose result comes while a message
 * is being written, and two messages after it.
 */
const turnArb: fc.Arbitrary<Move[]> = fc
  .tuple(
    fc.array(moveArb, { maxLength: 5 }),
    fc.constantFrom("same" as const, "next" as const),
    fc.array(moveArb, { maxLength: 5 }),
  )
  .map(([before, afterResult, rest]) => [
    ...before,
    { type: "call_starts" },
    word("next"),
    { type: "calls_end" },
    word(afterResult),
    word("next"),
    ...rest,
  ]);

const wordOf = (index: number) => `word${String(index)}. `;
const wordsOf = (moves: readonly Move[]) =>
  moves
    .flatMap((move, index) => (move.type === "word" ? [wordOf(index)] : []))
    .join("");
const thoughtOf = (index: number) => `thought${String(index)}. `;
const thoughtsOf = (moves: readonly Move[]) =>
  moves
    .flatMap((move, index) =>
      move.type === "reasoning" ? [thoughtOf(index)] : [],
    )
    .join("");
const deltasOf = (index: number, cut: boolean) =>
  cut ? [wordOf(index).slice(0, 2), wordOf(index).slice(2)] : [wordOf(index)];

/** The member's word on the call a stored answer waits on. */
type Decision = { approved: boolean };

type Turn = {
  /** The turn goes on once the member decided. */
  decision?: Decision;
  log: readonly PublicStreamChunk[];
  settled: readonly SettledAnswer[];
  stored: PersistableChatMessage;
  /** What the turn writes, with what stands between its messages. */
  text: string;
};

/** The turn as a harness on the member's computer reports it. */
const localEvents = (moves: readonly Move[]): HarnessEvent[] => {
  const events: HarnessEvent[] = [];
  let open: string[] = [];
  let messageId = "message";
  const command = (id: string) => ({
    id,
    name: CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution,
    input: { command: "bun test" },
  });
  for (const [index, move] of moves.entries()) {
    switch (move.type) {
      case "word":
        if (move.message === "next") {
          messageId = `message-${String(index)}`;
        }
        for (const delta of deltasOf(index, move.cut)) {
          events.push({ type: "text.delta", messageId, delta });
        }
        break;
      case "call_starts": {
        const id = `call-${String(index)}`;
        open.push(id);
        events.push({ type: "tool.started", toolCall: command(id) });
        break;
      }
      case "calls_end":
        for (const id of open) {
          events.push({
            type: "tool.completed",
            toolCall: command(id),
            result: { content: "12 pass", status: "succeeded" },
          });
        }
        open = [];
        break;
      case "reasoning":
        events.push({
          type: "reasoning.completed",
          messageId: `thought-${String(index)}`,
          text: thoughtOf(index),
        });
        break;
      default:
        move satisfies never;
        panic("Unhandled move");
    }
  }
  return events;
};

/**
 * The text of a local turn: a blank line stands between two of its messages,
 * unless the answer shows something else there.
 */
const localTextOf = (moves: readonly Move[]) => {
  let text = "";
  let message = 0;
  /** The message the answer ends with; `null` after any other part. */
  let writing: number | null = null;
  let openCalls = 0;
  for (const [index, move] of moves.entries()) {
    switch (move.type) {
      case "word":
        message += move.message === "next" ? 1 : 0;
        if (writing !== null && writing !== message) {
          text += "\n\n";
        }
        text += wordOf(index);
        writing = message;
        break;
      case "call_starts":
        openCalls += 1;
        writing = null;
        break;
      case "calls_end":
        writing = openCalls === 0 ? writing : null;
        openCalls = 0;
        break;
      case "reasoning":
        writing = null;
        break;
      default:
        move satisfies never;
        panic("Unhandled move");
    }
  }
  return text;
};

const localChunks = async (moves: readonly Move[]) =>
  await harnessChunks([
    {
      type: "session.started",
      sessionId: harnessSessionId("session-page"),
      continuation: { type: "fresh" },
    },
    ...localEvents(moves),
    { type: "turn.completed", usage: null, boundary: null },
  ]);

const localTurn = async (moves: readonly Move[]): Promise<Turn> => {
  const { emitted, settled, stored } = await uninterruptedAnswer(
    await localChunks(moves),
  );
  return {
    log: emitted,
    settled,
    stored: stored.responseMessage,
    text: localTextOf(moves),
  };
};

/** The local turn, handed from one task to another on the way. */
const handedOverTurn = async (
  moves: readonly Move[],
  handOverAt: number,
): Promise<Turn> => {
  const chunks = await localChunks(moves);
  const released = await releasedAnswer(
    chunks,
    Math.floor(handOverAt * chunks.length),
  );
  const adopted = await adoptedAnswer({
    chunks,
    readSeq: released.readSeq,
    released: released.answer,
  });
  return {
    log: [...released.emitted, ...adopted.emitted],
    settled: [
      ...released.settled,
      ...adopted.settled.map(({ read, parts }) => ({
        read: released.emitted.length + read,
        parts,
      })),
    ],
    stored: adopted.stored.responseMessage,
    text: localTextOf(moves),
  };
};

const lookup = toolDefinition({
  name: "lookup",
  description: "Look a clause up.",
  inputSchema: toTanStackToolSchema(v.strictObject({})),
}).server(async () => await Promise.resolve({ found: true }));

/** What the model does within one response, with its place in the turn. */
type ResponseMove = [index: number, move: Exclude<Move, { type: "calls_end" }>];

/** The model's responses: a response's calls run, and end, once it ended. */
const cloudResponses = (moves: readonly Move[]): ResponseMove[][] => {
  const responses: ResponseMove[][] = [[]];
  for (const [index, move] of moves.entries()) {
    const response = responses.at(-1) ?? panic("A turn has a response");
    if (move.type !== "calls_end") {
      response.push([index, move]);
    } else if (response.some(([, { type }]) => type === "call_starts")) {
      responses.push([]);
    }
  }
  // A model that called a tool is asked again; it may have nothing to add.
  if (
    responses.at(-1)?.some(([, { type }]) => type === "call_starts") === true
  ) {
    responses.push([]);
  }
  return responses;
};

const cloudResponseChunks = function* (
  response: readonly ResponseMove[],
  { runId, threadId }: { runId: string; threadId: string },
): Generator<AdapterYieldChunk> {
  const model = "scripted";
  const timestamp = 0;
  yield { type: EventType.RUN_STARTED, runId, threadId, model, timestamp };
  let messageId: string | null = null;
  for (const [index, move] of response) {
    switch (move.type) {
      case "word":
        if (messageId === null || move.message === "next") {
          if (messageId !== null) {
            yield { type: EventType.TEXT_MESSAGE_END, messageId, timestamp };
          }
          messageId = `message-${String(index)}`;
          yield {
            type: EventType.TEXT_MESSAGE_START,
            messageId,
            role: "assistant",
            timestamp,
          };
        }
        for (const delta of deltasOf(index, move.cut)) {
          yield {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta,
            timestamp,
          };
        }
        break;
      case "call_starts": {
        const toolCallId = `call-${String(index)}`;
        yield {
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName: lookup.name,
          timestamp,
        };
        yield {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId,
          delta: "{}",
          timestamp,
        };
        yield { type: EventType.TOOL_CALL_END, toolCallId, timestamp };
        break;
      }
      case "reasoning": {
        const thought = `thought-${String(index)}`;
        yield { type: EventType.REASONING_START, messageId: thought };
        yield {
          type: EventType.REASONING_MESSAGE_START,
          messageId: thought,
          role: "reasoning",
        };
        yield {
          type: EventType.REASONING_MESSAGE_CONTENT,
          messageId: thought,
          delta: thoughtOf(index),
        };
        yield { type: EventType.REASONING_MESSAGE_END, messageId: thought };
        yield { type: EventType.REASONING_END, messageId: thought };
        break;
      }
      default:
        move satisfies never;
        panic("Unhandled move");
    }
  }
  if (messageId !== null) {
    yield { type: EventType.TEXT_MESSAGE_END, messageId, timestamp };
  }
  yield {
    type: EventType.RUN_FINISHED,
    runId,
    threadId,
    model,
    timestamp,
    finishReason: response.some(([, { type }]) => type === "call_starts")
      ? "tool_calls"
      : "stop",
  };
};

const ANSWER_ID = toSafeId<"chatMessage">(
  "018f0000-0000-7000-8000-0000000000ae",
);
const REMOVE_CALL_ID = "call-remove";
const ASKED = "I would remove the draft. ";
const remove = toolDefinition({
  name: "mcp__external__remove",
  description: "Remove a draft.",
  inputSchema: toTanStackToolSchema(v.strictObject({})),
  needsApproval: true,
});

/** An answer that wrote on after the call it asks the member about. */
const askingAnswer = (decision?: Decision) =>
  toPersistableChatMessage({
    id: ANSWER_ID,
    role: "assistant",
    parts: [
      {
        type: "tool-call",
        id: REMOVE_CALL_ID,
        name: remove.name,
        arguments: "{}",
        input: {},
        state:
          decision === undefined ? "approval-requested" : "approval-responded",
        approval: {
          id: engineApprovalId(REMOVE_CALL_ID),
          needsApproval: true,
          ...decision,
        },
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
      },
      { type: "text", content: ASKED },
    ],
  });

/**
 * The turn as the chat engine runs it in the cloud, with a scripted model:
 * from its start, or on from an answer that waited for the `decision`.
 */
const cloudTurn = async (
  moves: readonly Move[],
  decision?: Decision,
): Promise<Turn> => {
  const responses = cloudResponses(moves);
  let asked = 0;
  let removals = 0;
  const adapter = withProviderStreamContract({
    ...scriptedAdapterBase,
    async *chatStream({ runId, threadId }) {
      const response =
        responses.at(asked) ?? panic("The model was asked once too often");
      asked += 1;
      // A model answers asynchronously; so does the script.
      await Promise.resolve();
      yield* cloudResponseChunks(response, {
        runId: runId ?? "run",
        threadId,
      });
    },
    structuredOutput: () => panic("The turn has no structured output"),
  });
  const initialMessages =
    decision === undefined
      ? [QUESTION]
      : settleHistoryForRun({
          messages: [QUESTION, askingAnswer(decision)],
          resumedMessageId: ANSWER_ID,
        });
  const { processor, message } = createStreamMessageCapture({
    initialMessages,
    capture: toChatMessage,
  });
  const { signal } = new AbortController();
  const log: PublicStreamChunk[] = [];
  const settled: SettledAnswer[] = [];
  const end: { stored: PersistableChatMessage | null } = { stored: null };
  for await (const chunk of processServerChatStream({
    abortSignal: signal,
    deadlineSignal: signal,
    getResponseMessage: message,
    initialMessages,
    mapMessageId: createTurnMessageIdMapper(ANSWER_ID),
    onFinish: ({ responseMessage }) => {
      end.stored = responseMessage;
    },
    processor,
    source: notedSource(
      streamChatChunks({
        threadId: THREAD_ID,
        adapter,
        agentLoopStrategy: maxIterations(responses.length),
        messages: guardProviderHistory({
          messages: initialMessages,
          workspaceIds: [],
        }),
        tools: [
          lookup,
          remove.server(async () => {
            removals += 1;
            return await Promise.resolve({ removed: true });
          }),
        ],
      }),
      () => {
        settled.push({
          read: log.length,
          parts:
            processor.getMessages().findLast(({ role }) => role === "assistant")
              ?.parts ?? [],
        });
      },
    ),
  })) {
    log.push(chunk);
  }
  // The turn goes on past the decision, and only an approved call runs.
  expect(asked).toBe(responses.length);
  expect(removals).toBe(decision?.approved === true ? 1 : 0);
  return {
    ...(decision === undefined ? {} : { decision }),
    log,
    settled,
    stored: end.stored ?? panic("The turn never ended"),
    text: wordsOf(moves),
  };
};

/** What an answer shows, in order: its words, and the parts between them. */
const shown = (parts: UIMessage["parts"]) =>
  parts.flatMap((part): ({ text: string } | string)[] => {
    switch (part.type) {
      case "text":
        return part.content === "" ? [] : [{ text: part.content }];
      case "thinking":
        return [`thinking: ${part.content}`];
      case "tool-call":
        return [`call: ${part.id}`];
      case "tool-result":
        return [`result: ${part.toolCallId}`];
      case "activity":
      case "audio":
      case "document":
      case "image":
      case "structured-output":
      case "subagent":
      case "ui-resource":
      case "video":
        return [part.type];
      default:
        part satisfies never;
        return panic("Unhandled part of an answer");
    }
  });
const textOf = (parts: UIMessage["parts"]) =>
  parts
    .flatMap((part) => (part.type === "text" ? [part.content] : []))
    .join("");

/** The page whose member decides on the call the stored answer waits on. */
const openPageThatDecides = async ({ approved }: Decision) => {
  const page = await loadPage([QUESTION, askingAnswer()], null);
  const sent = page.runtime.resolveToolApproval({
    approved,
    id: engineApprovalId(REMOVE_CALL_ID),
  });
  return { page, sent };
};

/** An open page shows `turn` as the store holds it, step by step to its end. */
const expectPageToFollow = async (
  { decision, log, settled, stored, text }: Turn,
  moves: readonly Move[],
) => {
  const server = serveLog();
  installed = installTestFetch(server.fetch);
  const { page, sent } =
    decision === undefined
      ? await openPageThatStays()
      : await openPageThatDecides(decision);
  const shownNow = () => shown(page.answer().flatMap(({ parts }) => parts));
  let written = 0;
  for (const { read, parts } of settled) {
    for (; written < read; written += 1) {
      server.write(log.at(written) ?? panic("The log is shorter than it was"));
    }
    await waitUntil(() => server.isReadBy(1));
    await expectToSettleOn(
      () => ({ read, shown: shownNow() }),
      () => ({ read, shown: shown(parts) }),
    );
  }
  for (const chunk of log.slice(written)) {
    server.write(chunk);
  }
  server.end();
  await sent;
  await waitUntil(() => !page.isReading());

  const reloaded = await loadPage([QUESTION, stored], null);
  expect(shownNow()).toEqual(
    shown(reloaded.answer().flatMap(({ parts }) => parts)),
  );
  // Each word once, in the order the turn wrote them, blanks and all.
  expect(textOf(page.answer().flatMap(({ parts }) => parts))).toBe(
    (decision === undefined ? "" : ASKED) + text,
  );
  expect(page.errors).toEqual([]);
  // A reader that only adds what each event brings loses no word either.
  const deltas = (
    type: EventType.TEXT_MESSAGE_CONTENT | EventType.REASONING_MESSAGE_CONTENT,
  ) =>
    log.flatMap((chunk) => (chunk.type === type ? [chunk.delta] : [])).join("");
  expect(deltas(EventType.TEXT_MESSAGE_CONTENT)).toBe(text);
  expect(deltas(EventType.REASONING_MESSAGE_CONTENT)).toBe(thoughtsOf(moves));
  page.close();
  reloaded.close();
  installed.restore();
};

let installed: ReturnType<typeof installTestFetch> | undefined;

beforeEach(async () => {
  (await loadWebChat()).resetChatRequestStateForTests();
});
afterEach(() => {
  installed?.restore();
  installed = undefined;
});

/** A result ends the text before it, for one message and for the next. */
const RESULT_BETWEEN_MESSAGES: Move[] = [
  { type: "call_starts" },
  word("same"),
  { type: "calls_end" },
  word("same"),
  word("next"),
];
const TWO_MESSAGES: Move[] = [word("next"), word("next")];
const RESULT_AND_ONE_MESSAGE: Move[] = [
  { type: "call_starts" },
  word("next"),
  { type: "calls_end" },
  word("next"),
];
const RESULT_BEFORE_TWO_MESSAGES: Move[] = [
  { type: "call_starts" },
  word("next"),
  { type: "calls_end" },
  word("next"),
  word("next"),
];

describe("the web app's chat page during a turn", () => {
  test.each([
    { turn: "a cloud turn", read: async (moves: Move[]) => cloudTurn(moves) },
    { turn: "a local turn", read: localTurn },
  ])(
    "an open page shows the message before a call's result once, and the one after it, in $turn",
    async ({ read }) => {
      const turn = await read(RESULT_AND_ONE_MESSAGE);
      expect(
        turn.stored.parts.map((part) =>
          part.type === "text" ? part.content : part.type,
        ),
      ).toEqual(["tool-call", "word1. ", "tool-result", "word3. "]);
      await expectPageToFollow(turn, RESULT_AND_ONE_MESSAGE);
    },
  );

  test(
    "an open page follows a cloud turn as the store holds it",
    async () => {
      await assertProperty(
        "an open page follows a cloud turn as the store holds it",
        fc.asyncProperty(turnArb, async (moves) => {
          await expectPageToFollow(await cloudTurn(moves), moves);
        }),
        {
          examples: [[RESULT_BETWEEN_MESSAGES], [RESULT_BEFORE_TWO_MESSAGES]],
        },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "an open page follows a resumed cloud turn as the store holds it",
    async () => {
      await assertProperty(
        "an open page follows a resumed cloud turn as the store holds it",
        fc.asyncProperty(turnArb, fc.boolean(), async (moves, approved) => {
          await expectPageToFollow(await cloudTurn(moves, { approved }), moves);
        }),
        {
          examples: [
            [TWO_MESSAGES, false],
            [TWO_MESSAGES, true],
          ],
        },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "an open page follows a local turn as the store holds it",
    async () => {
      await assertProperty(
        "an open page follows a local turn as the store holds it",
        fc.asyncProperty(turnArb, async (moves) => {
          await expectPageToFollow(await localTurn(moves), moves);
        }),
        {
          examples: [[RESULT_BETWEEN_MESSAGES], [RESULT_BEFORE_TWO_MESSAGES]],
        },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "an open page follows a handed-over turn as the store holds it",
    async () => {
      await assertProperty(
        "an open page follows a handed-over turn as the store holds it",
        fc.asyncProperty(
          turnArb,
          fc.double({ min: 0, max: 0.999, noNaN: true }),
          async (moves, handOverAt) => {
            await expectPageToFollow(
              await handedOverTurn(moves, handOverAt),
              moves,
            );
          },
        ),
        {
          examples: [
            [RESULT_BETWEEN_MESSAGES, 0],
            [RESULT_BEFORE_TWO_MESSAGES, 0.5],
          ],
        },
      );
    },
    propertyTestTimeout(30_000),
  );
});
