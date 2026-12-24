import { EventType } from "@tanstack/ai";

import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";

// The chat joins text that follows text into one part, and a harness can write
// one message right after another. So where the messages of a turn become one
// chat message, two of them in one part are two paragraphs: one blank line
// stands between them, and a part neither starts nor ends with one.

/**
 * How much of `text` can be shown yet: all but the line ends it ends with. A
 * line ends with `\n` or `\r\n`, and a piece may stop between the two.
 */
const shownLength = (text: string) => {
  const words = text.trimEnd().length;
  const lineEnd = text.slice(words).search(/[\r\n]/u);
  return lineEnd === -1 ? text.length : words + lineEnd;
};

/** `text` from its first line with words on, which keeps its indentation. */
const withoutLeadingBlankLines = (text: string) => {
  const blanks = text.slice(0, text.length - text.trimStart().length);
  return text.slice(blanks.lastIndexOf("\n") + 1);
};

/**
 * The paragraphs of one turn's answer, chunk by chunk in the order the answer
 * carries them. Blank text and line ends are held until words of the same
 * message follow: a chunk of nothing else is `null`.
 */
export const createRunParagraphs = () => {
  /** The message whose words the answer ends with; `null` after any other part. */
  let writing: string | null = null;
  let held = { messageId: "", blanks: "" };
  /** The calls the answer shows. One reported again adds no part to it. */
  const calls = new Map<string, "open" | "answered">();
  return (chunk: PublicStreamChunk): PublicStreamChunk | null => {
    if (chunk.type === EventType.TOOL_CALL_START) {
      if (!calls.has(chunk.toolCallId)) {
        calls.set(chunk.toolCallId, "open");
        writing = null;
      }
      return chunk;
    }
    if (chunk.type === EventType.TOOL_CALL_RESULT) {
      // Nor does the result of a call it does not show.
      if (calls.get(chunk.toolCallId) === "open") {
        calls.set(chunk.toolCallId, "answered");
        writing = null;
      }
      return chunk;
    }
    if (chunk.type === EventType.REASONING_MESSAGE_CONTENT) {
      writing = null;
      return chunk;
    }
    if (chunk.type !== EventType.TEXT_MESSAGE_CONTENT) {
      return chunk;
    }
    const { messageId, delta } = chunk;
    const text = (held.messageId === messageId ? held.blanks : "") + delta;
    if (text.trim() === "") {
      held = { messageId, blanks: text };
      return null;
    }
    const end = shownLength(text);
    held = { messageId, blanks: text.slice(end) };
    const words = text.slice(0, end);
    const last = writing;
    writing = messageId;
    if (last === messageId) {
      return { ...chunk, delta: words };
    }
    const paragraph = withoutLeadingBlankLines(words);
    return {
      ...chunk,
      delta: last === null ? paragraph : `\n\n${paragraph}`,
    };
  };
};

/** What `chunks` add to the answer whose `paragraphs` they go on with. */
export const inParagraphs = (
  paragraphs: ReturnType<typeof createRunParagraphs>,
  chunks: readonly PublicStreamChunk[],
) => chunks.map((chunk) => paragraphs(chunk)).filter((chunk) => chunk !== null);
