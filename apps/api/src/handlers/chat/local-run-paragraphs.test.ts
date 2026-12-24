import { EventType, type StreamChunk, type UIMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  HARNESS_QUESTION_TOOL,
  type HarnessEvent,
  harnessSessionId,
} from "@stll/agent-engine";
import {
  CHAT_LOCAL_RUN_TOOL_NAMES,
  chatLocalRunToolResultContent,
} from "@stll/api-contract/chat-local-run-tool";
import { assertProperty } from "@stll/property-testing";

import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
} from "@/api/handlers/chat/chat-message-parts";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { createComputer } from "@/api/tests/helpers/fake-local-computer";
import { harnessChunks } from "@/api/tests/helpers/fake-local-computer";
import {
  adoptedAnswer,
  pageAnswer,
  releasedAnswer,
  uninterruptedAnswer,
} from "@/api/tests/helpers/local-turn-answer";

// The messages a harness writes in one turn become one chat message. These
// tests read a turn the way a page does live, the way a reload does, and
// across a handover between two tasks.

const STEER = "Only the garage.";

/** The nth id of a kind the turn names. */
const uuid = (kind: number, index: number) =>
  `0198c0de-0000-7000-800${String(kind)}-${String(index).padStart(12, "0")}`;
/** A steer of the member's. */
const inputId = (index: number) => uuid(1, index);
const requestId = (index: number) => uuid(2, index);
/** A steer whose words the store fails to read. */
const lostInputId = (index: number) => uuid(3, index);

type Shown = { text: string } | string;

/** What a message shows, in order: its words, and the parts between them. */
const shown = ({ parts }: Pick<UIMessage, "parts">): Shown[] =>
  parts.map((part) =>
    part.type === "text" ? { text: part.content } : part.type,
  );

const reloaded = (answer: PersistableChatMessage) =>
  shown(
    chatMessageFromPersisted({
      id: answer.id,
      role: "assistant",
      content: chatMessageContentFromMessage(answer),
    }),
  );

const turnChunks = async (events: readonly HarnessEvent[]) =>
  await harnessChunks([
    {
      type: "session.started",
      sessionId: harnessSessionId("session-paragraphs"),
      continuation: { type: "fresh" },
    },
    ...events,
    { type: "turn.completed", usage: null, boundary: null },
  ]);

type Turn = {
  /** What the desktop reports of the turn. */
  chunks: readonly StreamChunk[];
  /** The steers the API sent the run; any other is unknown to it. */
  sent: readonly string[];
  /** Where a stopping task hands the turn over, from 0 to 1 of its chunks. */
  handOverAt: number;
};

/**
 * What one turn's answer shows, as every way to read it agrees: the page and
 * a reload, read by one task, and by two with a handover between them.
 */
const answerOf = async ({ chunks, sent, handOverAt }: Turn) => {
  const prepare = (computer: ReturnType<typeof createComputer>) => {
    for (const id of sent) {
      computer.handInput(id, STEER);
    }
    const { control } = computer.context;
    computer.context.control = {
      ...control,
      readRunInputText: async (input) =>
        input.inputId.startsWith(lostInputId(0).slice(0, -12))
          ? Result.err(new DatabaseError({ message: "No steer can be read" }))
          : await control.readRunInputText(input),
    };
  };
  const whole = await uninterruptedAnswer(chunks, prepare);
  const answer = shown(whole.page);
  expect(reloaded(whole.stored.responseMessage)).toEqual(answer);

  // Up to the harness's finish: after it, the read runs on to the run's end.
  const cut = Math.floor(handOverAt * chunks.length);
  const released = await releasedAnswer(chunks, cut, prepare);
  const adopted = await adoptedAnswer({
    chunks,
    prepare,
    readSeq: released.readSeq,
    released: released.answer,
  });
  expect(shown(pageAnswer([...released.emitted, ...adopted.emitted]))).toEqual(
    answer,
  );
  expect(reloaded(adopted.stored.responseMessage)).toEqual(answer);
  return answer;
};

const command = (id: string) => ({
  id,
  name: CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
  input: { tool: "Bash", detail: null },
});

const finished = (id: string): HarnessEvent => ({
  type: "tool.completed",
  toolCall: command(id),
  result: {
    content: chatLocalRunToolResultContent({
      name: CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
      result: { status: "completed" },
    }),
    status: "succeeded",
  },
});

/** The member approves `callId`, which the request opens if it is not open. */
const approved = (callId: string, request: string): HarnessEvent[] => [
  {
    type: "approval.requested",
    request: {
      requestId: request,
      kind: "command",
      toolCall: command(callId),
      paths: [],
      fields: [],
      grants: [],
      lasting: null,
      toolNamedBy: "harness",
      reason: null,
      options: [{ id: "accept", decision: "approve" }],
    },
  },
  { type: "interaction.resolved", requestId: request },
];

/** A question, answered in the turn or left for the member's next message. */
const asked = (
  id: string,
  request: string,
  answerWith: "response" | "next_message",
): HarnessEvent[] => {
  const toolCall = {
    id,
    name: HARNESS_QUESTION_TOOL,
    input: { questions: ["Which law governs the lease?"] },
  };
  const question: HarnessEvent = {
    type: "question.requested",
    request: {
      requestId: request,
      toolCall,
      questions: [
        {
          id: "law",
          header: "Governing law",
          prompt: "Which law governs the lease?",
          options: [],
          allowsFreeText: true,
          multiSelect: false,
          secret: false,
        },
      ],
      answerWith,
    },
  };
  return answerWith === "next_message"
    ? [question]
    : [
        question,
        { type: "interaction.resolved", requestId: request },
        {
          type: "tool.completed",
          toolCall,
          result: { content: "Czech", status: "succeeded" },
        },
      ];
};

const steer = (id: string, status: "accepted" | "rejected"): HarnessEvent => ({
  type: "input.settled",
  inputId: id,
  status,
});

const NOTICE = {
  type: "notice",
  notice: { kind: "config_warning" },
} as const satisfies HarnessEvent;

/** A message as a harness writes it: in deltas, then whole. */
const written = (messageId: string, ...deltas: string[]): HarnessEvent[] => [
  ...deltas.map((delta): HarnessEvent => ({
    type: "text.delta",
    messageId,
    delta,
  })),
  { type: "text.completed", messageId, text: deltas.join("") },
];

describe("the messages of a local turn", () => {
  test.each<{
    name: string;
    events: HarnessEvent[];
    sent?: string[];
    expected: Shown[];
  }>([
    {
      name: "two in a row are two paragraphs",
      events: [...written("m1", "First."), ...written("m2", "Sec", "ond.")],
      expected: [{ text: "First.\n\nSecond." }],
    },
    {
      name: "blank lines on both sides of the break are one, and the first line keeps its indentation",
      events: [
        ...written("m1", "First.\n", "\n\n"),
        ...written("m2", "\n", " \n\n    Sec", "ond."),
      ],
      expected: [{ text: "First.\n\n    Second." }],
    },
    {
      name: "a line that ends with a carriage return and a line feed ends once",
      events: [
        ...written("m1", "First.\r\n"),
        ...written("m2", "Second.\r", "\n"),
        ...written("m3", "\r\n  Third.\r\n", "- one"),
      ],
      expected: [{ text: "First.\n\nSecond.\n\n  Third.\r\n- one" }],
    },
    {
      name: "one goes on after a break of its own as it was written",
      events: written("m1", "First.\n", "\n\n", "\n- one\n", "- two"),
      expected: [{ text: "First.\n\n\n\n- one\n- two" }],
    },
    {
      name: "a notice between two leaves them two paragraphs",
      events: [...written("m1", "First."), NOTICE, ...written("m2", "Second.")],
      expected: [{ text: "First.\n\nSecond." }],
    },
    {
      name: "a step between two leaves each its own text",
      events: [
        ...written("m1", "First.\n"),
        finished("call-1"),
        ...written("m2", "\nSecond."),
      ],
      expected: [
        { text: "First." },
        "tool-call",
        "tool-result",
        { text: "Second." },
      ],
    },
    {
      name: "a steer whose words cannot be read shows nothing, so it leaves them two paragraphs",
      events: [
        ...written("m1", "First."),
        steer(lostInputId(1), "accepted"),
        ...written("m2", "Second."),
        steer(inputId(2), "accepted"),
        ...written("m3", "Third."),
      ],
      expected: [{ text: "First.\n\nSecond.\n\nThird." }],
    },
    {
      name: "a steer reported twice shows once",
      events: [
        ...written("m1", "First."),
        steer(inputId(1), "accepted"),
        ...written("m2", "Second."),
        steer(inputId(1), "accepted"),
        ...written("m3", "Third."),
      ],
      sent: [inputId(1)],
      expected: [
        { text: "First." },
        "tool-call",
        "tool-result",
        { text: "Second.\n\nThird." },
      ],
    },
    {
      name: "without a word they leave no paragraph",
      events: [
        ...written("m0", "\n"),
        ...written("m1", "First."),
        ...written("m2", " ", "\n"),
        ...written("m3", "Second."),
        ...written("m4", "\n\n"),
      ],
      expected: [{ text: "First.\n\nSecond." }],
    },
  ])("$name", async ({ events, sent = [], expected }) => {
    const chunks = await turnChunks(events);
    expect(await answerOf({ chunks, sent, handOverAt: 0.5 })).toEqual(expected);
  });

  // A desktop is not trusted to report a call once, or only calls it opened.
  test.each<{
    name: string;
    again: (chunks: readonly StreamChunk[]) => StreamChunk | undefined;
  }>([
    {
      name: "a result of a call that was never opened",
      again: () => ({
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: "call-unopened",
        messageId: "call-unopened_result",
        content: "{}",
        timestamp: 0,
      }),
    },
    {
      name: "a call's start reported again",
      again: (chunks) =>
        chunks.find(({ type }) => type === EventType.TOOL_CALL_START),
    },
    {
      name: "a call's result reported again",
      again: (chunks) =>
        chunks.find(({ type }) => type === EventType.TOOL_CALL_RESULT),
    },
  ])("$name adds no part, so it leaves two paragraphs", async ({ again }) => {
    const chunks = await turnChunks([
      finished("call-1"),
      ...written("m1", "First."),
      ...written("m2", "Second."),
    ]);
    const second = chunks.findLastIndex(
      ({ type }) => type === EventType.TEXT_MESSAGE_START,
    );
    const answer = await answerOf({
      chunks: chunks.toSpliced(
        second,
        0,
        again(chunks) ?? panic("The turn has no such chunk"),
      ),
      sent: [],
      handOverAt: 0.5,
    });
    expect(answer).toEqual([
      "tool-call",
      "tool-result",
      { text: "First.\n\nSecond." },
    ]);
  });

  const BLANKS = [
    ...["", " ", "\n", "\n\n", "\n\n\n", "\n  ", " \n", "  \n \n\t"],
    ...["\r\n", "\r\n\r\n", " \r\n  "],
  ];
  const move = fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        type: fc.constant("word" as const),
        blanks: fc.constantFrom(...BLANKS),
        /** The blanks written in one delta with the word's end. */
        after: fc.constantFrom(...BLANKS),
        /** The word comes in two deltas. */
        cut: fc.boolean(),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        type: fc.constant("blanks" as const),
        blanks: fc.constantFrom(...BLANKS),
        /** They come in two deltas, cut within the first line end. */
        cut: fc.boolean(),
      }),
    },
    {
      weight: 4,
      arbitrary: fc.record({
        type: fc.constant("message_ends" as const),
        /** A desktop of an earlier release may not say so. */
        told: fc.boolean(),
      }),
    },
    fc.record({
      type: fc.constantFrom(
        "call_starts" as const,
        "call_ends" as const,
        "approval_of_open_call" as const,
        "approval_opens_call" as const,
        "question_answered" as const,
        "question_left" as const,
        "reasoning" as const,
        "notice" as const,
        "steer_taken" as const,
        "steer_unknown" as const,
        "steer_lost" as const,
        "steer_repeated" as const,
        "steer_refused" as const,
      ),
    }),
  );

  type Move = typeof move extends fc.Arbitrary<infer T> ? T : never;

  /** A word as it was written, and what stands before it. */
  type Word = {
    text: string;
    messageId: string;
    /** The blanks of its message since that message's word before it. */
    blanks: string;
    /** How many parts the turn had shown between words by then. */
    steps: number;
  };

  const turnOf = (moves: readonly Move[]) => {
    const events: HarnessEvent[] = [];
    const words: Word[] = [];
    const sent: string[] = [];
    const openCalls: string[] = [];
    let message = { id: "m", text: "", blanks: "" };
    let steps = 0;
    const write = (delta: string) => {
      message.text += delta;
      events.push({ type: "text.delta", messageId: message.id, delta });
    };
    for (const [index, next] of moves.entries()) {
      const id = `call-${String(index)}`;
      switch (next.type) {
        case "word": {
          const text = `word${String(index)}.`;
          words.push({
            text,
            messageId: message.id,
            blanks: message.blanks + next.blanks,
            steps,
          });
          message.blanks = next.after;
          if (next.cut) {
            write(`${next.blanks}wo`);
            write(text.slice(2) + next.after);
          } else {
            write(next.blanks + text + next.after);
          }
          break;
        }
        case "blanks":
          message.blanks += next.blanks;
          if (next.cut) {
            const cut = next.blanks.search(/[\r\n]/u) + 1;
            write(next.blanks.slice(0, cut));
            write(next.blanks.slice(cut));
          } else {
            write(next.blanks);
          }
          break;
        case "message_ends":
          if (next.told) {
            events.push({
              type: "text.completed",
              messageId: message.id,
              text: message.text,
            });
          }
          message = { id: `m${String(index)}`, text: "", blanks: "" };
          break;
        case "call_starts":
          openCalls.push(id);
          events.push({ type: "tool.started", toolCall: command(id) });
          steps += 1;
          break;
        case "call_ends":
          events.push(finished(openCalls.shift() ?? id));
          steps += 1;
          break;
        case "approval_of_open_call": {
          const open = openCalls.at(0);
          if (open !== undefined) {
            events.push(...approved(open, requestId(index)));
          }
          break;
        }
        case "approval_opens_call":
          openCalls.push(id);
          events.push(...approved(id, requestId(index)));
          steps += 1;
          break;
        case "question_answered":
          events.push(...asked(id, requestId(index), "response"));
          steps += 1;
          break;
        case "question_left":
          events.push(...asked(id, requestId(index), "next_message"));
          steps += 1;
          break;
        case "reasoning":
          events.push({
            type: "reasoning.completed",
            messageId: `thought-${String(index)}`,
            text: "Hm.",
          });
          steps += 1;
          break;
        case "notice":
          events.push(NOTICE);
          break;
        case "steer_taken":
          sent.push(inputId(index));
          events.push(steer(inputId(index), "accepted"));
          steps += 1;
          break;
        case "steer_unknown":
          events.push(steer(inputId(index), "accepted"));
          break;
        case "steer_lost":
          events.push(steer(lostInputId(index), "accepted"));
          break;
        case "steer_repeated":
          sent.push(inputId(index));
          events.push(
            steer(inputId(index), "rejected"),
            steer(inputId(index), "accepted"),
          );
          break;
        case "steer_refused":
          sent.push(inputId(index));
          events.push(steer(inputId(index), "rejected"));
          break;
        default:
          next satisfies never;
          panic("Unhandled move");
      }
    }
    return { events, sent, words };
  };

  test("keep their words, each once and in order, with one blank line between two in one text", async () => {
    await assertProperty(
      "a local turn's messages are the paragraphs of its answer",
      fc.asyncProperty(
        fc.array(move, { maxLength: 16 }),
        fc.double({ min: 0, max: 0.999, noNaN: true }),
        async (moves, handOverAt) => {
          const { events, sent, words } = turnOf(moves);
          const chunks = await turnChunks(events);
          const answer = await answerOf({ chunks, sent, handOverAt });

          const texts = answer.flatMap((part) =>
            typeof part === "string" ? [] : [part.text],
          );
          const read: { text: string; before: string | null }[] = [];
          for (const text of texts) {
            const [lead = "", ...rest] = text.split(/(word\d+\.)/u);
            // A text starts on its first line with words, and ends on its last.
            expect(lead).not.toMatch(/[\r\n]/u);
            expect(rest.at(-1)).not.toMatch(/[\r\n]/u);
            expect(rest.length).toBeGreaterThan(0);
            for (let at = 0; at < rest.length; at += 2) {
              read.push({
                text: rest[at] ?? "",
                before: at === 0 ? null : (rest[at - 1] ?? ""),
              });
            }
          }

          expect(read.map(({ text }) => text)).toEqual(
            words.map(({ text }) => text),
          );
          for (const [index, { before }] of read.entries()) {
            const word = words.at(index);
            const last = index === 0 ? undefined : words.at(index - 1);
            if (word === undefined || last?.steps !== word.steps) {
              // What the turn did in between stands between the two texts.
              expect(before).toBeNull();
            } else if (last.messageId === word.messageId) {
              expect(before).toBe(word.blanks);
            } else {
              // One blank line, then the line of the word as it is indented.
              expect(before?.split("\n").slice(1)).toEqual([
                "",
                word.blanks.split("\n").at(-1) ?? "",
              ]);
              expect(before?.trim()).toBe("");
              expect(before).not.toContain("\r");
            }
          }
        },
      ),
    );
  });
});
