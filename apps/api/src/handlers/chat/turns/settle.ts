import { panic, Result } from "better-result";
import { deepEquals } from "bun";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import {
  isHarnessChatToolCall,
  isServerChatToolCall,
} from "@stll/api-contract/chat";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  attachTerminalTurnOutcome,
  chatMessageFromPersisted,
  isChatPart,
  synchronizeToolResultContent,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import {
  finalizeAssistantTurn,
  releaseAssistantTurn,
} from "@/api/handlers/chat/chat-message-persistence";
import type { FlushChatSearchRepairs } from "@/api/handlers/chat/chat-message-persistence";
import {
  chatRefsWrittenIn,
  toolCallIdsOf,
} from "@/api/handlers/chat/chat-refs-shown";
import {
  type ChatToolCallOwnership,
  settleGeneratedToolCallParts,
} from "@/api/handlers/chat/chat-schema";
import {
  type ChatTurnExecution,
  ChatTurnNotOwnedError,
  ChatTurnStopRequestedError,
  USER_STOP_OUTCOME,
} from "@/api/handlers/chat/chat-turn-persistence";
import type {
  ChatTurnStoredSettlement,
  ReleasedTurnPersistence,
} from "@/api/handlers/chat/chat-turn-run";
import {
  ChatTurnRefusedToolCallError,
  isStoppedOutcome,
} from "@/api/handlers/chat/chat-turn-settlement";
import type { ChatTurnFailureCode } from "@/api/handlers/chat/chat-turn-state";
import { computeAssistantTurnWorkspaceIds } from "@/api/handlers/chat/data-scope";
import { loadWindowedThreadHistory } from "@/api/handlers/chat/history-window";
import type { MessagePersistencePlan } from "@/api/handlers/chat/persist-message";
import type {
  StreamChatFinishEvent,
  StreamChatReleaseEvent,
} from "@/api/handlers/chat/stream-chat";
import {
  intersectAccessibleWorkspaceIds,
  resolveToolWorkspaceIds,
} from "@/api/handlers/chat/tools/authorized-workspace-ids";
import type { ChatTurnOffer } from "@/api/handlers/chat/tools/chat-turn-offer";
import { resolveRegistryToolInputRefs } from "@/api/handlers/chat/tools/registry-adapter/input-ref-hydration";
import { resolveRegistryToolOutputRefs } from "@/api/handlers/chat/tools/registry-adapter/output-ref-resolution";
import {
  callIdOf,
  type StoredShare,
  storedShareOf,
} from "@/api/handlers/chat/turns/continued-answer";
import type {
  ChatMessage,
  ChatPart,
  ChatTurnOutcome,
  PersistableChatMessage,
  PersistableChatMessageCandidate,
} from "@/api/handlers/chat/types";
import { arrayOrEmpty } from "@/api/lib/array";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SessionMemberCaller } from "@/api/lib/auth/member-caller";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  CHAT_REF_ENCODING,
  type ChatEntityRefContext,
  type ChatRefBinding,
  type ChatRefContext,
  type ChatRefEncoding,
  type ChatUnresolvedInputRefContext,
  getChatRefBindings,
} from "@/api/lib/chat/ref-token";
import {
  type ChatThreadNamesRead,
  readChatThreadNames,
} from "@/api/lib/chat/thread-names";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/**
 * Everything storing a streamed turn's answer reads, as explicit inputs. The
 * request that started the turn supplies them while it owns the turn
 * (`send-message.ts`); a task that takes over a turn it did not start reads
 * them from the turn's stored rows (`loadStoredTurnSettlement`). One shape
 * for both, so the answer is validated, its refs resolved, the thread's
 * scope widened and the turn settled the same way whoever stores it.
 */
export type StreamedTurnSettlementContext = {
  turn: {
    execution: ChatTurnExecution;
    threadId: SafeId<"chatThread">;
    userId: SafeId<"user">;
    /** The thread's matter; null for a chat outside one. */
    workspaceId: SafeId<"workspace"> | null;
    /** The stored answer the run continues; absent when it starts one. */
    owningAssistantMessage: PersistableChatMessage | undefined;
    /** Marks the thread as having used anonymization when it did. */
    sendMode: ChatSendMode | null;
  };
  /** The thread's messages the run continues, as stored or accepted. */
  history: {
    messages: PersistableChatMessage[];
    existingIds: Set<SafeId<"chatMessage">>;
  };
  /** The names the thread held once the turn's owner held it. */
  threadNames: ChatThreadNamesRead;
  refs: {
    /** The registry the run's stream resolved refs through. */
    registry: ChatRefRegistry;
    /** What the registry had observed when the run started. */
    observedBeforeRun: ReadonlySet<SafeId<"workspace">>;
    /** The member's usable matters; the answer's scope stays inside them. */
    accessibleWorkspaceIds: ReadonlySet<string>;
    /** Matters an agent's opaque tools could read, whatever they showed. */
    opaqueReadWorkspaceIds: readonly SafeId<"workspace">[];
  };
  /**
   * Whose tool calls the answer may carry. A cloud call is checked against
   * what the turn's model was offered; a harness call against nothing the
   * registry describes.
   */
  toolCalls:
    | {
        ownership: Extract<ChatToolCallOwnership, "cloud">;
        offer: ChatTurnOffer;
      }
    | { ownership: Extract<ChatToolCallOwnership, "harness"> };
  /** The member the turn is stored as. */
  member: { recordAuditEvent: AuditRecorder; safeDb: SafeDb };
  flushSearchRepairs: FlushChatSearchRepairs;
};

/** No registry tool describes a call a harness ran. */
const NO_REGISTRY_TOOLS: ChatToolMap = {};

/** Storing a streamed turn's answer failed; the turn is settled as failed. */
const STREAMED_TURN_NOT_STORED = failureSink({
  event: "chat.turn.persist_failed",
  expected: [],
});

/** A run's tool call failed its checks; the call is stored closed. */
const GENERATED_TOOL_CALL_REFUSED = failureSink({
  event: "chat.turn.tool_call_refused",
  expected: [],
});

/**
 * Why a streamed turn could not be persisted: the failure code its turn row
 * records and the error the stream reports to the client.
 */
export type AssistantTurnFailure = {
  code: ChatTurnFailureCode;
  error: HandlerError<500>;
};

/** What a stored, completed turn's follow-ups read. */
export type CompletedTurnFollowUps = {
  messagesAfterAssistantPersist: ReturnType<
    typeof applyAssistantPersistencePlan
  >;
  resolvedResponseMessage: ChatMessage;
};

/** What storing a streamed turn left, or why it could not be stored. */
export type StreamedTurnPersistence = Result<
  {
    followUps: CompletedTurnFollowUps | null;
    settlement: ChatTurnStoredSettlement;
  },
  AssistantTurnFailure
>;

/**
 * What a streamed turn's persistence left: nothing when another execution or
 * the reaper settled the turn first, the failure to report when storing
 * failed, else the stored outcome and, for a completed turn, what its
 * follow-ups read.
 */
const persistedTurnSettlement = ({
  messages,
  persistResult,
  resolvedResponseMessage,
  threadId,
}: {
  messages: ApplyAssistantPersistencePlanProps["messages"];
  persistResult: Awaited<ReturnType<typeof finalizeAssistantTurn>>;
  resolvedResponseMessage: ChatMessage;
  threadId: SafeId<"chatThread">;
}): StreamedTurnPersistence => {
  if (
    Result.isError(persistResult) &&
    ChatTurnNotOwnedError.is(persistResult.error)
  ) {
    // Another execution or the reaper settled the turn first: its outcome
    // stands, and this run has nothing left to store or count.
    return Result.ok({ followUps: null, settlement: { type: "not-owned" } });
  }
  if (Result.isError(persistResult)) {
    observeFailure(persistResult.error, {
      sink: STREAMED_TURN_NOT_STORED,
      ctx: { threadId },
    });
    return Result.err({
      code: "persistence",
      error: new HandlerError({
        status: 500,
        message: "Failed to persist assistant turn",
        cause: persistResult.error,
      }),
    });
  }
  const { outcome: storedOutcome, persistencePlan } = persistResult.value;
  return Result.ok({
    // A stop that won the race stored `cancelled`, whatever the run proposed.
    followUps:
      storedOutcome.type === "completed"
        ? {
            messagesAfterAssistantPersist: applyAssistantPersistencePlan({
              messages,
              persistencePlan,
            }),
            resolvedResponseMessage,
          }
        : null,
    settlement: { type: "stored", outcome: storedOutcome },
  });
};

type ApplyAssistantPersistencePlanProps = {
  messages: PersistableChatMessage[];
  persistencePlan: MessagePersistencePlan;
};

const applyAssistantPersistencePlan = ({
  messages,
  persistencePlan,
}: ApplyAssistantPersistencePlanProps): PersistableChatMessage[] | null => {
  switch (persistencePlan.type) {
    case "none":
      return null;
    case "insert":
      return [...messages, persistencePlan.message];
    case "update":
      return messages.map((message) =>
        message.id === persistencePlan.messageId
          ? persistencePlan.message
          : message,
      );
    default: {
      persistencePlan satisfies never;
      return panic(`Unhandled persistence plan: ${String(persistencePlan)}`);
    }
  }
};

type ResolveAssistantMessageRefsProps = {
  accessibleWorkspaceIds: ReadonlySet<string>;
  /** Whether the call records a server executor for its output. */
  isServerTool: (part: Extract<ChatPart, { type: "tool-call" }>) => boolean;
  /** The run's answer, as the run holds it. */
  message: PersistableChatMessageCandidate;
  opaqueReadWorkspaceIds: readonly SafeId<"workspace">[];
  refRegistry: ChatRefRegistry;
  /** Absent when the run started the answer. */
  stored: StoredAnswer | undefined;
  workspaceIdsBeforeStream: ReadonlySet<SafeId<"workspace">>;
};

/** What the thread already stores of a run's answer. */
type StoredAnswer = {
  share: StoredShare;
  /** What the stored calls' refs named. */
  refContext: ChatRefContext | undefined;
  /** How the stored row's parts were encoded when stored. */
  refEncoding: ChatRefEncoding | undefined;
};

type ResolveAssistantMessageRefsResult = {
  message: PersistableChatMessage;
  /** The refs the message showed the model. */
  refBindings: ChatRefBinding[];
  workspaceIds: SafeId<"workspace">[];
};

type ResolveAssistantPartRefsProps = {
  part: ChatMessage["parts"][number];
  entityContexts: ChatEntityRefContext[];
  unresolvedInputRefs: ChatUnresolvedInputRefContext[];
  refRegistry: ChatRefRegistry;
};

const resolveAssistantPartRefs = ({
  part,
  entityContexts,
  unresolvedInputRefs,
  refRegistry,
}: ResolveAssistantPartRefsProps): ChatMessage["parts"][number] => {
  // A harness call is stored as its harness reported it: its name only
  // collides with a registry tool's by chance, so no registry ref rule
  // applies to it.
  const withDeclaredToolRefs: unknown =
    part.type === "tool-call" && !isHarnessChatToolCall(part)
      ? {
          ...part,
          ...("input" in part
            ? {
                input: resolveRegistryToolInputRefs({
                  input: part.input,
                  onEntityRefResolved: (target) => {
                    entityContexts.push({
                      entity: resourceRef({
                        type: RESOURCE_TYPE.ENTITY,
                        id: target.entityId,
                      }),
                      toolCallId: part.id,
                      workspace: resourceRef({
                        type: RESOURCE_TYPE.WORKSPACE,
                        id: target.workspaceId,
                      }),
                    });
                  },
                  onRefUnresolved: (unresolved) => {
                    unresolvedInputRefs.push({
                      ...unresolved,
                      toolCallId: part.id,
                    });
                  },
                  refRegistry,
                  toolName: part.name,
                }),
              }
            : {}),
          ...("output" in part
            ? {
                output: resolveRegistryToolOutputRefs({
                  output: part.output,
                  refRegistry,
                  toolName: part.name,
                }),
              }
            : {}),
        }
      : part;
  const resolved = refRegistry.resolveAssistantValueRefs(withDeclaredToolRefs);
  if (!isChatPart(resolved)) {
    panic("Resolving assistant refs changed the message part shape");
  }
  return resolved;
};

const joinRefBindings = (
  stored: ChatRefContext | undefined,
  added: readonly ChatRefBinding[],
): ChatRefBinding[] => {
  if (stored === undefined) {
    return [...added];
  }
  const byRef = new Map<string, ChatRefBinding>();
  for (const binding of getChatRefBindings(stored)) {
    byRef.set(binding.ref, binding);
  }
  for (const binding of added) {
    byRef.set(binding.ref, binding);
  }
  return [...byRef.values()];
};

/**
 * The answer a run ended with or released between complete refs, in the form
 * the thread stores: each ref resolved to what it names, and each part or
 * argument the thread already stores left as it stands.
 */
const resolveAssistantMessageRefs = ({
  accessibleWorkspaceIds,
  isServerTool,
  message,
  opaqueReadWorkspaceIds,
  refRegistry,
  stored,
  workspaceIdsBeforeStream,
}: ResolveAssistantMessageRefsProps): ResolveAssistantMessageRefsResult => {
  const entityContexts: ChatEntityRefContext[] = [];
  const unresolvedInputRefs: ChatUnresolvedInputRefContext[] = [];
  const isCanonicalStored =
    stored?.refEncoding === CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2;
  const keptStoredParts: (ChatPart | undefined)[] = [];
  /** The calls that held a ref, in themselves or in their result. */
  const refCallIds = new Set<string>();
  const resolvedParts = message.parts.map((part, index) => {
    const preparedStored = stored?.share.parts.get(part);
    if (preparedStored !== undefined) {
      keptStoredParts[index] = preparedStored;
      return preparedStored;
    }
    const unchanged = isCanonicalStored
      ? stored.share.unchangedParts.get(part)
      : undefined;
    if (unchanged !== undefined) {
      keptStoredParts[index] = unchanged;
      return unchanged;
    }
    const grownPrefix = isCanonicalStored
      ? stored.share.grownTextPrefixes.get(part)
      : undefined;
    if (
      grownPrefix !== undefined &&
      (part.type === "text" || part.type === "thinking")
    ) {
      const suffix = part.content.slice(grownPrefix.length);
      return {
        ...part,
        content: `${grownPrefix}${refRegistry.resolveAssistantTextRefs(suffix)}`,
      };
    }
    const storedCallArgs = isCanonicalStored
      ? stored.share.unchangedCallArguments
      : stored?.share.callArguments;
    const keptCallArgs =
      part.type === "tool-call" ? storedCallArgs?.get(part.id) : undefined;
    const partToResolve: ChatPart =
      part.type === "tool-call" && keptCallArgs !== undefined
        ? { ...part, arguments: "{}", input: undefined }
        : part;
    const resolved = resolveAssistantPartRefs({
      part: partToResolve,
      entityContexts,
      unresolvedInputRefs,
      refRegistry,
    });
    const restored =
      resolved.type === "tool-call" && keptCallArgs !== undefined
        ? { ...resolved, ...keptCallArgs }
        : resolved;
    const callId = callIdOf(part);
    if (callId !== undefined && !deepEquals(part, restored)) {
      refCallIds.add(callId);
    }
    return restored;
  });
  // A result whose call or own content changed with a ref is restated from
  // what the refs name; otherwise the stored result keeps all its fields.
  const standingResults = message.parts.map((part) =>
    part.type === "tool-result" && !refCallIds.has(part.toolCallId)
      ? stored?.share.resultsHandedAsStored.get(part)
      : undefined,
  );
  const parts = synchronizeToolResultContent(resolvedParts).map(
    (part, index) => keptStoredParts[index] ?? standingResults[index] ?? part,
  );
  const hasStoredArguments = ({ toolCallId }: { toolCallId: string }) =>
    stored?.share.callArguments.has(toolCallId) === true ||
    (isCanonicalStored && stored.share.unchangedCallIds.has(toolCallId));
  const workspaceIds = computeAssistantTurnWorkspaceIds({
    accessibleWorkspaceIds,
    opaqueReadWorkspaceIds,
    observedWorkspaceIdsAfterStream: refRegistry.getObservedWorkspaceIds(),
    responseParts: parts,
    workspaceIdsBeforeStream,
  });
  const refBindings = refRegistry.collectRefBindings(
    chatRefsWrittenIn({ isServerTool, parts: message.parts }),
  );
  const refContext = {
    version: 2,
    refs: joinRefBindings(stored?.refContext, refBindings),
    entities: [
      ...arrayOrEmpty(stored?.refContext?.entities).filter(hasStoredArguments),
      ...entityContexts.filter((context) => !hasStoredArguments(context)),
    ],
    unresolvedInputs: [
      ...arrayOrEmpty(stored?.refContext?.unresolvedInputs).filter(
        hasStoredArguments,
      ),
      ...unresolvedInputRefs.filter((context) => !hasStoredArguments(context)),
    ],
    workspaceScope: workspaceIds.map((id) =>
      resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id }),
    ),
  } satisfies ChatRefContext;
  return {
    message: toPersistableChatMessage({
      ...message,
      metadata: {
        ...message.metadata,
        refContext,
        refEncoding: CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2,
      },
      parts,
    }),
    refBindings,
    workspaceIds,
  };
};

/**
 * What the thread already stores of the answer a run went on with. A run that
 * continues a stored answer always reports the copy it was handed; on an
 * adopted turn that copy is the released row itself, whose already-stored
 * parts are canonical and whose growing tail is resolved once when complete.
 */
const storedAnswerOf = ({
  handedAnswer,
  owningAssistantMessage,
  parts,
}: {
  handedAnswer: StreamChatFinishEvent["handedAnswer"];
  owningAssistantMessage: PersistableChatMessage | undefined;
  parts: readonly ChatPart[];
}): StoredAnswer | undefined =>
  owningAssistantMessage === undefined
    ? undefined
    : {
        share: storedShareOf(
          {
            handed:
              handedAnswer ??
              panic("A run went on with an answer it reports no copy of"),
            stored: owningAssistantMessage,
          },
          parts,
        ),
        refContext: owningAssistantMessage.metadata?.refContext,
        refEncoding: owningAssistantMessage.metadata?.refEncoding,
      };

/**
 * The answer a run ended with or released, as its thread is to hold it: its
 * calls checked as their owner's, its complete refs resolved, and what the
 * thread already stores of it left as it stands. Returns both the exact
 * message to store and the matters/refs/refusals counted from those parts.
 * Refused when it carries another owner's call.
 */
export const answerToStore = ({
  context: { refs, toolCalls, turn },
  event: { handedAnswer, outcome, responseMessage },
}: {
  context: Pick<StreamedTurnSettlementContext, "refs" | "toolCalls"> & {
    turn: Pick<StreamedTurnSettlementContext["turn"], "owningAssistantMessage">;
  };
  event: Omit<StreamChatFinishEvent, "responseMessage"> & {
    responseMessage: PersistableChatMessage;
  };
}) => {
  const stored = storedAnswerOf({
    handedAnswer,
    owningAssistantMessage: turn.owningAssistantMessage,
    parts: responseMessage.parts,
  });
  return settleGeneratedToolCallParts({
    allowPartialInput: isStoppedOutcome(outcome),
    allowDeferredServerInput: outcome.type === "awaiting-user",
    // A call the run left alone answers to the tools of the turn that made it.
    judgedCallIds: stored?.share.changedCallIds,
    message: responseMessage,
    ownership: toolCalls.ownership,
    tools:
      toolCalls.ownership === "cloud"
        ? toolCalls.offer.callable()
        : NO_REGISTRY_TOOLS,
  }).map(({ parts, refused }) => ({
    ...resolveAssistantMessageRefs({
      accessibleWorkspaceIds: refs.accessibleWorkspaceIds,
      isServerTool: isServerChatToolCall,
      message: { ...responseMessage, parts },
      opaqueReadWorkspaceIds: refs.opaqueReadWorkspaceIds,
      refRegistry: refs.registry,
      stored,
      workspaceIdsBeforeStream: refs.observedBeforeRun,
    }),
    refused,
  }));
};

const invalidToolPartsError = (cause: unknown) =>
  new HandlerError({
    status: 500,
    message: "Generated chat tool parts are invalid",
    cause,
  });

const observeRefusedToolCalls = ({
  outcome,
  refused,
  threadId,
}: {
  outcome: string;
  refused: readonly { type: string; error: unknown }[];
  threadId: SafeId<"chatThread">;
}): void => {
  const firstRefusal = refused.at(0);
  if (firstRefusal === undefined) {
    return;
  }
  observeFailure(
    new ChatTurnRefusedToolCallError({
      message: `A chat run produced a tool call that failed its checks: ${firstRefusal.type}`,
      cause: firstRefusal.error,
    }),
    {
      sink: GENERATED_TOOL_CALL_REFUSED,
      ctx: { outcome, threadId },
    },
  );
};

/**
 * Store a streamed turn's answer and settle the turn: validate its tool
 * calls as their owner's, resolve its refs, widen the thread's scope to
 * what it shows, and write message, scope and turn in one transaction. Every
 * expected failure comes back naming the turn row's failure code; nothing
 * here settles a failed turn, which is the `onFinish` boundary's job
 * (`settleStreamedAssistantTurn` in `send-message.ts`).
 */
export const persistStreamedTurn = async ({
  context,
  event,
}: {
  context: StreamedTurnSettlementContext;
  event: StreamChatFinishEvent;
}): Promise<StreamedTurnPersistence> => {
  const { flushSearchRepairs, history, member, threadNames, turn } = context;
  const { outcome } = event;
  const answer = answerToStore({ context, event });
  if (Result.isError(answer)) {
    // The run carries another owner's call: nothing of it can be stored.
    return Result.err({
      code: "persistence",
      error: invalidToolPartsError(answer.error),
    });
  }
  const {
    message: resolvedResponseMessage,
    refBindings,
    refused,
    workspaceIds: newWorkspaceIds,
  } = answer.value;
  observeRefusedToolCalls({
    outcome: outcome.type,
    refused,
    threadId: turn.threadId,
  });
  const closedCallIds = new Set(
    refused.flatMap(({ type, toolCallId }) =>
      type === "invalid-call" ? [toolCallId] : [],
    ),
  );
  // The member cannot answer a call that was closed, so a turn that waited on
  // it ends as failed, with its answer stored.
  const storedOutcome: ChatTurnOutcome =
    outcome.type === "awaiting-user" &&
    closedCallIds.has(outcome.interaction.toolCallId)
      ? { type: "failed", error: "unknown" }
      : outcome;

  // Scope, message, and turn settlement are written in one transaction: if
  // widening the thread's data scope to the matters the answer shows fails,
  // nothing is stored. Storing matter content while the thread's
  // `data_workspace_ids` stays stale would leave it readable after the
  // member loses access to those matters.
  const persistResult = await finalizeAssistantTurn({
    acceptedSendMode: turn.sendMode,
    shown: {
      matters: { newWorkspaceIds },
      names: {
        added: {
          refBindings,
          toolCallIds: toolCallIdsOf(resolvedResponseMessage.parts),
        },
        read: threadNames,
      },
    },
    existingIds: history.existingIds,
    execution: turn.execution,
    outcome: storedOutcome,
    owningAssistantMessage: turn.owningAssistantMessage,
    recordAuditEvent: member.recordAuditEvent,
    responseMessage: resolvedResponseMessage,
    safeDb: member.safeDb,
    threadId: turn.threadId,
    userId: turn.userId,
    workspaceId: turn.workspaceId,
    flushSearchRepairs,
  });
  return persistedTurnSettlement({
    messages: history.messages,
    persistResult,
    resolvedResponseMessage,
    threadId: turn.threadId,
  });
};

/** Nothing the run observed is left out of a release's matters. */
const NO_MATTERS: ReadonlySet<SafeId<"workspace">> = new Set();

/**
 * Store the answer so far of a turn released to another task, with what it
 * shows in the same transaction, as `persistStreamedTurn` stores a finished
 * one. The answer may end inside a ref or a call's arguments, which name
 * nothing yet, so it counts every matter the run could read and every ref its
 * model was shown, not only those it already names. A turn its member stopped
 * first ends here as any stopped run does, with what such an answer counts.
 */
export const persistReleasedTurn = async ({
  context,
  event: { handedAnswer, responseMessage },
}: {
  context: StreamedTurnSettlementContext;
  event: StreamChatReleaseEvent;
}): Promise<Result<ReleasedTurnPersistence, unknown>> => {
  const { flushSearchRepairs, member, threadNames, turn } = context;
  const widened = {
    ...context,
    refs: { ...context.refs, observedBeforeRun: NO_MATTERS },
  };
  const answer = answerToStore({
    context: widened,
    event: { handedAnswer, outcome: USER_STOP_OUTCOME, responseMessage },
  });
  if (Result.isError(answer)) {
    return Result.err(invalidToolPartsError(answer.error));
  }
  const { message, refused, workspaceIds } = answer.value;
  observeRefusedToolCalls({
    outcome: "released",
    refused,
    threadId: turn.threadId,
  });
  const heldRefs = new Set(threadNames.refBindings.map(({ ref }) => ref));
  const released = await releaseAssistantTurn({
    execution: turn.execution,
    flushSearchRepairs,
    owningAssistantMessage: turn.owningAssistantMessage,
    recordAuditEvent: member.recordAuditEvent,
    responseMessage: message,
    safeDb: member.safeDb,
    shown: {
      matters: { newWorkspaceIds: workspaceIds },
      names: {
        added: {
          refBindings: context.refs.registry
            .getShownRefBindings()
            .filter(({ ref }) => !heldRefs.has(ref)),
          toolCallIds: toolCallIdsOf(message.parts),
        },
        read: threadNames,
      },
    },
    threadId: turn.threadId,
    userId: turn.userId,
    workspaceId: turn.workspaceId,
  });
  if (Result.isOk(released)) {
    return Result.ok({ type: "handed-over", turn: released.value });
  }
  if (ChatTurnNotOwnedError.is(released.error)) {
    return Result.ok({ type: "ended", settlement: { type: "not-owned" } });
  }
  if (!ChatTurnStopRequestedError.is(released.error)) {
    return Result.err(released.error);
  }
  const stopped = {
    handedAnswer,
    outcome: USER_STOP_OUTCOME,
    responseMessage: attachTerminalTurnOutcome({
      message: responseMessage,
      turnOutcome: USER_STOP_OUTCOME,
    }),
  } satisfies StreamChatFinishEvent;
  const ended = await persistStreamedTurn({ context, event: stopped });
  return ended
    .map(({ settlement }): ReleasedTurnPersistence => ({
      type: "ended",
      settlement,
    }))
    .mapError(({ error }) => error);
};

/** What a stored turn's rows settle it with, or what they lack. */
type StoredTurnSettlement =
  | { type: "loaded"; context: StreamedTurnSettlementContext }
  /** The member no longer sees the thread. */
  | { type: "thread-unavailable" }
  /** The thread holds no stored answer by that id for the run to continue. */
  | { type: "checkpoint-missing" };

/**
 * The settlement context of a turn that runs on the member's computer, read
 * from its stored rows instead of from the request that started it: the
 * thread's matter, pins and names, its stored history with the answer the
 * run continues, and the member's matters proved again now. Call it once the
 * caller owns the turn (`execution`), so no other settlement can add names
 * the read would miss.
 *
 * What a request supplied is derived the way the request derived it: the
 * matters an agent's tools could read are the thread's pins narrowed to the
 * member's current access, or all of it without pins
 * (`resolveToolWorkspaceIds`); the send mode is anonymized when the thread
 * is marked so, which accepting an anonymized turn always did; a computer's
 * calls are checked as a harness's.
 */
export const loadStoredTurnSettlement = async ({
  caseLawDb,
  checkpointMessageId,
  createRefRegistry,
  execution,
  flushSearchRepairs,
  member,
  threadId,
}: {
  caseLawDb?: Parameters<typeof loadWindowedThreadHistory>[0]["caseLawDb"];
  /** The stored answer the run continues. */
  checkpointMessageId: SafeId<"chatMessage">;
  /** Builds the turn's registry from the names its thread holds. */
  createRefRegistry: (
    restoredBindings: readonly ChatRefBinding[],
    retiredRefs: readonly string[],
  ) => ChatRefRegistry;
  execution: ChatTurnExecution;
  flushSearchRepairs: FlushChatSearchRepairs;
  /** The turn's member, proved again for this work. */
  member: Pick<
    SessionMemberCaller,
    "getActiveWorkspaceIds" | "recordAuditEvent" | "safeDb" | "user"
  >;
  threadId: SafeId<"chatThread">;
}) =>
  await Result.gen(async function* () {
    const { recordAuditEvent, safeDb } = member;
    const userId = member.user.id;
    const stored = yield* Result.await(
      safeDb(async (tx) => {
        const thread = await tx.query.chatThreads.findFirst({
          where: { id: { eq: threadId }, userId: { eq: userId } },
          columns: {
            contextMatterIds: true,
            usedAnonymization: true,
            workspaceId: true,
          },
        });
        if (thread === undefined) {
          return null;
        }
        return {
          thread,
          threadNames: await readChatThreadNames({ threadId, tx }),
        };
      }),
    );
    if (stored === null) {
      return Result.ok({
        type: "thread-unavailable",
      } satisfies StoredTurnSettlement);
    }
    const { thread, threadNames } = stored;
    const window = yield* Result.await(
      loadWindowedThreadHistory({ caseLawDb, safeDb, threadId }),
    );
    const messages = window.messages.map(chatMessageFromPersisted);
    const checkpoint = messages.find(
      ({ id, role }) => id === checkpointMessageId && role === "assistant",
    );
    if (checkpoint === undefined) {
      return Result.ok({
        type: "checkpoint-missing",
      } satisfies StoredTurnSettlement);
    }
    const accessibleWorkspaceIds = yield* Result.await(
      Result.tryPromise(async () => await member.getActiveWorkspaceIds()),
    );
    const registry = createRefRegistry(
      threadNames.refBindings,
      threadNames.retiredRefs,
    );
    return Result.ok({
      type: "loaded",
      context: {
        turn: {
          execution,
          threadId,
          userId,
          workspaceId: thread.workspaceId,
          owningAssistantMessage: checkpoint,
          sendMode: thread.usedAnonymization ? CHAT_SEND_MODE.anonymized : null,
        },
        history: {
          messages,
          existingIds: new Set(messages.map(({ id }) => id)),
        },
        threadNames,
        refs: {
          registry,
          observedBeforeRun: new Set(registry.getObservedWorkspaceIds()),
          accessibleWorkspaceIds: new Set(accessibleWorkspaceIds),
          opaqueReadWorkspaceIds: resolveToolWorkspaceIds({
            pinnedIds: intersectAccessibleWorkspaceIds({
              pinnedIds: thread.contextMatterIds,
              accessibleWorkspaceIds,
            }),
            accessibleWorkspaceIds,
          }),
        },
        toolCalls: { ownership: "harness" },
        member: { recordAuditEvent, safeDb },
        flushSearchRepairs,
      },
    } satisfies StoredTurnSettlement);
  });
