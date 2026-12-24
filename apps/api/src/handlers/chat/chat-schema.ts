import {
  convertSchemaToJsonSchema,
  isStandardSchema,
  parseWithStandardSchema,
} from "@tanstack/ai";
import { panic, Result } from "better-result";
import { deepEquals } from "bun";
import * as v from "valibot";

import { withModelPlaceholdersOmitted } from "@stll/agent-input";
import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_EXTENSION_STATUS,
  type BrowserExtensionCapability,
  CHAT_ANSWER_AGAIN_ERROR_CODE,
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_EDIT_APPLY_MODE,
  CHAT_MESSAGE_EMPTY_ERROR_CODE,
  CHAT_RICH_PART_LIMITS,
  type ChatEditApplyMode,
  DEFAULT_CHAT_EDIT_APPLY_MODE,
  DEFAULT_DOCX_EDIT_REPRESENTATION,
  DOCX_EDIT_REPRESENTATION,
  type DocxEditRepresentation,
  isSafeIdValue,
  parseResourceRef,
  RESOURCE_TYPE,
  resourceRef,
  SKILL_STATES,
} from "@stll/api-contract";
import {
  isBrowserResolvedChatToolCall,
  isChatPastedTextPart,
  isHarnessChatToolCall,
  isServerChatToolCall,
} from "@stll/api-contract/chat";
import {
  askUserInputSchema,
  askUserOutputRefusal,
  askUserOutputSchema,
} from "@stll/api-contract/chat-ask-user";
import { chatConsultRequestSchema } from "@stll/api-contract/chat-consult";
import { isDeclinedChatToolCall } from "@stll/api-contract/chat-declined-call";
import { createDocxEditSnapshotSchema } from "@stll/api-contract/chat-docx-suggestions";
import {
  isApprovedClientCallAwaitingResult,
  memberWaitsOf,
} from "@stll/api-contract/chat-member-wait";
import { chatUserMessageContentSchema } from "@stll/api-contract/chat-message-content";
import { CHAT_RESUME_LIMITS } from "@stll/api-contract/chat-response-headers";
import {
  type ChatRunTarget,
  chatRunTargetSchema,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_RUN_MODE,
  CHAT_TURN_INTENT,
  type ChatRunMode,
} from "@stll/api-contract/chat-turn-request";
import { pushEach } from "@stll/collections";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { StoredFileRef } from "@/api/handlers/chat/attachment-validation";
import {
  validateChatFileParts,
  validateStoredFileRefs,
} from "@/api/handlers/chat/attachment-validation";
import {
  BROWSER_EXTENSION_LOCAL_RUN,
  type TurnBrowserExtension,
} from "@/api/handlers/chat/browser-extension-capability";
import {
  answerableToolCalls,
  type AwaitingUserInteraction,
  chatMessageFromPersisted,
  continueStoredChatPart,
  getResumedUserInteraction,
  hasServerOwnedChatPartType,
  isChatMessageMetadataEmpty,
  isChatPart,
  isChatTextPart,
  isIncomingChatPart,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { validatePrivateReceipts } from "@/api/handlers/chat/chat-secret-validation";
import { closeRefusedCall } from "@/api/handlers/chat/chat-turn-settlement";
import { subagentChildTool } from "@/api/handlers/chat/tools/chat-subagents";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { resolveRegistryToolInputRefs } from "@/api/handlers/chat/tools/registry-adapter/input-ref-hydration";
import { CHAT_TOOL_SCOPE } from "@/api/handlers/chat/tools/tool-scope";
import type {
  ChatMention,
  ChatMessage,
  ChatMessageMetadata,
  ChatMessageRole,
  ChatPart,
  PersistableChatMessage,
  PersistedChatMessageContent,
  PersistedChatMessageContentV3,
} from "@/api/handlers/chat/types";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ChatTool,
  type ChatToolMap,
  registeredChatTool,
} from "@/api/lib/chat/chat-tool-types";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  questionInterruptOf,
  questionReplyOf,
} from "@/api/lib/desktop-runner/chunk";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { withNullsOmitted } from "@/api/lib/json-value";
import { LIMITS } from "@/api/lib/limits";
import { normalizeChatMessageHtml } from "@/api/lib/markdown/chat-message";
import {
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

export {
  CHAT_EDIT_APPLY_MODE,
  CHAT_RUN_MODE,
  DEFAULT_CHAT_EDIT_APPLY_MODE,
  DEFAULT_DOCX_EDIT_REPRESENTATION,
  DOCX_EDIT_REPRESENTATION,
};
export type { ChatEditApplyMode, ChatRunMode, DocxEditRepresentation };

const rawMessageProperties = {
  id: resourceIdSchema("chatMessage"),
  metadata: v.exactOptional(v.unknown()),
  parts: v.pipe(v.array(v.unknown()), v.maxLength(512)),
};

const rawMessageSchema = v.looseObject({
  ...rawMessageProperties,
  role: v.picklist(["system", "user", "assistant"]),
});

const rawAssistantContinuationMessageSchema = v.looseObject({
  ...rawMessageProperties,
  role: v.literal("assistant"),
});

const boundedText = (maxChars: number) =>
  v.pipe(v.string(), v.maxLength(maxChars));

export const userContextSchema = v.object({
  userName: boundedText(256),
  // A BCP 47 tag and an IANA zone name.
  locale: boundedText(35),
  timezone: boundedText(64),
  wordEditAuthorName: v.exactOptional(boundedText(256)),
  wordEditShortcut: v.exactOptional(boundedText(64)),
});

const docxEditSnapshotSchema = createDocxEditSnapshotSchema(LIMITS);

/**
 * One active document the chat can be bound to.
 *
 * Closed, always: what each kind means is resolved server-side from the ids it
 * carries, so an unknown property is a client trying to tell the model
 * something the server never looked up — a fabricated email citation, wording
 * an act does not have. Going through this constructor is what makes a new
 * kind closed by construction instead of by remembering the option.
 */
const activeContextSchema = <TShape extends v.ObjectEntries>(
  properties: TShape,
) => v.strictObject(properties);

export const activeFileSchema = activeContextSchema({
  entityId: resourceIdSchema("entity"),
  fileFieldId: v.exactOptional(resourceIdSchema("field")),
  fileName: v.string(),
  supportsDocxEdits: v.exactOptional(v.boolean()),
  docxEditSnapshot: v.exactOptional(docxEditSnapshotSchema),
});

export const activeDraftSchema = activeContextSchema({
  originChatMessageId: resourceIdSchema("chatMessage"),
  originChatThreadId: resourceIdSchema("chatThread"),
  toolCallId: v.string(),
  fileName: v.string(),
  docxEditSnapshot: docxEditSnapshotSchema,
});

/**
 * Template Studio surface: the user is authoring a reusable DOCX
 * template (org-scoped, not a workspace entity). The snapshot mirrors
 * the active-file one so `suggest_changes` operations target the same
 * block-id space; the Studio client converts queued operations into
 * in-document suggestions.
 */
export const activeTemplateSchema = activeContextSchema({
  templateId: resourceIdSchema("template"),
  fileName: v.string(),
  docxEditSnapshot: v.exactOptional(docxEditSnapshotSchema),
});

export const activeDecisionSchema = activeContextSchema({
  decisionId: resourceIdSchema("caseLawDecision"),
});

/**
 * The statute consolidation open in the legal reader. Only the id travels:
 * the act's identity, its text and the reader's marks on it are resolved
 * server-side from the corpus, so a client cannot dictate what the model is
 * told an act says.
 */
export const activeStatuteSchema = activeContextSchema({
  documentId: resourceIdSchema("legislationDocument"),
});

/**
 * The internal library book edition open in the library reader. Only the
 * edition id travels: the work's metadata, active revision outline, and
 * reader annotations are resolved server-side under the caller's org RLS.
 */
export const activeLibraryEditionSchema = activeContextSchema({
  editionId: resourceIdSchema("libraryEdition"),
  sectionId: v.exactOptional(resourceIdSchema("librarySection")),
});

export const activeExternalSchema = activeContextSchema({
  connectorSlug: v.exactOptional(v.string()),
  provider: v.exactOptional(v.string()),
  snippet: v.exactOptional(v.string()),
  sourceToolName: v.exactOptional(v.string()),
  text: v.exactOptional(v.string()),
  title: v.string(),
  url: v.string(),
});

// Accept version skew so chat can continue; the capability policy disables
// browser tools and supplies recovery guidance. Unknown statuses stay invalid.
const browserExtensionSchema = v.strictObject({
  protocolVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  status: v.picklist(Object.values(BROWSER_EXTENSION_STATUS)),
});

/** Non-web chat clients have no local Chrome-extension executor. */
export const resolveBrowserExtensionCapability = (
  browserExtension: v.InferOutput<typeof browserExtensionSchema> | undefined,
): BrowserExtensionCapability =>
  browserExtension ?? {
    protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
    status: BROWSER_EXTENSION_STATUS.unsupportedDevice,
  };

/**
 * The browser a turn can reach. A turn that runs on the member's computer
 * cannot reach the extension the web tab reports, whatever its state.
 */
export const resolveTurnBrowserExtension = ({
  reported,
  runsLocally,
}: {
  reported: v.InferOutput<typeof browserExtensionSchema> | undefined;
  runsLocally: boolean;
}): TurnBrowserExtension =>
  runsLocally
    ? BROWSER_EXTENSION_LOCAL_RUN
    : resolveBrowserExtensionCapability(reported);

export const activeSkillSchema = activeContextSchema({
  // A built-in skill has no row: `skillName` alone names it.
  skillId: v.exactOptional(resourceIdSchema("agentSkill")),
  skillName: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  // `draft` reads the skill's unpublished changes, for those who may edit it.
  state: v.exactOptional(v.picklist(SKILL_STATES)),
});

/** The matters a message may pin beside the chat's own. */
export const CHAT_CONTEXT_MATTERS_MAX = 256;

const agUiRunIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(256));
const agUiResumeSchema = v.pipe(
  v.array(
    v.union([
      v.strictObject({
        interruptId: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(CHAT_RESUME_LIMITS.interruptIdMaxLength),
        ),
        status: v.literal("resolved"),
        payload: v.exactOptional(v.unknown()),
      }),
      v.strictObject({
        interruptId: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(CHAT_RESUME_LIMITS.interruptIdMaxLength),
        ),
        status: v.literal("cancelled"),
      }),
    ]),
  ),
  v.minLength(1),
  v.maxLength(CHAT_RESUME_LIMITS.interruptsMax),
);

const sendMessageCommonProperties = {
  threadId: resourceIdSchema("chatThread"),
  runId: agUiRunIdSchema,
  workspaceId: v.exactOptional(resourceIdSchema("workspace")),
  sendMode: v.union([
    v.literal(CHAT_SEND_MODE.anonymized),
    v.literal(CHAT_SEND_MODE.rawOverride),
  ]),
  /**
   * Matters the chat draws context from. Empty (or omitted) means
   * "no matters pinned" — the AI discovers matters lazily via the
   * readonly read API. Non-empty narrows tool authorization so
   * requested matterRefs must be a subset of this set. The set is
   * persisted on the chat thread so subsequent turns reuse it
   * without re-sending.
   */
  contextMatterIds: v.exactOptional(
    v.pipe(
      v.array(resourceIdSchema("workspace")),
      v.maxLength(CHAT_CONTEXT_MATTERS_MAX),
    ),
  ),
  truncateAfterMessageId: v.exactOptional(resourceIdSchema("chatMessage")),
  /** The question an `answer-again` request answers, with its new answer. */
  answerAgain: v.exactOptional(
    v.strictObject({
      messageId: resourceIdSchema("chatMessage"),
      output: askUserOutputSchema,
      toolCallId: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
    }),
  ),
  turnIntent: v.exactOptional(
    v.union([
      v.literal(CHAT_TURN_INTENT.answerAgain),
      v.literal(CHAT_TURN_INTENT.edit),
      v.literal(CHAT_TURN_INTENT.regenerate),
    ]),
  ),
  /**
   * Optional named tool scope for this turn. Only server-defined
   * scope names validate; the server maps the name to a fixed tool
   * allowlist (see `tools/tool-scope.ts`), so a client can narrow
   * but never widen the turn's tool surface.
   */
  toolScope: v.exactOptional(v.literal(CHAT_TOOL_SCOPE.suggestTemplateFields)),
  /**
   * Execution mode for this turn. Absent runs normal server-side chat;
   * `"agent"` explicitly requests the configured agent sandbox.
   */
  runMode: v.exactOptional(v.literal(CHAT_RUN_MODE.agent)),
  /**
   * Where this turn runs. Absent runs it where its thread runs (the thread's
   * stored target; stella's own models for a new thread), and a consult on
   * stella's own models at no more than the thread's level. `cloud` keeps
   * stella's own model path; `local` hands the turn to a harness on one of the
   * member's computers and is refused, never rerouted, when no computer can
   * take it.
   */
  runTarget: v.exactOptional(chatRunTargetSchema),
  /** One-shot multi-model consult; never persisted as the thread's sticky target. */
  consult: v.exactOptional(chatConsultRequestSchema),
  userContext: v.exactOptional(userContextSchema),
  activeDraft: v.exactOptional(activeDraftSchema),
  activeFile: v.exactOptional(activeFileSchema),
  activeTemplate: v.exactOptional(activeTemplateSchema),
  activeDecision: v.exactOptional(activeDecisionSchema),
  activeExternal: v.exactOptional(activeExternalSchema),
  activeLibraryEdition: v.exactOptional(activeLibraryEditionSchema),
  activeSkill: v.exactOptional(activeSkillSchema),
  activeStatute: v.exactOptional(activeStatuteSchema),
  browserExtension: v.exactOptional(browserExtensionSchema),
  /**
   * Which DOCX-edit review mode this turn uses; omitted means
   * `DEFAULT_CHAT_EDIT_APPLY_MODE`. Threaded into `getChatTools`, which
   * registers exactly one `suggest_changes` variant accordingly: the
   * client-executed queue (manual) or the server-executed apply (auto).
   */
  editApplyMode: v.exactOptional(
    v.union([
      v.literal(CHAT_EDIT_APPLY_MODE.manual),
      v.literal(CHAT_EDIT_APPLY_MODE.auto),
    ]),
  ),
  /**
   * Redline representation for the `auto` review mode only; omitted means
   * `DEFAULT_DOCX_EDIT_REPRESENTATION`. Ignored in `manual` mode, where the
   * human picks the representation at accept time.
   */
  docxEditRepresentation: v.exactOptional(
    v.union([
      v.literal(DOCX_EDIT_REPRESENTATION.trackedChanges),
      v.literal(DOCX_EDIT_REPRESENTATION.direct),
    ]),
  ),
  devModelId: v.exactOptional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(160),
      v.regex(/^[A-Za-z0-9._:/-]+$/u),
    ),
  ),
};

const noResumeBodySchema = v.strictObject({
  ...sendMessageCommonProperties,
  message: rawMessageSchema,
});

const nativeAssistantContinuationBodySchema = v.strictObject({
  ...sendMessageCommonProperties,
  message: rawAssistantContinuationMessageSchema,
  parentRunId: agUiRunIdSchema,
  resume: agUiResumeSchema,
});

/**
 * A send as the member queues it: a new user message with everything the send
 * carries except its thread, its run (minted when it is sent) and the
 * history changes a queued message never makes (edit, regenerate, answering
 * a question again).
 */
export const queuedChatSendSchema = v.strictObject({
  ...v.omit(noResumeBodySchema, [
    "threadId",
    "runId",
    "answerAgain",
    "truncateAfterMessageId",
    "turnIntent",
  ]).entries,
  message: v.looseObject({
    ...rawMessageProperties,
    role: v.literal("user"),
  }),
});

export type QueuedChatSend = v.InferOutput<typeof queuedChatSendSchema>;

export const sendMessageBodySchema = v.union([
  noResumeBodySchema,
  nativeAssistantContinuationBodySchema,
]);

export type ChatSendRequest = v.InferOutput<typeof sendMessageBodySchema>;

/**
 * The stored user message a request edits, or null for any other request.
 * An edit names the incoming user message itself as its truncation target;
 * a user message that cuts stored history without the edit intent is refused,
 * so every such request passes the edit authorization
 * (`authorizeChatUserMessageEdit`).
 */
export const resolveEditedUserMessageId = (
  body: Pick<
    ChatSendRequest,
    "message" | "truncateAfterMessageId" | "turnIntent"
  >,
): Result<SafeId<"chatMessage"> | null, HandlerError<400>> => {
  if (body.turnIntent === CHAT_TURN_INTENT.edit) {
    return body.message.role === "user" &&
      body.truncateAfterMessageId !== undefined &&
      body.truncateAfterMessageId === body.message.id
      ? Result.ok(body.truncateAfterMessageId)
      : Result.err(
          new HandlerError({
            status: 400,
            message:
              "An edit must name the incoming user message as its truncation target",
          }),
        );
  }
  if (
    body.message.role === "user" &&
    body.truncateAfterMessageId !== undefined &&
    body.turnIntent === undefined
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Replacing a stored user message requires the edit intent",
      }),
    );
  }
  return Result.ok(null);
};

/**
 * The question a request answers again, or null for any other request. The
 * incoming message names only the id the answered message is stored under;
 * content sent with it is refused, never ignored, since the server rebuilds
 * the message from its own copy.
 */
export const resolveAnswerAgain = (
  body: ChatSendRequest,
): Result<
  NonNullable<ChatSendRequest["answerAgain"]> | null,
  HandlerError<400>
> => {
  const { answerAgain, message, turnIntent } = body;
  if (
    answerAgain === undefined &&
    turnIntent !== CHAT_TURN_INTENT.answerAgain
  ) {
    return Result.ok(null);
  }
  if (
    answerAgain === undefined ||
    turnIntent !== CHAT_TURN_INTENT.answerAgain ||
    message.role !== "assistant" ||
    message.parts.length > 0 ||
    body.truncateAfterMessageId !== undefined ||
    "resume" in body
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: CHAT_ANSWER_AGAIN_ERROR_CODE.answerInvalid,
        message:
          "Answering a question again takes the question, its new answer and an empty assistant message",
      }),
    );
  }
  return Result.ok(answerAgain);
};

const agUiMessageEnvelopeSchema = v.looseObject({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  role: v.picklist([
    "developer",
    "system",
    "assistant",
    "user",
    "tool",
    "activity",
    "reasoning",
  ]),
});

/**
 * Canonical AG-UI RunAgentInput envelope emitted by TanStack's connection
 * adapter. Stella-specific, strictly validated inputs live in forwardedProps;
 * correlation and resume fields stay protocol-native at the top level.
 */
const agUiEnvelopeCommonProperties = {
  threadId: resourceIdSchema("chatThread"),
  runId: agUiRunIdSchema,
  // TanStack's client can state the AG-UI version it speaks. Any version is
  // accepted: a page and the API it reaches may run different SDK releases.
  protocolVersion: v.exactOptional(
    v.pipe(v.string(), v.maxLength(16), v.regex(/^\d+\.\d+$/u)),
  ),
  state: v.looseObject({}),
  messages: v.pipe(v.array(agUiMessageEnvelopeSchema), v.maxLength(4096)),
  tools: v.pipe(
    v.array(
      v.strictObject({
        name: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
        description: v.pipe(v.string(), v.maxLength(16_384)),
        parameters: v.exactOptional(v.unknown()),
        metadata: v.exactOptional(
          v.pipe(v.record(v.string(), v.unknown()), v.maxEntries(64)),
        ),
      }),
    ),
    v.maxLength(512),
  ),
  context: v.pipe(
    v.array(
      v.strictObject({
        description: v.pipe(v.string(), v.maxLength(16_384)),
        value: v.pipe(v.string(), v.maxLength(1_000_000)),
      }),
    ),
    v.maxLength(512),
  ),
};

export const agUiSendMessageBodySchema = v.union([
  v.strictObject({
    ...agUiEnvelopeCommonProperties,
    forwardedProps: noResumeBodySchema,
    // Older clients duplicated forwardedProps here; v1 sends only the canonical field.
    data: v.exactOptional(noResumeBodySchema),
  }),
  v.strictObject({
    ...agUiEnvelopeCommonProperties,
    forwardedProps: nativeAssistantContinuationBodySchema,
    data: v.exactOptional(nativeAssistantContinuationBodySchema),
    parentRunId: agUiRunIdSchema,
    resume: agUiResumeSchema,
  }),
]);

/** Correlate the native envelope with the strictly parsed application input.
 * v1 omits the deprecated data alias; older clients must send the same input in it. */
export const hasAgUiEnvelopeCorrelationMismatch = (
  transport: v.InferOutput<typeof agUiSendMessageBodySchema>,
): boolean => {
  const body = transport.forwardedProps;
  return (
    transport.threadId !== body.threadId ||
    transport.runId !== body.runId ||
    ("parentRunId" in transport ? transport.parentRunId : undefined) !==
      ("parentRunId" in body ? body.parentRunId : undefined) ||
    !deepEquals(
      "resume" in transport ? transport.resume : undefined,
      "resume" in body ? body.resume : undefined,
    ) ||
    (transport.data !== undefined && !deepEquals(transport.data, body)) ||
    !transport.messages.some(
      (message) =>
        message.id === body.message.id && message.role === body.message.role,
    )
  );
};

type RawIncomingMessage = v.InferOutput<typeof rawMessageSchema>;
type AgUiResume = v.InferOutput<typeof agUiResumeSchema>;
export type IncomingUserContext = v.InferOutput<typeof userContextSchema>;
export type IncomingActiveFile = v.InferOutput<typeof activeFileSchema>;
export type IncomingActiveDraft = v.InferOutput<typeof activeDraftSchema>;
export type IncomingActiveTemplate = v.InferOutput<typeof activeTemplateSchema>;
export type IncomingActiveDecision = v.InferOutput<typeof activeDecisionSchema>;
export type IncomingActiveExternal = v.InferOutput<typeof activeExternalSchema>;
export type IncomingActiveLibraryEdition = v.InferOutput<
  typeof activeLibraryEditionSchema
>;
export type IncomingActiveStatute = v.InferOutput<typeof activeStatuteSchema>;

/**
 * Every active document a turn may carry, by the body field that carries it.
 *
 * The send body below is the source of truth; this map is held equal to its
 * `active*` fields at compile time, so a new active document is a type error
 * here until it is declared, and the schema test enumerates this map rather
 * than a hand-written list that could go stale.
 */
export const ACTIVE_CONTEXT_SCHEMAS = {
  activeDecision: activeDecisionSchema,
  activeDraft: activeDraftSchema,
  activeExternal: activeExternalSchema,
  activeFile: activeFileSchema,
  activeLibraryEdition: activeLibraryEditionSchema,
  activeSkill: activeSkillSchema,
  activeStatute: activeStatuteSchema,
  activeTemplate: activeTemplateSchema,
} as const;

type ActiveContextBodyKey = Extract<
  keyof typeof sendMessageCommonProperties,
  `active${string}`
>;

type UndeclaredActiveContextKey = Exclude<
  ActiveContextBodyKey,
  keyof typeof ACTIVE_CONTEXT_SCHEMAS
>;
type UnusedActiveContextSchema = Exclude<
  keyof typeof ACTIVE_CONTEXT_SCHEMAS,
  ActiveContextBodyKey
>;

true satisfies UndeclaredActiveContextKey extends never ? true : never;
true satisfies UnusedActiveContextSchema extends never ? true : never;

/**
 * Whose tool calls a message may carry. `cloud`: a turn stella's own models
 * run, whose calls the chat tool registry validates and the API or the
 * browser executes. `harness`: a turn a coding-agent harness on the member's
 * computer ran, whose calls only that harness executes; the registry does not
 * describe them, so they are checked for shape, never run by the API, and
 * never accepted from a cloud turn. A message never mixes the two.
 */
export type ChatToolCallOwnership = "cloud" | "harness";

/** Whose tool calls a turn sent to `runTarget` carries. */
export const toolCallOwnershipOf = (
  runTarget: ChatRunTarget | undefined,
): ChatToolCallOwnership => {
  const kind = runTarget?.kind;
  switch (kind) {
    case undefined:
    case "cloud":
      return "cloud";
    case "local":
      return "harness";
    default:
      kind satisfies never;
      return panic(`Unknown chat run target: ${String(kind)}`);
  }
};

type ValidateMessageInput = {
  message: RawIncomingMessage;
  /** Who runs the turn this message continues or starts. */
  toolCallOwnership: ChatToolCallOwnership;
  persistedMessage: {
    content: PersistedChatMessageContent;
    role: ChatMessageRole;
  } | null;
  refRegistry: ChatRefRegistry;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  tools: ChatToolMap;
  userId: SafeId<"user">;
  resume?: AgUiResume | undefined;
};

/**
 * The interrupts a continuation answers: every one the stored message it
 * continues awaited, as that message names them. Validation
 * accepts a continuation only when its `resume` answers each of them exactly
 * once and no other, so the ids are the stored checkpoint's, not the
 * request's. A cancelled one belongs with the resolved: the turn accepts the
 * cancellation as its answer and its settlement stops the call it leaves
 * awaiting, so neither a reload nor the page asks the member it again. Only
 * validation makes one.
 */
class AnsweredInterrupts {
  readonly interruptIds: readonly string[];

  constructor(interruptIds: readonly string[]) {
    this.interruptIds = interruptIds;
  }
}

/** What a message that continues nothing answers: no interrupt. */
export const NO_ANSWERED_INTERRUPTS = new AnsweredInterrupts([]);

export type { AnsweredInterrupts };

type ValidateMessageResult = Result<
  {
    message: PersistableChatMessage;
    /** The interrupts a continuation answers; `NO_ANSWERED_INTERRUPTS`
     *  for a message that continues nothing. */
    answeredInterrupts: AnsweredInterrupts;
    storedFileRefs: StoredFileRef[];
  },
  HandlerError<400 | 403 | 404> | SafeDbError
>;

type ChatToolCallPart = Extract<ChatPart, { type: "tool-call" }>;
type ChatToolResultPart = Extract<ChatPart, { type: "tool-result" }>;
type PersistedToolCallPart = Extract<
  PersistedChatMessageContentV3["data"][number],
  { type: "tool-call" }
>;
type DistributiveKeyof<T> = T extends unknown ? keyof T : never;
type ContinuationToolCallProperty = DistributiveKeyof<
  ChatToolCallPart | PersistedToolCallPart
>;
const CONTINUATION_TOOL_CALL_PROPERTY_DISPOSITION = {
  approval: "state-specific",
  arguments: "state-independent",
  id: "state-independent",
  input: "state-independent",
  metadata: "state-independent",
  name: "state-independent",
  output: "state-specific",
  providerMetadata: "state-independent",
  resultMetadata: "state-specific",
  state: "state-specific",
  type: "state-independent",
} as const satisfies Record<
  ContinuationToolCallProperty,
  "state-independent" | "state-specific"
>;
/** What a call's state says of it: `incomplete` while its input streams. */
const TOOL_CALL_VALIDATION = {
  "awaiting-input": "incomplete",
  "approval-requested": "schema",
  "approval-responded": "schema",
  complete: "schema",
  error: "error",
  "input-complete": "schema",
  "input-streaming": "incomplete",
} as const satisfies Record<
  ChatToolCallPart["state"],
  "error" | "incomplete" | "schema"
>;
const TOOL_RESULT_VALIDATION = {
  complete: "output",
  error: "error",
  streaming: "incomplete",
} as const satisfies Record<
  ChatToolResultPart["state"],
  "error" | "incomplete" | "output"
>;
type DeniedToolOutput = { approved: false; message: string };

// AG-UI history rebuilds a denial as a decision payload, not an execution
// error. Share its exact boundary check between call and result validation.
const isDeniedToolOutput = (value: unknown): value is DeniedToolOutput =>
  isRecord(value) &&
  Object.keys(value).length === 2 &&
  value["approved"] === false &&
  typeof value["message"] === "string" &&
  value["message"].length > 0;

type ValidatedToolCallPart =
  | {
      type: "denied";
      name: string;
      output: DeniedToolOutput;
      part: ChatToolCallPart;
    }
  | {
      type: "error";
      name: string;
      error: string | undefined;
      part: ChatToolCallPart;
    }
  | {
      type: "schema";
      name: string;
      output: { type: "absent" } | { type: "present"; value: unknown };
      part: ChatToolCallPart;
    }
  /** A call a member's computer ran; see `validateOwnedToolCallPart`. */
  | { type: "harness"; name: string; part: ChatToolCallPart };

type ValidatedToolPayload =
  | { type: "input-only"; input: unknown }
  | { type: "input-output"; input: unknown; output: unknown };

const withValidatedToolPayload = ({
  part,
  payload,
}: {
  part: ChatToolCallPart;
  payload: ValidatedToolPayload;
}): ChatToolCallPart => {
  // The validated input is the persisted call's one spelling; the provider
  // text is re-derived from it so no reader of `arguments` sees a strict
  // schema's null-widened optionals (`validateCanonicalToolInput`).
  const argumentsText = JSON.stringify(payload.input);
  const candidate: unknown =
    payload.type === "input-only"
      ? { ...part, arguments: argumentsText, input: payload.input }
      : {
          ...part,
          arguments: argumentsText,
          input: payload.input,
          output: payload.output,
        };
  if (!isChatPart(candidate) || candidate.type !== "tool-call") {
    panic("Validated chat tool payload violates the tool-call contract");
  }
  return candidate;
};

export const validateMessage = async ({
  message,
  persistedMessage,
  refRegistry,
  resume,
  safeDb,
  threadId,
  toolCallOwnership,
  tools,
  userId,
}: ValidateMessageInput): Promise<ValidateMessageResult> =>
  await Result.gen(async function* () {
    const partsResult = validateIncomingChatParts({
      message,
      persistedMessage,
      refRegistry,
      resume,
      toolCallOwnership,
      tools,
    });
    if (Result.isError(partsResult)) {
      return Result.err(partsResult.error);
    }
    yield* Result.await(
      validatePrivateReceipts({
        parts: partsResult.value.parts,
        safeDb,
        threadId,
        userId,
      }),
    );

    const metadataResult = validateIncomingChatMetadata(message.metadata);
    if (Result.isError(metadataResult)) {
      return Result.err(metadataResult.error);
    }

    const metadata = resolveValidatedChatMetadata({
      incomingMetadata: metadataResult.value,
      message,
      persistedMessage,
    });

    const candidateMessage = toPersistableChatMessage({
      id: message.id,
      role: message.role,
      parts: partsResult.value.parts,
      ...(metadata === undefined ? {} : { metadata }),
    });
    const { answeredInterrupts, clientAuthoredCallIds } = partsResult.value;
    const toolValidationResult = validateToolCallParts({
      judgedCallIds: clientAuthoredCallIds,
      message: candidateMessage,
      // A harness call reaches the API only from the computer that ran it: a
      // client may answer one the server stored, never write a new one.
      ownership:
        clientAuthoredCallIds === undefined ? "cloud" : toolCallOwnership,
      tools,
    });

    if (Result.isError(toolValidationResult)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Invalid chat message",
          cause: toolValidationResult.error,
        }),
      );
    }

    const validatedMessage = toPersistableChatMessage({
      ...candidateMessage,
      parts: toolValidationResult.value,
    });

    const storedFileRefsResult = validateChatFileParts({
      parts: validatedMessage.parts,
    });

    if (Result.isError(storedFileRefsResult)) {
      return Result.err(storedFileRefsResult.error);
    }

    const storedFileRefs = storedFileRefsResult.value;

    if (storedFileRefs.length === 0) {
      return Result.ok({
        message: validatedMessage,
        answeredInterrupts,
        storedFileRefs,
      });
    }

    const files = yield* Result.await(
      safeDb((tx) =>
        tx.query.userFiles.findMany({
          where: {
            id: { in: storedFileRefs.map((ref) => ref.id) },
            userId: { eq: userId },
          },
          columns: {
            id: true,
            threadId: true,
            mimeType: true,
          },
          limit: storedFileRefs.length,
        }),
      ),
    );

    const storedFileValidationResult = validateStoredFileRefs({
      refs: storedFileRefs,
      files,
      threadId,
    });

    if (Result.isError(storedFileValidationResult)) {
      return Result.err(storedFileValidationResult.error);
    }

    return Result.ok({
      message: validatedMessage,
      answeredInterrupts,
      storedFileRefs,
    });
  });

const resolveValidatedChatMetadata = ({
  incomingMetadata,
  message,
  persistedMessage,
}: {
  incomingMetadata: ChatMessageMetadata | undefined;
  message: RawIncomingMessage;
  persistedMessage: ValidateMessageInput["persistedMessage"];
}): ChatMessageMetadata | undefined => {
  if (message.role !== "assistant" || persistedMessage?.role !== "assistant") {
    return incomingMetadata;
  }

  return chatMessageFromPersisted({
    id: message.id,
    role: persistedMessage.role,
    content: persistedMessage.content,
  }).metadata;
};

/**
 * `clientAuthoredCallIds` names the tool calls whose content the client
 * contributed to. On a continuation that is only the awaited calls it answered:
 * every other part is the server's own persisted copy, valid against the tool
 * set of the run that wrote it, and is not judged against this request's. Which
 * tools a request registers depends on state that moves between two requests
 * (installed skills, feature flags, roles, connectors, composer mode), so
 * re-judging history would reject the server's own turn. `undefined` means the
 * whole message is client-authored.
 */
type ValidatedIncomingChatParts = {
  clientAuthoredCallIds: ReadonlySet<string> | undefined;
  parts: ChatPart[];
  answeredInterrupts: AnsweredInterrupts;
};

const validateIncomingChatParts = ({
  message,
  persistedMessage,
  refRegistry,
  resume,
  toolCallOwnership,
  tools,
}: {
  message: RawIncomingMessage;
  persistedMessage: ValidateMessageInput["persistedMessage"];
  refRegistry: ChatRefRegistry;
  resume: AgUiResume | undefined;
  toolCallOwnership: ChatToolCallOwnership;
  tools: ChatToolMap;
}): Result<ValidatedIncomingChatParts, HandlerError<400>> => {
  const validatedParts: ChatPart[] = [];
  for (const part of message.parts) {
    if (isIncomingChatPart(part)) {
      validatedParts.push(part);
      continue;
    }
    // Assistant continuations echo the complete client-side message. Ignore
    // every client copy of server-owned presentation output; the canonical
    // persisted copies are restored below. User messages cannot carry them.
    if (message.role === "assistant" && hasServerOwnedChatPartType(part)) {
      continue;
    }
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid chat message part",
      }),
    );
  }

  const canonicalMessage =
    message.role === "assistant" && persistedMessage?.role === "assistant"
      ? chatMessageFromPersisted({
          id: message.id,
          role: persistedMessage.role,
          content: persistedMessage.content,
        })
      : null;
  const persistedParts = arrayOrEmpty(canonicalMessage?.parts);
  if (canonicalMessage !== null) {
    const continuationResult = validateContinuationToolCallIntegrity({
      incomingParts: validatedParts,
      persistedMessage: canonicalMessage,
      refRegistry,
      resume,
      toolCallOwnership,
      tools,
    });
    if (Result.isError(continuationResult)) {
      return Result.err(continuationResult.error);
    }
    const { answeredInterrupts, callsById } = continuationResult.value;
    const clientAuthoredCallIds = new Set<string>();
    for (const [callId, validatedCall] of callsById) {
      if (validatedCall.type === "transitioned") {
        clientAuthoredCallIds.add(callId);
      }
    }
    return Result.ok({
      clientAuthoredCallIds,
      parts: applyValidatedContinuationTransitions({
        incomingParts: validatedParts,
        persistedParts,
        validatedCallsById: callsById,
      }),
      answeredInterrupts,
    });
  }
  return Result.ok({
    clientAuthoredCallIds: undefined,
    parts: validatedParts,
    answeredInterrupts: NO_ANSWERED_INTERRUPTS,
  });
};

const applyValidatedContinuationTransitions = ({
  incomingParts,
  persistedParts,
  validatedCallsById,
}: {
  incomingParts: readonly ChatPart[];
  persistedParts: readonly ChatPart[];
  validatedCallsById: ReadonlyMap<string, ValidatedContinuationToolCall>;
}): ChatPart[] => {
  const transitionedCallIds = new Set<string>();
  const mergedParts = persistedParts.map((part) => {
    if (part.type === "subagent") {
      return continueStoredChatPart(
        part,
        withNestedTransitions(part, validatedCallsById),
      );
    }
    if (part.type !== "tool-call") {
      return part;
    }
    const validatedCall = validatedCallsById.get(part.id);
    if (validatedCall === undefined) {
      return continueStoredChatPart(part, canonicalizeToolCall(part));
    }
    if (validatedCall.type === "transitioned") {
      transitionedCallIds.add(part.id);
    }
    return continueStoredChatPart(part, validatedCall.call);
  });
  const resultCallIds = new Set(
    persistedParts.flatMap((part) =>
      part.type === "tool-result" ? [part.toolCallId] : [],
    ),
  );

  for (const part of incomingParts) {
    if (
      part.type !== "tool-result" ||
      resultCallIds.has(part.toolCallId) ||
      !transitionedCallIds.has(part.toolCallId)
    ) {
      continue;
    }
    if (
      !mergedParts.some(
        (candidate) =>
          candidate.type === "tool-call" && candidate.id === part.toolCallId,
      )
    ) {
      continue;
    }
    // Appended, as the client appends a result it adds, so the stored
    // message keeps the order the page showed.
    mergedParts.push({
      type: "tool-result",
      toolCallId: part.toolCallId,
      content: part.content,
      state: part.state,
      ...(part.error === undefined ? {} : { error: part.error }),
      ...(part.outcome === undefined ? {} : { outcome: part.outcome }),
    });
    resultCallIds.add(part.toolCallId);
  }

  return mergedParts;
};

type ChatSubagentPart = Extract<ChatPart, { type: "subagent" }>;

/**
 * A stored sub-agent part with each of its child's calls an answer moved
 * (`validateNestedContinuationCalls`) in its answered state, at every depth.
 * Returns `part` itself when no call inside it moved.
 */
const withNestedTransitions = (
  part: ChatSubagentPart,
  validatedCallsById: ReadonlyMap<string, ValidatedContinuationToolCall>,
): ChatSubagentPart => {
  const messages = part.subagent.messages.map((message) => ({
    ...message,
    parts: message.parts.map((child) => {
      if (child.type === "subagent") {
        return withNestedTransitions(child, validatedCallsById);
      }
      if (child.type !== "tool-call") {
        return child;
      }
      const validated = validatedCallsById.get(child.id);
      return validated?.type === "transitioned" ? validated.call : child;
    }),
  }));
  const moved = messages.some((message, index) =>
    message.parts.some(
      (child, at) => child !== part.subagent.messages.at(index)?.parts.at(at),
    ),
  );
  return moved ? { ...part, subagent: { ...part.subagent, messages } } : part;
};

/**
 * A client continuation may supply the result of an awaited interaction, but it
 * must not change which call was made or with what input: id, name, and input
 * value stay server-authored, and only output, state, and the approval response
 * may move. A harness question's call never moves: its answer is the resume
 * payload, checked against the questions its interrupt asked. Every awaited
 * call is answered only by a turn of its own executor: a call a harness on the
 * member's computer holds is answered only on that computer, a cloud call only
 * by a cloud turn.
 *
 * How the input is spelled is not part of that property. The persisted v3 part
 * keeps only the adapter-normalized input and recomputes `arguments` from it,
 * while the client echoes the raw provider text, which strict tool schemas widen
 * with nulls for absent optionals. Both are the same call, so `input` is
 * compared after applying the tool schema and resolving declared chat refs on
 * both sides. The server copy is restored onto the accepted call.
 */
type ValidatedContinuationToolCall =
  | { type: "transitioned"; call: ChatToolCallPart }
  | { type: "unchanged"; call: ChatToolCallPart };

/**
 * The interrupts a stored message awaits its member's answers to, one per
 * awaited interaction it can still answer, and the questions a harness
 * question interrupt is checked against.
 */
const awaitedInterruptsOf = ({
  answerableCallsById,
  awaitedInteractions,
  persistedMessage,
}: {
  answerableCallsById: ReadonlyMap<string, ChatToolCallPart>;
  awaitedInteractions: ReturnType<typeof memberWaitsOf>;
  persistedMessage: ChatMessage;
}) => {
  const pendingInterrupts =
    persistedMessage.metadata?.resumeSnapshot?.pendingInterrupts;
  const awaitedInterrupts: {
    interaction: (typeof awaitedInteractions)[number];
    interruptId: string;
  }[] = [];
  const harnessQuestions = new Map<
    string,
    Parameters<typeof questionReplyOf>[1]
  >();
  for (const awaited of awaitedInteractions) {
    const call = answerableCallsById.get(awaited.toolCallId);
    if (call === undefined) {
      continue;
    }
    if (awaited.type === "harness-question") {
      // The question the stored turn paused on, from its server-owned
      // resume snapshot: the request id an answer names and the questions
      // the answer is checked against.
      // A turn stored without a resume snapshot paused on no question.
      const pause =
        pendingInterrupts === undefined
          ? ({ type: "none" } as const)
          : questionInterruptOf(pendingInterrupts);
      if (pause.type !== "question" || pause.toolCallId !== call.id) {
        continue;
      }
      awaitedInterrupts.push({
        interaction: awaited,
        interruptId: pause.requestId,
      });
      harnessQuestions.set(pause.requestId, pause.questions);
      continue;
    }
    if (awaited.type === "approval") {
      if (!("approval" in call)) {
        continue;
      }
      awaitedInterrupts.push({
        interaction: awaited,
        interruptId: call.approval.id,
      });
      continue;
    }
    awaitedInterrupts.push({
      interaction: awaited,
      interruptId: `client_tool_${call.id}`,
    });
  }
  return { awaitedInterrupts, harnessQuestions };
};

const validateContinuationToolCallIntegrity = ({
  incomingParts,
  persistedMessage,
  refRegistry,
  resume,
  toolCallOwnership,
  tools,
}: {
  incomingParts: readonly ChatPart[];
  persistedMessage: ChatMessage;
  refRegistry: ChatRefRegistry;
  resume: AgUiResume | undefined;
  toolCallOwnership: ChatToolCallOwnership;
  tools: ChatToolMap;
}): Result<
  {
    answeredInterrupts: AnsweredInterrupts;
    callsById: ReadonlyMap<string, ValidatedContinuationToolCall>;
  },
  HandlerError<400>
> => {
  const canonicalCalls = persistedMessage.parts.filter(
    (part): part is ChatToolCallPart => part.type === "tool-call",
  );
  const incomingCalls = incomingParts.filter(
    (part): part is ChatToolCallPart => part.type === "tool-call",
  );
  const canonicalCallsById = new Map(
    canonicalCalls.map((call) => [call.id, call] as const),
  );
  const incomingCallsById = new Map<string, ChatToolCallPart>();
  const validatedCallsById = new Map<string, ValidatedContinuationToolCall>();
  for (const incomingCall of incomingCalls) {
    const canonicalCall = canonicalCallsById.get(incomingCall.id);
    if (canonicalCall === undefined || incomingCallsById.has(incomingCall.id)) {
      return invalidContinuationToolCall();
    }
    incomingCallsById.set(incomingCall.id, incomingCall);

    const validatedCallResult = validateContinuationToolCallTransition({
      canonicalCall,
      incomingCall,
      refRegistry,
      // A harness call is not the registry tool its name may match.
      tool: isHarnessChatToolCall(canonicalCall)
        ? undefined
        : registeredChatTool(tools, canonicalCall.name),
    });
    if (Result.isError(validatedCallResult)) {
      return Result.err(validatedCallResult.error);
    }
    validatedCallsById.set(incomingCall.id, validatedCallResult.value);
  }

  const awaitedInteractions = memberWaitsOf(persistedMessage);
  const awaitedCallIds = new Set(
    awaitedInteractions.map(({ toolCallId }) => toolCallId),
  );
  // A suspended sub-agent's calls, which the stored message holds inside its
  // `subagent` part. The client never authors that part (it is server-owned),
  // so such a call is answered only through its interrupt.
  const answerableCallsById = new Map(
    answerableToolCalls(persistedMessage.parts).map(
      (call) => [call.id, call] as const,
    ),
  );
  const nestedAwaited = awaitedInteractions.filter(
    ({ toolCallId }) => !canonicalCallsById.has(toolCallId),
  );
  if (
    answerableCallsById.size !==
      answerableToolCalls(persistedMessage.parts).length ||
    [...validatedCallsById.values()].some(
      (call) =>
        call.type === "transitioned" && !awaitedCallIds.has(call.call.id),
    ) ||
    !awaitedCallsReachable({
      answerableCallsById,
      awaitedInteractions,
      canonicalCallsById,
      incomingCallsById,
      nestedAwaited,
      resume,
      toolCallOwnership,
    })
  ) {
    return invalidContinuationToolCall();
  }
  let answeredInterrupts = NO_ANSWERED_INTERRUPTS;
  if (resume !== undefined) {
    const nestedResult = validateNestedContinuationCalls({
      nestedAwaited,
      answerableCallsById,
      refRegistry,
      resume,
    });
    if (Result.isError(nestedResult)) {
      return Result.err(nestedResult.error);
    }
    for (const [callId, validatedCall] of nestedResult.value) {
      validatedCallsById.set(callId, validatedCall);
    }
    const { awaitedInterrupts, harnessQuestions } = awaitedInterruptsOf({
      answerableCallsById,
      awaitedInteractions,
      persistedMessage,
    });
    const resumedInteractions = [...validatedCallsById.values()].flatMap(
      (validatedCall) => {
        if (validatedCall.type === "unchanged") {
          return [];
        }
        const resumed = getResumedUserInteraction({
          awaited: awaitedInteractions,
          message: { parts: [validatedCall.call], role: "assistant" },
        });
        return resumed === null
          ? []
          : [{ call: validatedCall.call, interaction: resumed }];
      },
    );
    if (
      awaitedInterrupts.length !== awaitedInteractions.length ||
      resume.length !== awaitedInterrupts.length ||
      resume.some((resolution) => {
        const awaited = awaitedInterrupts.find(
          (candidate) => candidate.interruptId === resolution.interruptId,
        );
        if (awaited === undefined) {
          return true;
        }
        const transition = resumedInteractions.find(
          ({ interaction }) =>
            interaction.toolCallId === awaited.interaction.toolCallId &&
            interaction.type === awaited.interaction.type,
        );
        if (resolution.status === "cancelled") {
          return transition !== undefined;
        }
        if (awaited.interaction.type === "harness-question") {
          const questions = harnessQuestions.get(resolution.interruptId);
          return (
            transition !== undefined ||
            questions === undefined ||
            questionReplyOf(resolution.payload, questions).type === "refused"
          );
        }
        if (transition === undefined) {
          return true;
        }
        if (awaited.interaction.type === "approval") {
          return (
            !("approval" in transition.call) ||
            !deepEquals(resolution.payload, {
              approved: transition.call.approval.approved,
            })
          );
        }
        return !deepEquals(resolution.payload, transition.call.output);
      })
    ) {
      return invalidContinuationToolCall();
    }
    answeredInterrupts = new AnsweredInterrupts(
      awaitedInterrupts.map(({ interruptId }) => interruptId),
    );
  }
  return Result.ok({ answeredInterrupts, callsById: validatedCallsById });
};

const invalidContinuationToolCall = (): Result<never, HandlerError<400>> =>
  Result.err(
    new HandlerError({
      code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
      status: 400,
      message: "Chat continuation does not match its awaited interaction",
    }),
  );

/**
 * Whether each awaited call can be answered by this continuation: a call of
 * the message itself through the client's copy of it, a call inside a
 * sub-agent run and a harness question only through their interrupt, and
 * every call only by a turn of its own executor.
 */
const awaitedCallsReachable = ({
  answerableCallsById,
  awaitedInteractions,
  canonicalCallsById,
  incomingCallsById,
  nestedAwaited,
  resume,
  toolCallOwnership,
}: {
  answerableCallsById: ReadonlyMap<string, ChatToolCallPart>;
  awaitedInteractions: readonly AwaitingUserInteraction[];
  canonicalCallsById: ReadonlyMap<string, ChatToolCallPart>;
  incomingCallsById: ReadonlyMap<string, ChatToolCallPart>;
  nestedAwaited: readonly AwaitingUserInteraction[];
  resume: AgUiResume | undefined;
  toolCallOwnership: ChatToolCallOwnership;
}): boolean =>
  awaitedInteractions.every(({ toolCallId }) => {
    const call = answerableCallsById.get(toolCallId);
    return (
      call !== undefined &&
      (!canonicalCallsById.has(toolCallId) ||
        incomingCallsById.has(toolCallId)) &&
      (isHarnessChatToolCall(call) ? "harness" : "cloud") === toolCallOwnership
    );
  }) &&
  (resume !== undefined ||
    (nestedAwaited.length === 0 &&
      awaitedInteractions.every(({ type }) => type !== "harness-question")));

const approvalResumePayloadSchema = v.strictObject({ approved: v.boolean() });
const clientToolErrorPayloadSchema = v.strictObject({
  error: v.pipe(v.string(), v.minLength(1)),
});

/**
 * The calls a suspended sub-agent awaits, each moved by its answer. The page
 * cannot author a sub-agent part (it is server-owned), so the answer is read
 * from the call's interrupt alone and applied to the stored call here,
 * through the same transition a top-level answer takes: an approval moves
 * only its decision, a client call only its output, which must be a valid
 * output of the child's tool. A call the resume cancels stays as awaited.
 */
const validateNestedContinuationCalls = ({
  answerableCallsById,
  nestedAwaited,
  refRegistry,
  resume,
}: {
  answerableCallsById: ReadonlyMap<string, ChatToolCallPart>;
  nestedAwaited: readonly AwaitingUserInteraction[];
  refRegistry: ChatRefRegistry;
  resume: AgUiResume;
}): Result<
  ReadonlyMap<string, ValidatedContinuationToolCall>,
  HandlerError<400>
> => {
  const validated = new Map<string, ValidatedContinuationToolCall>();
  for (const awaited of nestedAwaited) {
    const call = answerableCallsById.get(awaited.toolCallId);
    if (call === undefined) {
      return invalidContinuationToolCall();
    }
    const incoming = nestedAnsweredCall({ awaited, call, resume });
    if (Result.isError(incoming)) {
      return Result.err(incoming.error);
    }
    if (incoming.value === null) {
      continue;
    }
    const transition = validateContinuationToolCallTransition({
      canonicalCall: call,
      incomingCall: incoming.value,
      refRegistry,
      tool: subagentChildTool(call.name),
    });
    if (Result.isError(transition)) {
      return Result.err(transition.error);
    }
    validated.set(call.id, transition.value);
  }
  return Result.ok(validated);
};

/** The call as its resumed interrupt answers it, or `null` when the resume
 *  leaves it awaited (cancelled, or not answered: the caller refuses that). */
const nestedAnsweredCall = ({
  awaited,
  call,
  resume,
}: {
  awaited: AwaitingUserInteraction;
  call: ChatToolCallPart;
  resume: AgUiResume;
}): Result<ChatToolCallPart | null, HandlerError<400>> => {
  const kind = awaited.type;
  const interruptId = (() => {
    switch (kind) {
      case "approval":
        return "approval" in call ? call.approval.id : null;
      case "ask-user":
      case "client-tool":
        return `client_tool_${call.id}`;
      // A harness question never sits inside a sub-agent run.
      case "harness-question":
        return null;
      default:
        kind satisfies never;
        return panic(`Unhandled interaction: ${String(kind)}`);
    }
  })();
  if (interruptId === null) {
    return invalidContinuationToolCall();
  }
  const item = resume.find((entry) => entry.interruptId === interruptId);
  if (item === undefined || item.status === "cancelled") {
    return Result.ok(null);
  }
  const candidate = ((): unknown => {
    if (awaited.type === "approval") {
      const payload = v.safeParse(approvalResumePayloadSchema, item.payload);
      return payload.success && "approval" in call
        ? {
            ...call,
            approval: { ...call.approval, approved: payload.output.approved },
            state: "approval-responded",
          }
        : null;
    }
    const tool = subagentChildTool(call.name);
    if (tool === undefined) {
      return null;
    }
    // A client call that failed answers with its error, as the page's
    // interrupt sends it; any other answer is the tool's output.
    if (v.is(clientToolErrorPayloadSchema, item.payload)) {
      return { ...call, output: item.payload, state: "error" };
    }
    const output = validateToolPayload({
      payload: item.payload,
      payloadName: "output",
      schema: tool.outputSchema,
      toolName: call.name,
    });
    // Stored as the interrupt carried it, which the resume check compares.
    return Result.isOk(output)
      ? { ...call, output: item.payload, state: "complete" }
      : null;
  })();
  if (!isChatPart(candidate) || candidate.type !== "tool-call") {
    return invalidContinuationToolCall();
  }
  return Result.ok(candidate);
};

/**
 * The persisted call is the base of every continuation. This is intentionally
 * a positive projection: a client can contribute only the response fields
 * copied by `validateContinuationToolCallTransition`. New SDK or persistence fields
 * therefore remain server-owned without another denylist entry.
 */
const canonicalizeToolCall = (
  canonicalCall: ChatToolCallPart,
): ChatToolCallPart => {
  const input = canonicalCall.input;
  const argumentsText =
    input === undefined ? undefined : JSON.stringify(canonicalCall.input);
  const candidate: unknown = {
    ...canonicalCall,
    arguments:
      typeof argumentsText === "string"
        ? argumentsText
        : canonicalCall.arguments,
    ...(input === undefined ? {} : { input }),
  };
  if (!isChatPart(candidate) || candidate.type !== "tool-call") {
    panic("Canonical chat tool call violates the tool-call contract");
  }
  return candidate;
};

const canonicalToolCallBase = (
  canonicalCall: ChatToolCallPart,
): Record<string, unknown> => {
  const canonicalValue: unknown = canonicalCall;
  if (!isRecord(canonicalValue)) {
    panic("Canonical chat tool call is not an object");
  }
  const base = Object.fromEntries(
    Object.entries(CONTINUATION_TOOL_CALL_PROPERTY_DISPOSITION).flatMap(
      ([property, disposition]) =>
        disposition === "state-independent" &&
        Object.hasOwn(canonicalValue, property)
          ? [[property, canonicalValue[property]] as const]
          : [],
    ),
  );
  const input: unknown = canonicalCall.input;
  const argumentsText =
    input === undefined ? undefined : JSON.stringify(canonicalCall.input);
  return {
    ...base,
    arguments:
      typeof argumentsText === "string"
        ? argumentsText
        : canonicalCall.arguments,
    ...(input === undefined ? {} : { input }),
  };
};

/**
 * The continuation's input under the same schema that validated the stored
 * call. The browser echoes provider arguments before defaults were applied.
 * Fold placeholders before parsing, so nullable values remain values while
 * absent optional fields receive the same defaults as the stored input. Resolve
 * declared ref fields through the persistence owner so raw provider refs and
 * stored ids name the same resources without rewriting opaque input values.
 * A call with no known schema (a tool this request does not register, or one
 * without an input schema) keeps the schema-blind fold of every `null`.
 */
type NormalizeContinuationInputOptions = {
  refRegistry: ChatRefRegistry;
  tool: ChatTool | undefined;
  toolName: string;
  value: unknown;
};

const normalizeContinuationInput = ({
  refRegistry,
  tool,
  toolName,
  value,
}: NormalizeContinuationInputOptions): Result<unknown, HandlerError<400>> => {
  const input = resolveRegistryToolInputRefs({
    input: value,
    refRegistry,
    toolName,
  });
  if (tool?.inputSchema !== undefined) {
    return validateToolPayload({
      payload: withToolInputPlaceholdersOmitted(tool.inputSchema, input),
      payloadName: "input",
      schema: tool.inputSchema,
      toolName: tool.name,
    });
  }
  return Result.ok(withNullsOmitted(input));
};

const validateContinuationToolCallTransition = ({
  canonicalCall,
  incomingCall,
  refRegistry,
  tool,
}: {
  canonicalCall: ChatToolCallPart;
  incomingCall: ChatToolCallPart;
  refRegistry: ChatRefRegistry;
  tool: ChatTool | undefined;
}): Result<ValidatedContinuationToolCall, HandlerError<400>> => {
  if (incomingCall.state === canonicalCall.state) {
    return Result.ok({
      type: "unchanged",
      call: canonicalizeToolCall(canonicalCall),
    });
  }
  const incomingInput = normalizeContinuationInput({
    refRegistry,
    tool,
    toolName: canonicalCall.name,
    value: incomingCall.input,
  });
  const canonicalInput = normalizeContinuationInput({
    refRegistry,
    tool,
    toolName: canonicalCall.name,
    value: canonicalCall.input,
  });
  if (
    incomingCall.name !== canonicalCall.name ||
    Result.isError(incomingInput) ||
    Result.isError(canonicalInput) ||
    !deepEquals(incomingInput.value, canonicalInput.value)
  ) {
    return invalidContinuationToolCall();
  }
  const canonicalBase = canonicalToolCallBase(canonicalCall);

  switch (canonicalCall.state) {
    case "approval-requested": {
      if (
        incomingCall.state !== "approval-responded" ||
        !("approval" in canonicalCall) ||
        !("approval" in incomingCall) ||
        incomingCall.approval.id !== canonicalCall.approval.id ||
        incomingCall.approval.needsApproval !==
          canonicalCall.approval.needsApproval ||
        canonicalCall.approval.approved !== undefined ||
        typeof incomingCall.approval.approved !== "boolean" ||
        !deepEquals(incomingCall.output, canonicalCall.output)
      ) {
        return invalidContinuationToolCall();
      }
      const output: unknown = canonicalCall.output;
      const candidate: unknown = {
        ...canonicalBase,
        approval: {
          approved: incomingCall.approval.approved,
          id: canonicalCall.approval.id,
          needsApproval: canonicalCall.approval.needsApproval,
        },
        ...(output === undefined ? {} : { output }),
        state: incomingCall.state,
      };
      if (!isChatPart(candidate) || candidate.type !== "tool-call") {
        panic("Validated chat tool call violates the tool-call contract");
      }
      return Result.ok({ type: "transitioned", call: candidate });
    }
    case "input-complete": {
      if (
        !isBrowserResolvedChatToolCall(canonicalCall) ||
        (incomingCall.state !== "complete" && incomingCall.state !== "error")
      ) {
        return invalidContinuationToolCall();
      }
      const output: unknown = incomingCall.output;
      const candidate: unknown = {
        ...canonicalBase,
        output,
        state: incomingCall.state,
      };
      if (!isChatPart(candidate) || candidate.type !== "tool-call") {
        panic("Validated chat tool call violates the tool-call contract");
      }
      return Result.ok({ type: "transitioned", call: candidate });
    }
    case "approval-responded": {
      // The approved call the engine handed to the client: its result.
      if (
        !isApprovedClientCallAwaitingResult(canonicalCall) ||
        !("approval" in canonicalCall) ||
        (incomingCall.state !== "complete" && incomingCall.state !== "error")
      ) {
        return invalidContinuationToolCall();
      }
      const output: unknown = incomingCall.output;
      const candidate: unknown = {
        ...canonicalBase,
        approval: canonicalCall.approval,
        output,
        state: incomingCall.state,
      };
      if (!isChatPart(candidate) || candidate.type !== "tool-call") {
        panic("Validated chat tool call violates the tool-call contract");
      }
      return Result.ok({ type: "transitioned", call: candidate });
    }
    case "awaiting-input":
    case "complete":
    case "error":
    case "input-streaming":
      return invalidContinuationToolCall();
    default:
      canonicalCall.state satisfies never;
      return panic(`Unhandled tool-call state: ${String(canonicalCall.state)}`);
  }
};

const validateIncomingChatMetadata = (
  metadata: unknown,
): Result<ChatMessageMetadata | undefined, HandlerError<400>> => {
  if (metadata === undefined) {
    return Result.ok(undefined);
  }

  if (!isJsonRecord(metadata)) {
    return Result.err(invalidChatMetadataError());
  }

  const validated: ChatMessageMetadata = {};

  const anonRestorations = metadata["anonRestorations"];
  if (anonRestorations !== undefined) {
    const parsed = parseAnonRestorationsMetadata(anonRestorations);
    if (parsed === null) {
      return Result.err(invalidChatMetadataError());
    }
    validated.anonRestorations = parsed;
  }

  const mentions = metadata["mentions"];
  if (mentions !== undefined) {
    const parsed = parseMentionsMetadata(mentions);
    if (parsed === null) {
      return Result.err(invalidChatMetadataError());
    }
    validated.mentions = parsed;
  }

  const docxEditPreferences = metadata["docxEditPreferences"];
  if (docxEditPreferences !== undefined) {
    const parsed = parseDocxEditPreferencesMetadata(docxEditPreferences);
    if (parsed === null) {
      return Result.err(invalidChatMetadataError());
    }
    validated.docxEditPreferences = parsed;
  }

  const usage = metadata["usage"];
  if (usage !== undefined) {
    const parsed = parseUsageMetadata(usage);
    if (parsed === null) {
      return Result.err(invalidChatMetadataError());
    }
    validated.usage = parsed;
  }

  return Result.ok(
    isChatMessageMetadataEmpty(validated) ? undefined : validated,
  );
};

const invalidChatMetadataError = () =>
  new HandlerError({
    status: 400,
    message: "Invalid chat message metadata",
  });

const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSafeIdInput = (value: unknown): value is string =>
  typeof value === "string" && isSafeIdValue(value);

const parseAnonRestorationsMetadata = (
  value: unknown,
): ChatMessageMetadata["anonRestorations"] | null => {
  if (!isJsonRecord(value) || !Array.isArray(value["pairs"])) {
    return null;
  }

  const pairs = [];
  for (const pair of value["pairs"]) {
    if (!isJsonRecord(pair)) {
      return null;
    }
    const placeholder = pair["placeholder"];
    const original = pair["original"];
    if (typeof placeholder !== "string" || typeof original !== "string") {
      return null;
    }
    pairs.push({ placeholder, original });
  }

  return { pairs };
};

const parseMentionsMetadata = (
  value: unknown,
): ChatMessageMetadata["mentions"] | null => {
  if (
    !isJsonRecord(value) ||
    !Array.isArray(value["mentions"]) ||
    value["mentions"].length > CHAT_RICH_PART_LIMITS.mentionsMax
  ) {
    return null;
  }

  const mentions: NonNullable<ChatMessageMetadata["mentions"]>["mentions"] = [];
  for (const mention of value["mentions"]) {
    if (!isJsonRecord(mention)) {
      return null;
    }
    const category = mention["category"];
    const id = mention["id"];
    const label = mention["label"];
    if (
      !isSafeIdInput(id) ||
      typeof label !== "string" ||
      (category !== "entity" && category !== "workspace")
    ) {
      return null;
    }
    if (category === "workspace") {
      const resourceValue = mention["resource"];
      const parsedResource = parseResourceRef(resourceValue);
      if (
        (resourceValue !== undefined && parsedResource === null) ||
        (parsedResource !== null &&
          (parsedResource.type !== RESOURCE_TYPE.WORKSPACE ||
            parsedResource.id !== id))
      ) {
        return null;
      }
      mentions.push({
        category,
        id,
        label,
        resource:
          parsedResource ??
          resourceRef({
            type: RESOURCE_TYPE.WORKSPACE,
            id: brandPersistedWorkspaceId(id),
          }),
      });
      continue;
    }
    const workspaceId = mention["workspaceId"];
    if (workspaceId !== null && !isSafeIdInput(workspaceId)) {
      return null;
    }
    const resourceValue = mention["resource"];
    const parsedResource = parseResourceRef(resourceValue);
    if (
      (resourceValue !== undefined && parsedResource === null) ||
      (parsedResource !== null &&
        (parsedResource.type !== RESOURCE_TYPE.ENTITY ||
          parsedResource.id !== id))
    ) {
      return null;
    }
    mentions.push({
      category,
      id,
      label,
      resource:
        parsedResource ??
        resourceRef({
          type: RESOURCE_TYPE.ENTITY,
          id: brandPersistedEntityId(id),
        }),
      workspaceId,
    });
  }

  return { mentions };
};

const parseDocxEditPreferencesMetadata = (
  value: unknown,
): ChatMessageMetadata["docxEditPreferences"] | null => {
  if (!isJsonRecord(value)) {
    return null;
  }

  const editApplyMode = value["editApplyMode"];
  const docxEditRepresentation = value["docxEditRepresentation"];
  if (
    editApplyMode !== undefined &&
    editApplyMode !== "manual" &&
    editApplyMode !== "auto"
  ) {
    return null;
  }
  if (
    docxEditRepresentation !== undefined &&
    docxEditRepresentation !== "tracked-changes" &&
    docxEditRepresentation !== "direct"
  ) {
    return null;
  }
  if (editApplyMode === undefined && docxEditRepresentation === undefined) {
    return null;
  }

  return {
    ...(editApplyMode === undefined ? {} : { editApplyMode }),
    ...(docxEditRepresentation === undefined ? {} : { docxEditRepresentation }),
  };
};

const parseUsageMetadata = (
  value: unknown,
): ChatMessageMetadata["usage"] | null => {
  if (!isJsonRecord(value)) {
    return null;
  }

  const completionTokens = value["completionTokens"];
  const promptTokens = value["promptTokens"];
  const totalTokens = value["totalTokens"];
  if (
    typeof completionTokens !== "number" ||
    typeof promptTokens !== "number" ||
    typeof totalTokens !== "number"
  ) {
    return null;
  }

  const usage: NonNullable<ChatMessageMetadata["usage"]> = {
    completionTokens,
    promptTokens,
    totalTokens,
  };
  const completionTokensDetails = value["completionTokensDetails"];
  if (completionTokensDetails === undefined) {
    return usage;
  }
  if (!isJsonRecord(completionTokensDetails)) {
    return null;
  }
  const reasoningTokens = completionTokensDetails["reasoningTokens"];
  if (reasoningTokens !== undefined) {
    if (typeof reasoningTokens !== "number") {
      return null;
    }
    usage.completionTokensDetails = { reasoningTokens };
  }
  return usage;
};

/**
 * Why a message's tool parts were refused, and where. `foreign-call` is a
 * call of the other owner, `repeated-call` a second call under an id,
 * `unmatched-result` a result of no call; `invalid-call` is a call, or a
 * result of it, that fails its own checks.
 */
type ToolPartRefusal = {
  type: "foreign-call" | "invalid-call" | "repeated-call" | "unmatched-result";
  index: number;
  toolCallId: string;
  error: HandlerError<400>;
};

type CheckToolCallPartsOptions = {
  allowPartialInput?: boolean;
  allowDeferredServerInput?: boolean;
  /**
   * The calls to check; `undefined` checks every one. The rest are the
   * server's own stored copies, valid against the tools of the run that
   * wrote them, which this turn need not offer. Their owner is checked too:
   * one message holds the calls of one executor.
   */
  judgedCallIds?: ReadonlySet<string> | undefined;
  message: ChatMessage;
  /** Whose calls the validated ones must be; see `ChatToolCallOwnership`. */
  ownership: ChatToolCallOwnership;
  tools: ChatToolMap;
};

const checkToolCallParts = ({
  allowPartialInput = false,
  allowDeferredServerInput = false,
  judgedCallIds,
  message,
  ownership,
  tools,
}: CheckToolCallPartsOptions): Result<ChatPart[], ToolPartRefusal> => {
  const toolCallsById = new Map<string, ValidatedToolCallPart>();
  const serverAuthoredCallIds = new Set<string>();
  const parts: ChatPart[] = [];
  const awaitedCallIds = new Set(
    memberWaitsOf(message).map(({ toolCallId }) => toolCallId),
  );
  const firstAwaitedIndex = message.parts.findIndex(
    (part) => part.type === "tool-call" && awaitedCallIds.has(part.id),
  );

  for (const [index, part] of message.parts.entries()) {
    if (part.type === "tool-call") {
      if (toolCallsById.has(part.id) || serverAuthoredCallIds.has(part.id)) {
        return Result.err({
          type: "repeated-call",
          index,
          toolCallId: part.id,
          error: new HandlerError({
            code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
            status: 400,
            message: `Duplicate chat tool call id: ${part.id}`,
          }),
        });
      }

      const owned = checkToolCallOwner({ ownership, part });
      if (Result.isError(owned)) {
        return Result.err({
          type: "foreign-call",
          index,
          toolCallId: part.id,
          error: owned.error,
        });
      }

      if (judgedCallIds !== undefined && !judgedCallIds.has(part.id)) {
        serverAuthoredCallIds.add(part.id);
        parts.push(part);
        continue;
      }

      const toolCallResult =
        owned.value === "harness"
          ? Result.ok<ValidatedToolCallPart>({
              type: "harness",
              name: part.name,
              part,
            })
          : validateToolCallPart({
              allowPartialInput,
              allowDeferredServerInput:
                allowDeferredServerInput &&
                firstAwaitedIndex !== -1 &&
                index > firstAwaitedIndex,
              part,
              tools,
            });
      if (Result.isError(toolCallResult)) {
        return Result.err({
          type: "invalid-call",
          index,
          toolCallId: part.id,
          error: toolCallResult.error,
        });
      }

      toolCallsById.set(part.id, toolCallResult.value);
      parts.push(toolCallResult.value.part);
      continue;
    }

    if (
      part.type !== "tool-result" ||
      serverAuthoredCallIds.has(part.toolCallId)
    ) {
      parts.push(part);
      continue;
    }

    const toolResult = validateToolResultPart({
      part,
      toolCallsById,
      tools,
    });
    if (Result.isError(toolResult)) {
      return Result.err({
        type: toolCallsById.has(part.toolCallId)
          ? "invalid-call"
          : "unmatched-result",
        index,
        toolCallId: part.toolCallId,
        error: toolResult.error,
      });
    }
    parts.push(part);
  }
  return Result.ok(parts);
};

export const validateToolCallParts = (
  options: CheckToolCallPartsOptions,
): Result<ChatPart[], HandlerError<400>> =>
  checkToolCallParts(options).mapError(({ error }) => error);

type GeneratedToolCallParts = {
  parts: ChatPart[];
  /** The parts that failed their checks, for the caller to report. */
  refused: ToolPartRefusal[];
};

/** No registry tool describes a call a harness ran. */
const NO_REGISTRY_TOOLS: ChatToolMap = {};

type SettleGeneratedToolCallPartsOptions = Omit<
  CheckToolCallPartsOptions,
  "judgedCallIds" | "ownership" | "tools"
> &
  (
    | {
        ownership: Extract<ChatToolCallOwnership, "cloud">;
        /**
         * The stored answer the run went on with; absent when it started one.
         * The run worked on a copy prepared for its provider.
         */
        stored?: Pick<ChatMessage, "parts"> | undefined;
        tools: ChatToolMap;
      }
    /**
     * A harness reports what became of its own calls, so the run's copy is
     * the only one, and no registry tool describes them.
     */
    | { ownership: Extract<ChatToolCallOwnership, "harness"> }
  );

/** A call among a message's parts, and the results it has there. */
type CallWithResults = {
  call: ChatToolCallPart;
  results: ChatToolResultPart[];
};

/** Each call among `parts` by id; the first call under an id counts, since a
 *  second one is left out. */
const callsWithResults = (
  parts: readonly ChatPart[],
): ReadonlyMap<string, CallWithResults> => {
  const calls = new Map<string, CallWithResults>();
  for (const part of parts) {
    if (part.type === "tool-call" && !calls.has(part.id)) {
      calls.set(part.id, { call: part, results: [] });
    }
  }
  for (const part of parts) {
    if (part.type === "tool-result") {
      calls.get(part.toolCallId)?.results.push(part);
    }
  }
  return calls;
};

/** Whether a call and its results are whole: a run may still add to one that
 *  is not, without a change of state. */
const isAtRest = ({ call, results }: CallWithResults): boolean =>
  TOOL_CALL_VALIDATION[call.state] !== "incomplete" &&
  results.every(({ state }) => TOOL_RESULT_VALIDATION[state] !== "incomplete");

const isUnmoved = (stored: CallWithResults, now: CallWithResults): boolean =>
  isAtRest(stored) &&
  stored.call.state === now.call.state &&
  stored.results.length === now.results.length &&
  stored.results.every(
    ({ state }, index) => state === now.results.at(index)?.state,
  );

/**
 * `parts` with every call the run left where it was as the thread stores it,
 * its results included, and the ids of the calls the run made or moved. A run
 * works on a copy prepared for its provider, so its copy of a call it did not
 * touch says nothing new.
 */
const withStoredCalls = (
  parts: readonly ChatPart[],
  stored: readonly ChatPart[],
): { movedCallIds: ReadonlySet<string>; parts: ChatPart[] } => {
  const storedCalls = callsWithResults(stored);
  const movedCallIds = new Set<string>();
  const storedPartOf = new Map<ChatPart, ChatPart>();
  for (const [id, now] of callsWithResults(parts)) {
    const before = storedCalls.get(id);
    if (before === undefined || !isUnmoved(before, now)) {
      movedCallIds.add(id);
      continue;
    }
    storedPartOf.set(now.call, before.call);
    for (const [index, result] of before.results.entries()) {
      storedPartOf.set(now.results.at(index) ?? result, result);
    }
  }
  return {
    movedCallIds,
    parts: parts.map((part) => storedPartOf.get(part) ?? part),
  };
};

/**
 * What a run produced, in the form it is stored. Its answer has already
 * reached the member, so a call that fails its checks never loses it: the
 * call is closed as an error (`closeRefusedCall`), and a second call under an
 * id or a result of no call is left out. Only a call of the other owner
 * refuses the message. A call of the stored answer that a cloud run did not
 * move is kept as stored.
 */
export const settleGeneratedToolCallParts = (
  options: SettleGeneratedToolCallPartsOptions,
): Result<GeneratedToolCallParts, HandlerError<400>> => {
  const refused: ToolPartRefusal[] = [];
  const closed = new Set<string>();
  const generated =
    options.ownership === "cloud" && options.stored !== undefined
      ? withStoredCalls(options.message.parts, options.stored.parts)
      : { movedCallIds: undefined, parts: options.message.parts };
  let { parts } = generated;
  for (;;) {
    const checked = checkToolCallParts({
      tools: NO_REGISTRY_TOOLS,
      ...options,
      judgedCallIds: generated.movedCallIds,
      message: { ...options.message, parts },
    });
    if (Result.isOk(checked)) {
      return Result.ok({ parts: checked.value, refused });
    }
    const refusal = checked.error;
    refused.push(refusal);
    switch (refusal.type) {
      case "foreign-call":
        return Result.err(refusal.error);
      case "repeated-call":
      case "unmatched-result":
        parts = parts.filter((_, index) => index !== refusal.index);
        break;
      case "invalid-call":
        if (closed.has(refusal.toolCallId)) {
          return panic("A closed chat tool call failed its checks");
        }
        closed.add(refusal.toolCallId);
        parts = closeRefusedCall(parts, refusal.toolCallId);
        break;
      default:
        refusal.type satisfies never;
        return panic(`Unhandled tool part refusal: ${String(refusal.type)}`);
    }
  }
};

/**
 * Who ran a call, checked against whose calls the message carries. A harness
 * call in a cloud turn, or a cloud call in a harness turn, is refused: the
 * first would store work the API never ran under a name the registry trusts,
 * the second would send an answer to an executor that does not hold the call.
 * Nothing in the chat tool registry describes a harness call, whatever its
 * name, and the API never runs one: it is stored as the harness reported it,
 * and storing proves its input and output are JSON.
 */
const checkToolCallOwner = ({
  ownership,
  part,
}: {
  ownership: ChatToolCallOwnership;
  part: ChatToolCallPart;
}): Result<ChatToolCallOwnership, HandlerError<400>> => {
  if (isHarnessChatToolCall(part) === (ownership === "harness")) {
    return Result.ok(ownership);
  }
  switch (ownership) {
    case "cloud":
      return Result.err(
        new HandlerError({
          code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
          status: 400,
          message: `Chat tool call ran on a computer, not in this turn: ${part.id}`,
        }),
      );
    case "harness":
      return Result.err(
        new HandlerError({
          code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
          status: 400,
          message: `Chat tool call is not one the computer ran: ${part.id}`,
        }),
      );
    default:
      ownership satisfies never;
      return panic(`Unknown chat tool call ownership: ${String(ownership)}`);
  }
};

const validateToolCallPart = ({
  allowPartialInput,
  allowDeferredServerInput,
  part,
  tools,
}: {
  allowPartialInput: boolean;
  allowDeferredServerInput: boolean;
  part: ChatToolCallPart;
  tools: ChatToolMap;
}): Result<ValidatedToolCallPart, HandlerError<400>> => {
  const tool = registeredChatTool(tools, part.name);
  const validation = TOOL_CALL_VALIDATION[part.state];
  if (validation === "error") {
    return validateErrorToolCallPart({ part, tool });
  }
  if (tool === undefined) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Unknown chat tool: ${part.name}`,
      }),
    );
  }

  // Calls queued behind approval reach SDK input validation only on resume.
  if (
    (allowPartialInput && validation === "incomplete") ||
    (allowDeferredServerInput &&
      part.state === "input-complete" &&
      isServerChatToolCall(part) &&
      part.output === undefined)
  ) {
    if (allowDeferredServerInput && part.input !== undefined) {
      const parsed = parseToolArguments(part.arguments);
      if (Result.isError(parsed)) {
        return Result.err(parsed.error);
      }
      const agreement = validateToolInputAgreement({
        parsedArguments: parsed.value,
        part,
        schema: tool.inputSchema,
      });
      if (Result.isError(agreement)) {
        return Result.err(agreement.error);
      }
    }
    return Result.ok({
      type: "schema",
      name: part.name,
      output: { type: "absent" },
      part,
    });
  }

  const validatedInputResult = validateToolCallInput({ part, tool });
  if (Result.isError(validatedInputResult)) {
    return Result.err(validatedInputResult.error);
  }
  const validatedInput = validatedInputResult.value;

  if (part.output === undefined) {
    return Result.ok({
      type: "schema",
      name: part.name,
      output: { type: "absent" },
      part: withValidatedToolPayload({
        part,
        payload: { type: "input-only", input: validatedInput },
      }),
    });
  }

  const outputResult = validateToolPayload({
    payload: part.output,
    payloadName: "output",
    schema: tool.outputSchema,
    toolName: part.name,
  });
  if (Result.isError(outputResult)) {
    return Result.err(outputResult.error);
  }
  if (part.name === ASK_USER_TOOL_NAME) {
    const agreement = validateAskUserAnswers({
      input: validatedInput,
      output: outputResult.value,
    });
    if (Result.isError(agreement)) {
      return Result.err(agreement.error);
    }
  }
  return Result.ok({
    type: "schema",
    name: part.name,
    output: { type: "present", value: outputResult.value },
    part: withValidatedToolPayload({
      part,
      payload: {
        type: "input-output",
        input: validatedInput,
        output: outputResult.value,
      },
    }),
  });
};

/** Answers the schema accepts can still tick values a question never
 *  offered; the check needs the call's questions beside its answers. */
const validateAskUserAnswers = ({
  input,
  output,
}: {
  input: unknown;
  output: unknown;
}): Result<void, HandlerError<400>> => {
  if (!v.is(askUserInputSchema, input) || !v.is(askUserOutputSchema, output)) {
    return panic(
      "ask-user payload passed its tool schema but not its contract",
    );
  }
  const refusal = askUserOutputRefusal(input.questions, output);
  if (refusal === null) {
    return Result.ok();
  }
  return Result.err(
    new HandlerError({
      code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
      status: 400,
      message: `Invalid answers for ${ASK_USER_TOOL_NAME}: ${refusal}`,
    }),
  );
};

/** A call's input in the form its tool's schema gives it, or why not
 *  (`validateCanonicalToolInput`). */
const validateToolCallInput = ({
  part,
  tool,
}: {
  part: ChatToolCallPart;
  tool: ChatTool;
}): Result<unknown, HandlerError<400>> => {
  const argumentsResult = parseToolArguments(part.arguments);
  if (Result.isError(argumentsResult)) {
    return Result.err(argumentsResult.error);
  }
  return validateCanonicalToolInput({
    parsedArguments: argumentsResult.value,
    part,
    schema: tool.inputSchema,
  });
};

/**
 * A call the engine answered with an error never ran, and the model was
 * handed that error, so the call is turn data whatever its input: the model
 * may have sent arguments the tool's schema rejects, or named a tool the run
 * does not register, and then gone on to recover. Input the schema accepts is
 * stored canonical, as for any call. Other input is stored exactly as the
 * model sent it, since every later request replays it to the model. Parsed
 * JSON objects stay visible as `input`; v3 storage retains the exact raw
 * `arguments` alongside them when serialization differs. Primitives and
 * malformed JSON remain raw-only. The error output must still be well formed.
 */
const validateErrorToolCallPart = ({
  part,
  tool,
}: {
  part: ChatToolCallPart;
  tool: ChatTool | undefined;
}): Result<ValidatedToolCallPart, HandlerError<400>> => {
  const errorOutputResult = validateToolCallErrorOutput(part);
  if (Result.isError(errorOutputResult)) {
    return Result.err(errorOutputResult.error);
  }
  const output = errorOutputResult.value;
  const canonicalInput =
    tool === undefined ? undefined : validateToolCallInput({ part, tool });
  const input =
    canonicalInput !== undefined && Result.isOk(canonicalInput)
      ? { type: "present" as const, value: canonicalInput.value }
      : failedToolInput(part.arguments);
  const call: Record<string, unknown> = { ...part };
  const candidate: unknown = {
    ...Object.fromEntries(
      Object.entries(call).filter(
        ([key]) => key !== "input" && key !== "output",
      ),
    ),
    ...(input.type === "present" ? { input: input.value } : {}),
    ...(output.type === "denied" ? { output: output.output } : {}),
    ...(output.type === "error" && output.error !== undefined
      ? { output: { error: output.error } }
      : {}),
  };
  if (!isChatPart(candidate) || candidate.type !== "tool-call") {
    return panic("A failed chat tool call violates the tool-call contract");
  }
  switch (output.type) {
    case "denied":
      return Result.ok({
        type: "denied",
        name: part.name,
        output: output.output,
        part: candidate,
      });
    case "error":
      return Result.ok({
        type: "error",
        name: part.name,
        error: output.error,
        part: candidate,
      });
    default:
      output satisfies never;
      return panic(`Unhandled tool failure output: ${String(output)}`);
  }
};

/** Preserve the SDK's parsed input for a failed call without claiming that
 *  it meets the tool schema. Its terminal error prevents execution. */
const failedToolInput = (
  argumentsText: string,
): { type: "absent" } | { type: "present"; value: object } => {
  const parsed = Result.try((): unknown => parseJsonUnknown(argumentsText));
  return Result.isOk(parsed) &&
    typeof parsed.value === "object" &&
    parsed.value !== null
    ? { type: "present", value: parsed.value }
    : { type: "absent" };
};

type ValidatedToolFailureOutput =
  | { type: "error"; error: string | undefined }
  | { type: "denied"; output: DeniedToolOutput };

const validateToolCallErrorOutput = (
  part: ChatToolCallPart,
): Result<ValidatedToolFailureOutput, HandlerError<400>> => {
  const output: unknown = part.output;
  if (output === undefined) {
    return Result.ok({ type: "error", error: undefined });
  }
  // Denial is an approval decision, not a failed server execution. The SDK
  // preserves its decision payload on the call and the paired result.
  if (isDeclinedChatToolCall(part) && isDeniedToolOutput(output)) {
    return Result.ok({ type: "denied", output });
  }
  if (
    typeof output !== "object" ||
    output === null ||
    !("error" in output) ||
    typeof output.error !== "string" ||
    output.error.length === 0
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Invalid chat tool call error output: ${part.id}`,
      }),
    );
  }
  return Result.ok({ type: "error", error: output.error });
};

const validateToolResultPart = ({
  part,
  toolCallsById,
  tools,
}: {
  part: ChatToolResultPart;
  toolCallsById: Map<string, ValidatedToolCallPart>;
  tools: ChatToolMap;
}): Result<void, HandlerError<400>> => {
  const validation = TOOL_RESULT_VALIDATION[part.state];
  if (validation === "incomplete") {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Incomplete chat tool result: ${part.toolCallId}`,
      }),
    );
  }

  const toolCall = toolCallsById.get(part.toolCallId);
  if (toolCall === undefined) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Chat tool result has no matching call: ${part.toolCallId}`,
      }),
    );
  }
  if (toolCall.type === "harness") {
    // What the harness reported, success or failure, is the result.
    return Result.ok();
  }

  if (validation === "error") {
    if (toolCall.type === "schema") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Chat tool result state does not match call: ${part.toolCallId}`,
        }),
      );
    }
    return validateToolErrorResult(part, toolCall);
  }

  if (toolCall.type !== "schema" || toolCall.output.type === "absent") {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Chat tool result has no paired output: ${part.toolCallId}`,
      }),
    );
  }

  const tool = registeredChatTool(tools, toolCall.name);
  if (tool === undefined) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Unknown chat tool: ${toolCall.name}`,
      }),
    );
  }

  const contentResult = parseToolResultContent(part.content);
  if (Result.isError(contentResult)) {
    return Result.err(contentResult.error);
  }

  const outputResult = validateToolPayload({
    payload: contentResult.value,
    payloadName: "result",
    schema: tool.outputSchema,
    toolName: toolCall.name,
  });
  if (Result.isError(outputResult)) {
    return Result.err(outputResult.error);
  }

  if (!deepEquals(outputResult.value, toolCall.output.value)) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Chat tool result does not match output for ${toolCall.name}`,
      }),
    );
  }

  return Result.ok();
};

const validateToolErrorResult = (
  part: ChatToolResultPart,
  toolCall: Extract<ValidatedToolCallPart, { type: "error" | "denied" }>,
): Result<void, HandlerError<400>> => {
  const contentResult = parseToolResultContent(part.content);
  if (Result.isError(contentResult)) {
    return Result.err(contentResult.error);
  }

  switch (toolCall.type) {
    case "denied": {
      if (
        part.outcome === "denied" &&
        part.error === undefined &&
        deepEquals(contentResult.value, toolCall.output)
      ) {
        return Result.ok();
      }
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Invalid chat tool denial result: ${part.toolCallId}`,
        }),
      );
    }
    case "error":
      break;
    default:
      toolCall satisfies never;
      return panic(`Unhandled tool failure: ${String(toolCall)}`);
  }

  // A denied result rebuilt from AG-UI history carries the approval decision
  // as content, rather than the server execution error envelope.
  const content = contentResult.value;
  if (
    part.outcome === "denied" &&
    isDeclinedChatToolCall(toolCall.part) &&
    isDeniedToolOutput(content) &&
    part.error === undefined
  ) {
    return Result.ok();
  }

  if (
    !part.error ||
    (toolCall.error !== undefined && toolCall.error !== part.error)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Invalid chat tool error result: ${part.toolCallId}`,
      }),
    );
  }

  // TanStack currently emits two error-result encodings that can both return
  // on an assistant continuation: client-executed failures carry `null`
  // content plus `error`, while server-executed failures carry the same error
  // in both fields. Accept only those exact shapes so a persisted server error
  // can round-trip without widening the boundary to arbitrary content.
  if (contentResult.value === null) {
    return Result.ok();
  }
  if (
    typeof contentResult.value === "object" &&
    Object.keys(contentResult.value).length === 1 &&
    "error" in contentResult.value &&
    contentResult.value.error === part.error
  ) {
    return Result.ok();
  }

  return Result.err(
    new HandlerError({
      status: 400,
      message: `Invalid chat tool error result: ${part.toolCallId}`,
    }),
  );
};

const parseToolArguments = (
  value: string,
): Result<unknown, HandlerError<400>> => {
  const parsed = Result.try({
    try: () => parseJsonUnknown(value),
    catch: (cause) =>
      new HandlerError({
        status: 400,
        message: "Invalid chat tool arguments",
        cause,
      }),
  });
  if (Result.isError(parsed)) {
    return Result.err(parsed.error);
  }

  const parsedValue = parsed.value;
  return Result.ok(
    parsedValue !== null && typeof parsedValue === "object" ? parsedValue : {},
  );
};

const parseToolResultContent = (
  content: ChatToolResultPart["content"],
): Result<unknown, HandlerError<400>> => {
  if (typeof content !== "string") {
    return Result.ok(content);
  }

  const parsed = Result.try({
    try: () => parseJsonUnknown(content),
    catch: () => content,
  });
  if (Result.isError(parsed)) {
    return Result.ok(content);
  }
  return Result.ok(parsed.value);
};

const parseJsonUnknown = (value: string): unknown => JSON.parse(value);

/**
 * The one copy of a tool call's input that is validated against the tool
 * schema and persisted.
 *
 * A strict provider schema widens every optional field to nullable, so the raw
 * `arguments` text spells an absent optional as `null`. Chat's provider stream
 * folds that back before it attaches `input` to the call
 * (`withModelPlaceholdersOmitted`), but the text keeps the provider's
 * spelling, and the tool schema's `optional` fields admit absence, not
 * `null`. So `input` is the canonical copy: the text must agree with it once
 * both are folded by that same rule, and only `input` meets the schema. A part
 * with no `input` (rebuilt by a client, or persisted before adapters attached
 * one) has only the text, which is folded the same way and then is the input,
 * so a call has one canonical spelling whichever copy arrived. The rule reads
 * the schema, so a `null` the schema admits (a nullable field) stays.
 */
/**
 * A model's tool input under the placeholder rule chat's provider stream
 * applies (`withDeclaredToolInput`), read off the JSON Schema the provider
 * was handed for the tool.
 */
const withToolInputPlaceholdersOmitted = (
  schema: unknown,
  value: unknown,
): unknown =>
  withModelPlaceholdersOmitted(
    isStandardSchema(schema) ? convertSchemaToJsonSchema(schema) : schema,
    value,
  );

const validateCanonicalToolInput = ({
  parsedArguments,
  part,
  schema,
}: {
  parsedArguments: unknown;
  part: ChatToolCallPart;
  schema: unknown;
}): Result<unknown, HandlerError<400>> => {
  if (part.input === undefined) {
    return validateToolPayload({
      payload: withToolInputPlaceholdersOmitted(schema, parsedArguments),
      payloadName: "arguments",
      schema,
      toolName: part.name,
    });
  }
  const agreement = validateToolInputAgreement({
    parsedArguments,
    part,
    schema,
  });
  if (Result.isError(agreement)) {
    return Result.err(agreement.error);
  }
  return validateToolPayload({
    payload: part.input,
    payloadName: "input",
    schema,
    toolName: part.name,
  });
};

const validateToolInputAgreement = ({
  parsedArguments,
  part,
  schema,
}: {
  parsedArguments: unknown;
  part: ChatToolCallPart;
  schema: unknown;
}): Result<void, HandlerError<400>> => {
  if (
    !deepEquals(
      withToolInputPlaceholdersOmitted(schema, parsedArguments),
      withToolInputPlaceholdersOmitted(schema, part.input),
    )
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Chat tool input does not match arguments for ${part.name}`,
      }),
    );
  }
  return Result.ok();
};

const validateToolPayload = ({
  payload,
  payloadName,
  schema,
  toolName,
}: {
  payload: unknown;
  payloadName: "arguments" | "input" | "output" | "result";
  schema: unknown;
  toolName: string;
}): Result<unknown, HandlerError<400>> => {
  if (schema === undefined || !isStandardSchema(schema)) {
    return Result.ok(payload);
  }

  const validated = Result.try({
    try: () => parseWithStandardSchema(schema, payload),
    catch: (cause) =>
      new HandlerError({
        status: 400,
        message: `Invalid chat tool ${payloadName} for ${toolName}`,
        cause,
      }),
  });
  if (Result.isError(validated)) {
    return Result.err(validated.error);
  }
  return Result.ok(validated.value);
};

type ParseMessageProps = {
  accessibleWorkspaceIds: SafeId<"workspace">[];
  message: PersistableChatMessage;
};

type ParseMessageResult = {
  mentions: ChatMention[];
  message: PersistableChatMessage;
};

export const parseMessage = ({
  accessibleWorkspaceIds,
  message,
}: ParseMessageProps): ParseMessageResult => {
  if (message.role !== "user") {
    return {
      message,
      mentions: [],
    };
  }

  const normalizedParts: ChatPart[] = [];
  const mentions: ChatMention[] = [];

  for (const part of message.parts) {
    // Pasted text is plain text, rather than editor HTML; preserve it verbatim.
    if (isChatPastedTextPart(part)) {
      normalizedParts.push(part);
      continue;
    }
    if (isChatTextPart(part)) {
      const normalizedText = normalizeChatMessageHtml(
        part.content,
        accessibleWorkspaceIds,
      );

      const remainingMentionCapacity =
        CHAT_RICH_PART_LIMITS.mentionsMax - mentions.length;
      if (remainingMentionCapacity > 0) {
        pushEach(
          mentions,
          normalizedText.mentions.slice(0, remainingMentionCapacity),
        );
      }
      normalizedParts.push({
        ...part,
        content: normalizedText.text,
      });
      continue;
    }

    normalizedParts.push(part);
  }

  return {
    message: {
      ...message,
      parts: normalizedParts,
    },
    mentions,
  };
};

/**
 * Refuses a user message that would reach the provider with nothing to read:
 * its text normalizes to whitespace (an empty paragraph, a lone line break, a
 * reference chip the sender may not see) and it carries no attachment. Run on
 * the normalized message, before the turn creates or changes anything, so
 * the refusal stores nothing and calls no provider.
 */
export const requireUserMessageContent = (
  message: Pick<PersistableChatMessage, "parts" | "role">,
): Result<void, HandlerError<422>> => {
  if (
    message.role !== "user" ||
    v.is(chatUserMessageContentSchema, message.parts)
  ) {
    return Result.ok();
  }
  return Result.err(
    new HandlerError({
      code: CHAT_MESSAGE_EMPTY_ERROR_CODE,
      status: 422,
      message: "Chat message has no text or attachment",
      hint: "Send text or attach a file.",
      retryable: false,
    }),
  );
};
