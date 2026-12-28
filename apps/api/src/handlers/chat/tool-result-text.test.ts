import {
  type ChunkStrategy,
  EventType,
  type StreamChunk,
  StreamProcessor,
} from "@tanstack/ai";
import { expect, test } from "bun:test";

// The stream processor writes text through a buffer of its own beside the
// parts. Every reader has one, the API and the open page alike, so where a
// result ends the text before it is a rule of the patched SDK.

const ANSWER_ID = "answer-1";
const CALL_ID = "call-1";

const words = (delta: string): StreamChunk => ({
  type: EventType.TEXT_MESSAGE_CONTENT,
  messageId: ANSWER_ID,
  delta,
  timestamp: 0,
});
const CALL: StreamChunk[] = [
  {
    type: EventType.TEXT_MESSAGE_START,
    messageId: ANSWER_ID,
    role: "assistant",
    timestamp: 0,
  },
  {
    type: EventType.TOOL_CALL_START,
    toolCallId: CALL_ID,
    toolCallName: "lookup",
    parentMessageId: ANSWER_ID,
    timestamp: 0,
  },
  { type: EventType.TOOL_CALL_END, toolCallId: CALL_ID, timestamp: 0 },
];
const RESULT: StreamChunk = {
  type: EventType.TOOL_CALL_RESULT,
  toolCallId: CALL_ID,
  messageId: "result-1",
  content: "{}",
  timestamp: 0,
};

/** What a reader shows of the answer: its words, and the parts between. */
const shownAfter = (
  chunks: readonly StreamChunk[],
  chunkStrategy?: ChunkStrategy,
) => {
  const processor = new StreamProcessor(
    chunkStrategy === undefined ? {} : { chunkStrategy },
  );
  for (const chunk of chunks) {
    processor.processChunk(chunk);
  }
  processor.finalizeStream();
  return processor
    .getMessages()
    .flatMap(({ parts }) =>
      parts.map((part) => (part.type === "text" ? part.content : part.type)),
    );
};

test("words after a result are a part of their own", () => {
  expect(
    shownAfter([...CALL, words("First. "), RESULT, words("Second.")]),
  ).toEqual(["tool-call", "First. ", "tool-result", "Second."]);
});

test("a result reported again leaves the text after it open", () => {
  expect(
    shownAfter([...CALL, RESULT, words("First. "), RESULT, words("Second.")]),
  ).toEqual(["tool-call", "tool-result", "First. Second."]);
});

test("words a reader still holds back come before the result", () => {
  expect(
    shownAfter([...CALL, words("First. "), RESULT, words("Second.")], {
      shouldEmit: () => false,
    }),
  ).toEqual(["tool-call", "First. ", "tool-result", "Second."]);
});
