import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { CHAT_ANSWER_AGAIN_ERROR_CODE } from "@stll/api-contract";
import { partsUntilAnswered } from "@stll/api-contract/chat-answer-again";
import type { AskUserOutput } from "@stll/api-contract/chat-ask-user";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatMessages, chatThreads, chatTurns } from "@/api/db/schema";
import {
  chatMessageFromPersisted,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import {
  NO_ANSWERED_INTERRUPTS,
  resolveAnswerAgain,
  validateToolCallParts,
} from "@/api/handlers/chat/chat-schema";
import type {
  ChatSendRequest,
  ChatToolCallOwnership,
} from "@/api/handlers/chat/chat-schema";
import { reserveChatTurnOnTx } from "@/api/handlers/chat/chat-turn-persistence";
import type { ChatTurnRefusal } from "@/api/handlers/chat/chat-turn-persistence";
import { resolveTruncationTarget } from "@/api/handlers/chat/history-window";
import type { TruncationTarget } from "@/api/handlers/chat/history-window";
import { mayActOnChatThread } from "@/api/handlers/chat/thread-shares/actor";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import type {
  ChatMessageMetadata,
  ChatPart,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import {
  chatThreadWriterColumns,
  chatThreadWriterOf,
  readableChatThreadPredicate,
} from "@/api/lib/chat/thread-access";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedChatMessageId } from "@/api/lib/safe-id-boundaries";

/**
 * A question of the chat answered again: the stored message that asked it,
 * cut after the step that asked, with the new answer, under a new id. The
 * stored message and everything after it are removed, so nothing that names
 * it (its turn, its revisions, a computer's session) outlives the reply the
 * new answer discards.
 */
export type AnswerAgain = {
  message: PersistableChatMessage;
  toolCallId: string;
  /** Whether the stored message may become memory. */
  memoryExtractionEligible: boolean;
  /** The user message whose turn asked, which the new turn answers. */
  userMessageId: SafeId<"chatMessage">;
  /** The thread before the stored message, as the plan read it. */
  retainedMessages: TruncationTarget["messagesForPersistence"];
  /** The stored message that asked, and every message after it. */
  removedMessageIds: SafeId<"chatMessage">[];
  /** Every message of the thread as this answer found it. */
  storedMessages: TruncationTarget["storedMessages"];
  /** The whole thread as the plan read it. */
  snapshot: TruncationTarget["snapshot"];
};

type AnswerAgainRefusalReason =
  | "id-taken"
  | "missing"
  | "not-answered"
  | "not-turn-sender"
  | "running"
  | "view-only";

type AnswerAgainRefusal = HandlerError<403 | 404 | 409>;

const REFUSALS = {
  "id-taken": () =>
    new HandlerError({
      code: CHAT_ANSWER_AGAIN_ERROR_CODE.messageIdTaken,
      message: "The id for the answered message is already in use",
      status: 409,
    }),
  missing: () =>
    new HandlerError({
      code: CHAT_ANSWER_AGAIN_ERROR_CODE.targetMissing,
      message: "The question to answer again is not in this chat",
      status: 404,
    }),
  "not-answered": () =>
    new HandlerError({
      code: CHAT_ANSWER_AGAIN_ERROR_CODE.notAnswered,
      message: "Only an answered question can be answered again",
      status: 409,
    }),
  "not-turn-sender": () =>
    new HandlerError({
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.notTurnSender,
      message:
        "Someone else was asked this question, so only they can answer it again.",
      status: 403,
    }),
  running: () =>
    new HandlerError({
      code: CHAT_ANSWER_AGAIN_ERROR_CODE.turnRunning,
      message: "A chat turn is still running; stop it before answering again",
      status: 409,
    }),
  "view-only": () =>
    new HandlerError({
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly,
      message:
        "You can read this chat but not answer its questions. Continue in your own chat, or ask its owner to let you co-work.",
      status: 403,
    }),
} as const satisfies Record<AnswerAgainRefusalReason, () => AnswerAgainRefusal>;

const refuse = (reason: AnswerAgainRefusalReason) =>
  Result.err(REFUSALS[reason]());

/** Why saving the answer failed under the thread lock, after it was
 *  authorized: a turn started, or another turn changed the thread. */
export const refuseAnswerAgainTurn = (
  refusal: ChatTurnRefusal,
): HandlerError<409> => {
  switch (refusal) {
    case "turn-running":
      return new HandlerError({
        code: CHAT_ANSWER_AGAIN_ERROR_CODE.turnRunning,
        message: "A chat turn started before the answer was saved",
        status: 409,
      });
    case "history-changed":
      return new HandlerError({
        code: CHAT_ANSWER_AGAIN_ERROR_CODE.historyChanged,
        message: "The chat changed while the answer was being saved",
        status: 409,
      });
    default:
      refusal satisfies never;
      return panic("Unhandled chat turn refusal");
  }
};

/**
 * What the answered message keeps of the stored one's metadata: what its
 * remaining parts are read with. Everything that says how the discarded
 * reply went (its outcome, usage, timing, notices) is left for the new turn
 * to write.
 */
const answeredMessageMetadata = ({
  activeDraftContext,
  anonRestorations,
  refContext,
  refEncoding,
  sourceDocuments,
  turnModel,
}: ChatMessageMetadata): ChatMessageMetadata => ({
  ...(activeDraftContext === undefined ? {} : { activeDraftContext }),
  ...(anonRestorations === undefined ? {} : { anonRestorations }),
  ...(refContext === undefined ? {} : { refContext }),
  ...(refEncoding === undefined ? {} : { refEncoding }),
  ...(sourceDocuments === undefined ? {} : { sourceDocuments }),
  // The reasoning before the question can be replayed only to its model.
  ...(turnModel === undefined ? {} : { turnModel }),
});

/** The stored parts up to the step that asked, holding the new answer. */
const answeredParts = ({
  output,
  parts,
  toolCallId,
}: {
  output: AskUserOutput;
  parts: readonly ChatPart[];
  toolCallId: string;
}): Result<ChatPart[], AnswerAgainRefusal> => {
  const kept = partsUntilAnswered(parts, toolCallId);
  const call = kept?.find(
    (part) => part.type === "tool-call" && part.id === toolCallId,
  );
  if (
    kept === null ||
    call?.type !== "tool-call" ||
    call.name !== ASK_USER_TOOL_NAME
  ) {
    return refuse("missing");
  }
  if (call.state !== "complete" || call.output === undefined) {
    return refuse("not-answered");
  }
  return Result.ok([
    ...kept.map((part) => (part === call ? { ...call, output } : part)),
    {
      type: "tool-result",
      toolCallId,
      content: JSON.stringify(output),
      state: "complete",
    },
  ]);
};

type AuthorizeOptions = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  targetMessageId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

type Standing =
  | { type: "refused"; reason: AnswerAgainRefusalReason }
  | { type: "may-answer"; userMessageId: SafeId<"chatMessage"> | null };

/**
 * Whether the requester may answer a question of `targetMessageId` again.
 * They must write the thread in the active organization and be who the
 * question was put to, as for its first answer (`answerTurn`): the owner of a
 * shared thread may not answer for a co-worker. Who may read and write the
 * thread is part of the query itself, not only of row security.
 */
const readStanding = async ({
  organizationId,
  safeDb,
  targetMessageId,
  threadId,
  userId,
}: AuthorizeOptions): Promise<Result<Standing, SafeDbError>> =>
  await withChatRunPings(
    async (pings) =>
      await safeDb(async (tx): Promise<Standing> => {
        const reader = { organizationId, userId };
        const target = (
          await tx
            .select({
              authorId: chatMessages.userId,
              role: chatMessages.role,
              turnSenderId: chatTurns.userId,
              turnUserMessageId: chatTurns.userMessageId,
              ...chatThreadWriterColumns(reader),
            })
            .from(chatMessages)
            .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
            .leftJoin(
              chatTurns,
              and(
                eq(chatTurns.assistantMessageId, chatMessages.id),
                eq(chatTurns.threadId, chatMessages.threadId),
              ),
            )
            .where(
              and(
                eq(chatMessages.id, targetMessageId),
                eq(chatMessages.threadId, threadId),
                eq(chatThreads.id, threadId),
                readableChatThreadPredicate(reader),
              ),
            )
            .limit(1)
        ).at(0);
        if (target?.role !== "assistant") {
          return { type: "refused", reason: "missing" };
        }
        if (Result.isError(chatThreadWriterOf(target, userId))) {
          return { type: "refused", reason: "view-only" };
        }
        if (
          !mayActOnChatThread("answerTurn", {
            // An answer is its turn's sender's, also where no turn is stored
            // (a forked thread).
            authorId: target.turnSenderId ?? target.authorId,
            callerId: userId,
            ownerUserId: null,
          })
        ) {
          return { type: "refused", reason: "not-turn-sender" };
        }
        // A running turn whose owner is gone ends here; a live one refuses.
        const reservation = await reserveChatTurnOnTx({ pings, threadId, tx });
        switch (reservation) {
          case "reserved":
            return {
              type: "may-answer",
              userMessageId: target.turnUserMessageId,
            };
          case "turn-running":
            return { type: "refused", reason: "running" };
          case "thread-gone":
            return { type: "refused", reason: "missing" };
          default:
            reservation satisfies never;
            return panic("Unhandled chat turn reservation");
        }
      }),
  );

/**
 * The send handler's gate for a request that answers a question again: null
 * for any other request, else what the server stores for it, built from its
 * own copy of the message. Persisting it takes the thread lock and refuses a
 * turn that started, or a history that moved, since this read
 * (`persistAcceptedMessageWithClaim`).
 */
export const authorizeRequestedAnswerAgain = async ({
  body,
  organizationId,
  safeDb,
  userId,
}: {
  body: ChatSendRequest;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
}): Promise<
  Result<
    AnswerAgain | null,
    AnswerAgainRefusal | HandlerError<400> | SafeDbError
  >
> =>
  await Result.gen(async function* () {
    const requested = yield* resolveAnswerAgain(body);
    if (requested === null) {
      return Result.ok(null);
    }
    const { messageId, output, toolCallId } = requested;
    const { threadId } = body;
    const standing = yield* Result.await(
      readStanding({
        organizationId,
        safeDb,
        targetMessageId: messageId,
        threadId,
        userId,
      }),
    );
    if (standing.type === "refused") {
      return refuse(standing.reason);
    }
    const history = yield* Result.await(
      resolveTruncationTarget({ safeDb, targetMessageId: messageId, threadId }),
    );
    const stored = history?.messagesForPersistence.at(-1);
    if (history === null || stored?.id !== messageId) {
      return refuse("missing");
    }
    if (history.snapshot.rows.some(({ id }) => id === body.message.id)) {
      return refuse("id-taken");
    }
    const retainedMessages = history.messagesForPersistence.slice(0, -1);
    const userMessageId =
      standing.userMessageId ??
      retainedMessages.findLast(({ role }) => role === "user")?.id;
    if (userMessageId === undefined) {
      return refuse("missing");
    }
    const { metadata, parts } = chatMessageFromPersisted(stored);
    const answered = yield* answeredParts({ output, parts, toolCallId });
    return Result.ok({
      message: toPersistableChatMessage({
        id: brandPersistedChatMessageId(body.message.id),
        role: "assistant",
        parts: answered,
        ...(metadata === undefined
          ? {}
          : { metadata: answeredMessageMetadata(metadata) }),
      }),
      memoryExtractionEligible: stored.memoryExtractionEligible,
      removedMessageIds: [messageId, ...history.deleteMessageIdsBeforeLatest],
      retainedMessages,
      snapshot: history.snapshot,
      storedMessages: history.storedMessages,
      toolCallId,
      userMessageId,
    });
  });

/**
 * The new answer checked against the questions as stored, as a first answer
 * is. Only the answered call and its result are judged: every other part is
 * the server's own copy, whose tool may no longer be offered.
 */
export const validateAnswerAgain = ({
  answerAgain: { message, toolCallId },
  ownership,
  tools,
}: {
  answerAgain: AnswerAgain;
  ownership: ChatToolCallOwnership;
  tools: ChatToolMap;
}) =>
  validateToolCallParts({
    judgedCallIds: new Set([toolCallId]),
    message: {
      ...message,
      parts: message.parts.filter(
        (part) =>
          (part.type === "tool-call" && part.id === toolCallId) ||
          (part.type === "tool-result" && part.toolCallId === toolCallId),
      ),
    },
    ownership,
    tools,
  })
    .map(() => ({ answeredInterrupts: NO_ANSWERED_INTERRUPTS, message }))
    .mapError(
      (cause) =>
        new HandlerError({
          cause,
          code: CHAT_ANSWER_AGAIN_ERROR_CODE.answerInvalid,
          message: "The answer does not fit the question",
          status: 400,
        }),
    );
