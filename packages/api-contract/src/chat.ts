import { panic } from "better-result";

import type { ChatSendMode } from "@stll/anonymize-chat";

import type { BrowserExtensionStatus } from "./browser-control";
import type { ChatConsultRequest } from "./chat-consult";
import type { DocxEditSnapshot } from "./chat-docx-suggestions";
import type { ExternalChatContext } from "./chat-external";
import type { ChatRunTarget } from "./chat-run-target";
import type { ChatThreadExpectation } from "./chat-thread-state";
import type {
  ChatAnswerAgain,
  ChatRunMode,
  ChatTurnIntent,
} from "./chat-turn-request";
import type { SafeId } from "./safe-id";

export type ChatTurnTiming =
  | {
      status: "running";
      durationMs: number;
      startedAt: string;
      observedAt: string;
      /** Active segment elapsed at the database observation, excluding durationMs. */
      elapsedMs: number;
    }
  | { status: "finished"; durationMs: number };

/** Pasted attachments stay native text so every text processing boundary applies. */
export const CHAT_TEXT_ATTACHMENT_TYPE = { pastedText: "pasted_text" } as const;

export type ChatPastedTextPart = {
  type: "text";
  content: string;
  metadata: { type: typeof CHAT_TEXT_ATTACHMENT_TYPE.pastedText };
};

export const isChatPastedTextPart = (
  part: unknown,
): part is ChatPastedTextPart => {
  if (
    typeof part !== "object" ||
    part === null ||
    !("type" in part) ||
    part.type !== "text" ||
    !("content" in part) ||
    typeof part.content !== "string" ||
    !("metadata" in part)
  ) {
    return false;
  }
  const { metadata } = part;
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    "type" in metadata &&
    metadata.type === CHAT_TEXT_ATTACHMENT_TYPE.pastedText
  );
};

export const ASK_USER_TOOL_NAME = "ask-user";
export const CREATE_DOCUMENT_TOOL_NAME = "create-document";

/** Executor recorded from the tool definition, independent of input readiness. */
export const CHAT_TOOL_EXECUTOR_METADATA_KEY = "stellaToolExecutor";

/**
 * Who runs a tool call. `server`: the API runs it during the turn. `client`:
 * the browser resolves it (a client tool, or a question the user answers).
 * `harness`: a coding-agent harness on the member's computer ran it during a
 * turn routed there. The API never runs a harness call; it stores what the
 * harness reported and forwards approval answers to the computer.
 */
export const CHAT_TOOL_EXECUTOR = {
  server: "server",
  client: "client",
  harness: "harness",
} as const;
export type ChatToolExecutor =
  (typeof CHAT_TOOL_EXECUTOR)[keyof typeof CHAT_TOOL_EXECUTOR];

/** Ownership is recorded by the runtime and does not depend on later tool sets. */
export const chatToolExecutor = (part: unknown): ChatToolExecutor | null => {
  if (
    typeof part !== "object" ||
    part === null ||
    !("type" in part) ||
    part.type !== "tool-call"
  ) {
    return null;
  }
  if (
    "metadata" in part &&
    typeof part.metadata === "object" &&
    part.metadata !== null &&
    CHAT_TOOL_EXECUTOR_METADATA_KEY in part.metadata
  ) {
    switch (part.metadata[CHAT_TOOL_EXECUTOR_METADATA_KEY]) {
      case "server":
        return "server";
      case "client":
        return "client";
      case "harness":
        return "harness";
      default:
        break;
    }
  }
  return null;
};

export const isServerChatToolCall = (part: unknown): boolean =>
  chatToolExecutor(part) === "server";

/** Whether a member's computer ran the call; see `CHAT_TOOL_EXECUTOR`. */
export const isHarnessChatToolCall = (part: unknown): boolean =>
  chatToolExecutor(part) === "harness";

/**
 * Whether the browser resolves the call. A server or harness call is run by
 * the API or by the member's computer, so the browser never answers it with
 * an output; a call stored before ownership was recorded reads as the
 * browser's, as it always has.
 */
export const isBrowserResolvedChatToolCall = (part: unknown): boolean => {
  const executor = chatToolExecutor(part);
  switch (executor) {
    case "server":
    case "harness":
      return false;
    case "client":
    case null:
      return true;
    default:
      executor satisfies never;
      return panic(`Unknown chat tool executor: ${String(executor)}`);
  }
};

export const CHAT_TOOL_SCOPE = {
  suggestTemplateFields: "suggest-template-fields",
} as const;

export type ChatInterruptResolution =
  | {
      interruptId: string;
      payload?: unknown;
      status: "resolved";
    }
  | {
      interruptId: string;
      payload?: never;
      status: "cancelled";
    };

type ChatSendMessage = {
  id: SafeId<"chatMessage">;
  metadata?: unknown;
  parts: unknown[];
  role: "assistant" | "system" | "user";
};

type ChatInitialTurn = {
  message: ChatSendMessage;
  parentRunId?: never;
  resume?: never;
};

type ChatNativeContinuation = {
  message: ChatSendMessage & { role: "assistant" };
  /** The interrupted AG-UI run this continuation resolves. */
  parentRunId: string;
  /** Complete, all-or-nothing AG-UI interrupt resolution batch. */
  resume: ChatInterruptResolution[];
};

export type ChatContinuation = ChatInitialTurn | ChatNativeContinuation;

/** Portable projection of the chat-stream route's valibot request schema. */
type ChatSendRequestBase = {
  activeDecision?: {
    decisionId: SafeId<"caseLawDecision">;
  };
  activeExternal?: ExternalChatContext;
  activeDraft?: {
    docxEditSnapshot: DocxEditSnapshot;
    fileName: string;
    originChatMessageId: SafeId<"chatMessage">;
    originChatThreadId: SafeId<"chatThread">;
    toolCallId: string;
  };
  activeFile?: {
    docxEditSnapshot?: DocxEditSnapshot;
    entityId: SafeId<"entity">;
    fileFieldId?: SafeId<"field">;
    fileName: string;
    supportsDocxEdits?: boolean;
  };
  activeLibraryEdition?: {
    editionId: SafeId<"libraryEdition">;
    sectionId?: SafeId<"librarySection">;
  };
  activeSkill?: {
    /** Absent for a built-in skill, which has no row: `skillName` names it. */
    skillId?: SafeId<"agentSkill">;
    skillName: string;
    /** `draft` reads the skill with its unpublished changes. */
    state?: "draft" | "published";
  };
  activeStatute?: {
    documentId: SafeId<"legislationDocument">;
  };
  activeTemplate?: {
    docxEditSnapshot?: DocxEditSnapshot;
    fileName: string;
    templateId: SafeId<"template">;
  };
  /**
   * Any positive integer protocol version is accepted so a stale tab can still
   * chat; the server offers the browser tool only for its own
   * `BROWSER_CONTROL_PROTOCOL_VERSION`. Status must be known.
   */
  browserExtension?: {
    protocolVersion: number;
    status: BrowserExtensionStatus;
  };
  contextMatterIds?: SafeId<"workspace">[];
  devModelId?: string;
  docxEditRepresentation?: "tracked-changes" | "direct";
  editApplyMode?: "manual" | "auto";
  /** What the page holds of the chat: the server stores no `stored` one again.
   *  Absent only from an installed phone app; read as `new`. */
  expectedThread?: ChatThreadExpectation;
  runMode?: ChatRunMode;
  /** Where the turn runs; absent runs it where its thread runs, and a consult
   *  on stella's own models (`cloudRunTargetWithinThread`). */
  runTarget?: ChatRunTarget;
  /** One-shot multi-model consult; never persisted as the thread's sticky target. */
  consult?: ChatConsultRequest;
  /** AG-UI run correlation minted by TanStack ChatClient. */
  runId: string;
  sendMode: ChatSendMode;
  threadId: SafeId<"chatThread">;
  /** Set exactly when `turnIntent` is `answer-again`. */
  answerAgain?: ChatAnswerAgain<SafeId<"chatMessage">>;
  /** The calls the request allows whose window showed what was kept for them
   *  to send, by their id; absent when none did. */
  shownCallInputs?: string[];
  turnIntent?: ChatTurnIntent;
  toolScope?: (typeof CHAT_TOOL_SCOPE)["suggestTemplateFields"];
  truncateAfterMessageId?: SafeId<"chatMessage">;
  userContext?: {
    locale: string;
    timezone: string;
    userName: string;
    wordEditAuthorName?: string;
    wordEditShortcut?: string;
  };
  workspaceId?: SafeId<"workspace">;
};

export type ChatSendRequest =
  | (ChatSendRequestBase & ChatInitialTurn)
  | (ChatSendRequestBase & ChatNativeContinuation);
