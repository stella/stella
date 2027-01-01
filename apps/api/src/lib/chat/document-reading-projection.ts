import { isCodeToolName } from "@stll/api-contract/chat-code-step";
import type { KnownChatToolName } from "@stll/api-contract/chat-tool-activity";
import type { StellaMcpToolName } from "@stll/api-contract/mcp-tool-names";

import { holdsReviewTag } from "@/api/lib/docx-review-markup";
import {
  STELLA_MCP_SERVER_NAME,
  toolNameOnMcpServer,
} from "@/api/lib/mcp-upstream/namespace";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

// Text extracted from Word files until 8 July 2026 held tracked changes and
// comments in tags. A chat keeps what its tools answered, so a saved answer
// may hold such text. The model's copy says to read the document again; the
// stored message keeps its answer.

/** What the model reads in place of a saved answer with review tags. */
export const EARLIER_READING_NOTE = {
  note:
    "This earlier reading is left out here. Its text may have contained " +
    "deleted wording and comments, so earlier answers in this chat that rest " +
    "on it may too: do not rely on them for what the document says. Read the " +
    "document again when you need it. If you cannot read it, say so and do " +
    "not guess its text.",
} as const;

const EARLIER_READING_CONTENT = JSON.stringify(EARLIER_READING_NOTE);

/** The tools that answer with stored document text, beside a code step. */
const DOCUMENT_READING_TOOLS: ReadonlySet<string> = new Set([
  "read_content_across_matters",
  "fetch",
  // Its transcript holds the answers of an earlier chat.
  "expand-chat-history",
] as const satisfies readonly (StellaMcpToolName | KnownChatToolName)[]);

const readsDocuments = (toolName: string): boolean => {
  // A run on the member's computer names stella's tools by their server.
  const name = toolNameOnMcpServer(toolName, {
    serverName: STELLA_MCP_SERVER_NAME,
  });
  return isCodeToolName(name) || DOCUMENT_READING_TOOLS.has(name);
};

const answerHoldsReviewTag = (answer: unknown): boolean => {
  const serialized: unknown =
    typeof answer === "string" ? answer : JSON.stringify(answer);
  return typeof serialized === "string" && holdsReviewTag(serialized);
};

/** The parts of a sub-agent's message, live or as stored. */
const nestedPartsOf = (message: unknown): readonly unknown[] => {
  if (!isRecord(message)) {
    return [];
  }
  const content = message["content"];
  const parts = isRecord(content) ? content["data"] : message["parts"];
  return isUnknownArray(parts) ? parts : [];
};

const nestedMessagesOf = (
  part: Record<string, unknown>,
): readonly unknown[] => {
  const subagent = part["subagent"];
  const messages = isRecord(subagent) ? subagent["messages"] : undefined;
  return isUnknownArray(messages) ? messages : [];
};

type AnsweredCalls = {
  /** Calls of the tools that read documents. */
  reads: Set<string>;
  /** Calls, of any tool, with a review tag in their answer. */
  tagged: Set<string>;
};

const collectAnswers = (
  parts: readonly unknown[],
  calls: AnsweredCalls,
): void => {
  for (const part of parts) {
    if (!isRecord(part)) {
      continue;
    }
    const { id, name, toolCallId, type } = part;
    if (type === "tool-call" && typeof id === "string") {
      if (typeof name === "string" && readsDocuments(name)) {
        calls.reads.add(id);
      }
      if (answerHoldsReviewTag(part["output"])) {
        calls.tagged.add(id);
      }
    } else if (
      type === "tool-result" &&
      typeof toolCallId === "string" &&
      answerHoldsReviewTag(part["content"])
    ) {
      calls.tagged.add(toolCallId);
    }
  }
};

type DocumentReadingProjection = {
  parts: <T>(parts: readonly T[]) => readonly T[];
};

/**
 * The parts a model may read: an answer that read documents and holds a review
 * tag becomes `EARLIER_READING_NOTE`, in the call and in its result alike, so
 * the pair stays whole. Every other part is returned as it is. The full batch
 * names the tool of a result held apart from its call. Call ids are unique in
 * one transcript only, so a sub-agent's messages get a projection of their own.
 */
export const createDocumentReadingProjection = (
  messageParts: readonly (readonly unknown[])[],
): DocumentReadingProjection => {
  const calls: AnsweredCalls = { reads: new Set(), tagged: new Set() };
  for (const parts of messageParts) {
    collectAnswers(parts, calls);
  }
  const leftOut = calls.tagged.intersection(calls.reads);

  const projectPart = <T>(part: T): T => {
    if (!isRecord(part)) {
      return part;
    }
    const { id, subagent, toolCallId, type } = part;
    if (type === "tool-call" && typeof id === "string" && leftOut.has(id)) {
      return part["output"] === undefined
        ? part
        : { ...part, output: EARLIER_READING_NOTE };
    }
    if (
      type === "tool-result" &&
      typeof toolCallId === "string" &&
      leftOut.has(toolCallId)
    ) {
      return { ...part, content: EARLIER_READING_CONTENT };
    }
    if (type === "subagent" && isRecord(subagent)) {
      const messages = nestedMessagesOf(part);
      const own = createDocumentReadingProjection(messages.map(nestedPartsOf));
      const projected = messages.map((message) =>
        projectNestedMessage(message, own),
      );
      return projected.every((message, index) => message === messages[index])
        ? part
        : { ...part, subagent: { ...subagent, messages: projected } };
    }
    return part;
  };

  const projectParts = <T>(parts: readonly T[]): readonly T[] => {
    const projected = parts.map((part) => projectPart(part));
    return projected.every((part, index) => part === parts[index])
      ? parts
      : projected;
  };

  return { parts: projectParts };
};

const projectNestedMessage = (
  message: unknown,
  projection: DocumentReadingProjection,
): unknown => {
  if (!isRecord(message)) {
    return message;
  }
  const parts = nestedPartsOf(message);
  const projected = projection.parts(parts);
  if (projected === parts) {
    return message;
  }
  const content = message["content"];
  return isRecord(content)
    ? { ...message, content: { ...content, data: projected } }
    : { ...message, parts: projected };
};

/** `messages` as a model may read them; the same array when nothing changes. */
export const withoutTaggedReadings = <T extends { parts: readonly unknown[] }>(
  messages: readonly T[],
): readonly T[] => {
  const projection = createDocumentReadingProjection(
    messages.map(({ parts }) => parts),
  );
  const projected = messages.map((message) => {
    const parts = projection.parts(message.parts);
    return parts === message.parts ? message : { ...message, parts };
  });
  return projected.every((message, index) => message === messages[index])
    ? messages
    : projected;
};
