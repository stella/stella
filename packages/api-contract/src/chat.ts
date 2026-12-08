import { panic } from "better-result";
import * as v from "valibot";

import type { ChatSendMode } from "@stll/anonymize-chat";

import type { BrowserExtensionStatus } from "./browser-control";
import type { ChatRunTarget } from "./chat-run-target";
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

export const createChatPastedTextPart = (
  content: string,
): ChatPastedTextPart => ({
  type: "text",
  content,
  metadata: { type: CHAT_TEXT_ATTACHMENT_TYPE.pastedText },
});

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

/**
 * The activity a stored message part of a type this release does not know
 * reads as. A newer release may store part types an older one has never seen;
 * the older one carries the stored part whole (`content.part`) so that saving
 * the message writes it back unchanged, never shows it to the model, and the
 * page shows a neutral row in its place.
 */
export const UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE = "stella.unsupported-part";

/** A stored part carried whole because this release cannot read it. */
export type UnsupportedChatPart = {
  type: "activity";
  activityType: typeof UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE;
  content: { part: unknown };
};

/** Whether `part` is a stored part this release carries without reading. */
export const isUnsupportedChatPart = (
  part: unknown,
): part is UnsupportedChatPart => {
  if (typeof part !== "object" || part === null) {
    return false;
  }
  const content: unknown = Reflect.get(part, "content");
  return (
    Reflect.get(part, "type") === "activity" &&
    Reflect.get(part, "activityType") === UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE &&
    typeof content === "object" &&
    content !== null &&
    Object.hasOwn(content, "part")
  );
};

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

/**
 * The error a declined call stores, as the chat engine writes it when the
 * user denies an approval: on the call's `output.error` and on its
 * `tool-result`, whose `outcome` is `denied`. Every writer of a denial stores
 * this shape (see `isDeclinedChatToolCall`).
 */
export const CHAT_TOOL_DECLINED_ERROR = "User declined tool execution";

/**
 * How an approved call whose turn ended without its result stands: whether
 * its run could have started it. One whose run never began production did
 * not run, and asking again is safe; any other may have taken effect.
 */
export const APPROVED_CALL_STARTS = [
  "may-have-started",
  "not-started",
] as const;

/** Whether an approved call whose turn ended without its result could have
 *  started (`APPROVED_CALL_STARTS`). */
export type ApprovedCallStart = (typeof APPROVED_CALL_STARTS)[number];

/**
 * What the model reads for such a call, on its `output.error` and its
 * `tool-result`. The page never shows it: it shows its own text for the
 * call's `ended` (`approvedCallEndingOf`).
 */
export const CHAT_APPROVED_CALL_ENDED_ERROR = {
  "may-have-started":
    "This approved action did not finish and its result was not saved. It may have taken effect; check before asking to run it again.",
  "not-started":
    "This approved action did not run: its turn ended before it started. Ask to run it again if it is still needed.",
} as const satisfies Record<ApprovedCallStart, string>;

/** The output of an approved call that ended as `start`: exactly how it
 *  stands and the words the model reads for it. */
const endedOutputSchemaOf = <TStart extends ApprovedCallStart>(start: TStart) =>
  v.strictObject({
    ended: v.literal(start),
    error: v.literal(CHAT_APPROVED_CALL_ENDED_ERROR[start]),
  });

const ENDED_OUTPUT_SCHEMAS = {
  "may-have-started": endedOutputSchemaOf("may-have-started"),
  "not-started": endedOutputSchemaOf("not-started"),
} as const satisfies Record<ApprovedCallStart, unknown>;

/**
 * The output an approved call stores when its turn ended without its result:
 * how it stands, and what the model reads. The one owner of its shape: the
 * builder, the reader and the type all come from it.
 */
export const endedApprovedCallOutputSchema = v.union(
  Object.values(ENDED_OUTPUT_SCHEMAS),
);

/** The output an approved call stores when its turn ended without its
 *  result (`endedApprovedCallOutputSchema`). */
export type EndedApprovedCallOutput = v.InferOutput<
  typeof endedApprovedCallOutputSchema
>;

/** The output an approved call stores when its turn ended as `ended`. */
export const endedApprovedCallOutput = (
  ended: ApprovedCallStart,
): EndedApprovedCallOutput =>
  v.parse(endedApprovedCallOutputSchema, {
    ended,
    error: CHAT_APPROVED_CALL_ENDED_ERROR[ended],
  });

/**
 * What a stored tool call holds as its output: what its tool returned, or,
 * for an approved call whose turn ended without its result, how it ended
 * (`EndedApprovedCallOutput`, read with `approvedCallEndingOf`). The turn's
 * settlement stores that on any approved call, whatever its tool.
 */
export type StoredToolCallOutput<TOutput> = TOutput | EndedApprovedCallOutput;

/** Whether `output`, a stored tool call's, is how an approved call ended
 *  rather than what its tool returned. */
export const isEndedApprovedCallOutput = (
  output: unknown,
): output is EndedApprovedCallOutput =>
  v.is(endedApprovedCallOutputSchema, output);

/**
 * What the tool returned, when it returned anything: none for an approved
 * call that ended without its result, whose output says how it ended
 * instead (`EndedApprovedCallOutput`).
 */
export const toolReturnOf = <TOutput>(
  output: StoredToolCallOutput<TOutput> | undefined,
): TOutput | undefined =>
  output === undefined || isEndedApprovedCallOutput(output)
    ? undefined
    : output;

/** How the call holding `output` stands, when its output is an ended
 *  approved call's (`EndedApprovedCallOutput`); none for any other. */
export const approvedCallEndingOf = (
  output: unknown,
): ApprovedCallStart | undefined =>
  isEndedApprovedCallOutput(output) ? output.ended : undefined;

/** The parts of a tool call that decide whether it was declined. */
type DecidedChatToolCall = {
  type: string;
  approval?: { approved?: boolean | undefined } | undefined;
};

/**
 * Whether the user declined a tool call's approval. The decision is
 * `approval.approved === false`, whatever state the call is in: a declined
 * call is stored settled as an `error` with the engine's denial
 * (`CHAT_TOOL_DECLINED_ERROR`), threads stored before that keep it
 * `approval-responded` with no result, and a client posts its answer as
 * `approval-responded`. All of them are the same decision, so every reader
 * asks this predicate rather than reading a state.
 */
export const isDeclinedChatToolCall = (part: DecidedChatToolCall): boolean =>
  part.type === "tool-call" && part.approval?.approved === false;

/**
 * Title a thread is persisted with until its first message generates a real
 * one. Deliberately untranslated: it is a sentinel both sides compare
 * against, and the UI substitutes a localized label when it matches.
 */
export const CHAT_THREAD_PLACEHOLDER_TITLE = "New chat";

/** Whether a thread started independently or as a fork of another thread. */
export const CHAT_THREAD_ORIGIN = {
  fork: "fork",
  original: "original",
} as const;
export type ChatThreadOrigin =
  (typeof CHAT_THREAD_ORIGIN)[keyof typeof CHAT_THREAD_ORIGIN];

/**
 * Where one of the caller's unfinished chat runs stands: the assistant is
 * `working` on it, or it `needs-you` to answer before it can go on.
 */
export const CHAT_ACTIVE_RUN_STATE = {
  needsYou: "needs-you",
  working: "working",
} as const;
export type ChatActiveRunState =
  (typeof CHAT_ACTIVE_RUN_STATE)[keyof typeof CHAT_ACTIVE_RUN_STATE];

/**
 * What a turn that `needs-you` waits on: an answer to the assistant's
 * question, an approval, a step the app runs itself once the chat is open
 * again, or a question from a harness on the member's computer.
 */
export const CHAT_TURN_INTERACTION_TYPES = [
  "ask-user",
  "approval",
  "client-tool",
  "harness-question",
] as const;
export type ChatTurnInteractionType =
  (typeof CHAT_TURN_INTERACTION_TYPES)[number];

/**
 * Whether the reader has seen a chat's latest answer: `unread` once an answer
 * settles after they last had the chat open, or after they marked it unread.
 */
export const CHAT_THREAD_READ_STATE = {
  read: "read",
  unread: "unread",
} as const;
export type ChatThreadReadState =
  (typeof CHAT_THREAD_READ_STATE)[keyof typeof CHAT_THREAD_READ_STATE];

/** Whether the reader pinned a chat to the top of their list. */
export const CHAT_THREAD_PIN_STATE = {
  pinned: "pinned",
  unpinned: "unpinned",
} as const;
export type ChatThreadPinState =
  (typeof CHAT_THREAD_PIN_STATE)[keyof typeof CHAT_THREAD_PIN_STATE];

/** One unfinished chat run of the caller, as the active-runs read lists it. */
export type ChatActiveRun = {
  threadId: string;
  threadTitle: string;
  workspaceId: string | null;
  /** ISO instant the run entered its current state. */
  since: string;
} & (
  | { state: typeof CHAT_ACTIVE_RUN_STATE.working }
  | {
      state: typeof CHAT_ACTIVE_RUN_STATE.needsYou;
      interaction: ChatTurnInteractionType;
    }
);

export const CHAT_TOOL_SCOPE = {
  suggestTemplateFields: "suggest-template-fields",
} as const;

/**
 * What a turn that rewrites stored history asks for: `regenerate` answers the
 * latest user message again; `edit` replaces one of the user's own messages
 * (named by `truncateAfterMessageId`) and drops every later turn.
 */
export const CHAT_TURN_INTENT = {
  edit: "edit",
  regenerate: "regenerate",
} as const;

export type ChatTurnIntent =
  (typeof CHAT_TURN_INTENT)[keyof typeof CHAT_TURN_INTENT];

/**
 * Every header a chat answer carries for the page to read, by what it says:
 * the one place a chat response header is named. The page reads the API
 * from another origin, where it sees only the headers CORS exposes, so the
 * API exposes every header here (`CORS_EXPOSED_HEADERS`).
 */
export const CHAT_RESPONSE_HEADER = {
  /**
   * The server turn a chat request runs, so the page can stop that turn
   * (`POST /chat/threads/:threadId/turns/:turnId/cancel`).
   */
  turnId: "x-stella-chat-turn-id",
  /**
   * On a refused continuation, the interrupts whose answers the server
   * kept: the refusal came after accepting the turn had stored them. A
   * streamed continuation says the same in its stream
   * (`INTERRUPTS_COMMITTED_EVENT`); a refusal without the header kept none.
   */
  interruptsCommitted: "x-stella-chat-interrupts-committed",
} as const;

/** A header a chat answer carries (`CHAT_RESPONSE_HEADER`). */
export type ChatResponseHeader =
  (typeof CHAT_RESPONSE_HEADER)[keyof typeof CHAT_RESPONSE_HEADER];

/** Every header in `CHAT_RESPONSE_HEADER`, for CORS to expose. */
export const CHAT_RESPONSE_HEADERS: readonly ChatResponseHeader[] =
  Object.values(CHAT_RESPONSE_HEADER);

/** `CHAT_RESPONSE_HEADER.turnId`. */
export const CHAT_TURN_ID_HEADER = CHAT_RESPONSE_HEADER.turnId;

/** `CHAT_RESPONSE_HEADER.interruptsCommitted`. */
export const CHAT_INTERRUPTS_COMMITTED_HEADER =
  CHAT_RESPONSE_HEADER.interruptsCommitted;

/**
 * The TanStack AG-UI custom event naming the interrupts whose answers the
 * server keeps (`value: { interruptIds }`). A page whose continuation fails
 * puts every answer it does not name back to unanswered.
 */
export const INTERRUPTS_COMMITTED_EVENT = "interrupts:committed";

/** `CHAT_INTERRUPTS_COMMITTED_HEADER`'s value for `interruptIds`. */
export const formatCommittedInterruptsHeader = (
  interruptIds: readonly string[],
): string => interruptIds.map((id) => encodeURIComponent(id)).join(",");

/**
 * How much one continuation may resume: its interrupts, and the length of
 * each id. The API refuses a request past either; the page reads no more
 * back from `CHAT_INTERRUPTS_COMMITTED_HEADER`.
 */
export const CHAT_RESUME_LIMITS = {
  interruptIdMaxLength: 512,
  interruptsMax: 128,
} as const;

/**
 * The interrupts `CHAT_INTERRUPTS_COMMITTED_HEADER` names that `resumed`, the
 * request's own answers, holds. A value that is absent, empty, unreadable,
 * holds an empty id, or names more ids or longer ones than a continuation may
 * resume (`CHAT_RESUME_LIMITS`) names none, which leaves every answer to be
 * put back.
 */
export const parseCommittedInterruptsHeader = (
  value: string | null,
  resumed: ReadonlySet<string>,
): string[] => {
  if (value === null || value === "") {
    return [];
  }
  const segments = value.split(",");
  if (segments.length > CHAT_RESUME_LIMITS.interruptsMax) {
    return [];
  }
  const ids: string[] = [];
  for (const segment of segments) {
    let id: string;
    try {
      id = decodeURIComponent(segment);
    } catch {
      return [];
    }
    if (id === "" || id.length > CHAT_RESUME_LIMITS.interruptIdMaxLength) {
      return [];
    }
    ids.push(id);
  }
  return ids.filter((id) => resumed.has(id));
};

/** Response header carrying the per-request correlation id (receipt). */
export const REQUEST_ID_HEADER = "x-request-id";

export const CHAT_RUN_MODE = { agent: "agent" } as const;
export type ChatRunMode = (typeof CHAT_RUN_MODE)[keyof typeof CHAT_RUN_MODE];

export const CHAT_PROMPT_IMPROVEMENT_STRATEGY = {
  decompose: "decompose",
  specifyOutput: "specify-output",
  structure: "structure",
  verify: "verify",
} as const;

export type ChatPromptImprovementStrategy =
  (typeof CHAT_PROMPT_IMPROVEMENT_STRATEGY)[keyof typeof CHAT_PROMPT_IMPROVEMENT_STRATEGY];

export const CHAT_PROMPT_IMPROVEMENT_STRATEGIES = [
  CHAT_PROMPT_IMPROVEMENT_STRATEGY.structure,
  CHAT_PROMPT_IMPROVEMENT_STRATEGY.specifyOutput,
  CHAT_PROMPT_IMPROVEMENT_STRATEGY.decompose,
  CHAT_PROMPT_IMPROVEMENT_STRATEGY.verify,
] as const;

type MissingChatPromptImprovementStrategy = Exclude<
  ChatPromptImprovementStrategy,
  (typeof CHAT_PROMPT_IMPROVEMENT_STRATEGIES)[number]
>;

true satisfies MissingChatPromptImprovementStrategy extends never
  ? true
  : never;

type DocxEditSnapshot = {
  canApplyEdits?: boolean;
  blocks: {
    displayLabel?: string;
    id: string;
    kind: "heading" | "listItem" | "paragraph";
    styleId?: string;
    text: string;
  }[];
};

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
  activeExternal?: {
    connectorSlug?: string;
    provider?: string;
    snippet?: string;
    sourceToolName?: string;
    text?: string;
    title: string;
    url: string;
  };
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
  activeSkill?: {
    /** Absent for a built-in skill, which has no row: `skillName` names it. */
    skillId?: SafeId<"agentSkill">;
    skillName: string;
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
  runMode?: ChatRunMode;
  /** Where the turn runs; absent runs it where its thread runs. */
  runTarget?: ChatRunTarget;
  /** AG-UI run correlation minted by TanStack ChatClient. */
  runId: string;
  sendMode: ChatSendMode;
  threadId: SafeId<"chatThread">;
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
