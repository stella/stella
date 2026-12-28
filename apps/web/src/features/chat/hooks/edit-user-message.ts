import { panic } from "better-result";

import type { ChatSendMode } from "@stll/anonymize-chat";
import { CHAT_MESSAGE_EDIT_ERROR_CODE } from "@stll/api-contract";
import { partsUntilAnswered } from "@stll/api-contract/chat-answer-again";
import type { AskUserOutput } from "@stll/api-contract/chat-ask-user";
import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import { isSharedChatRefusalCode } from "@stll/api-contract/chat-thread-seat";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";

import { projectCanonicalChatUIMessages } from "@/components/chat/chat-ui-tools";
import type {
  ChatPart,
  PersistedChatMessage,
} from "@/components/chat/chat-ui-tools-types";
import { chatMessageEditRefusalCode } from "@/components/chat/chat-user-actions";
import { buildEditedUserMessage } from "@/components/chat/user-message-edit.logic";
import type {
  UserMessageEdit,
  UserMessageEditFailure,
  UserMessageEditOutcome,
} from "@/components/chat/user-message-edit.logic";
import { takeChatMessageRow } from "@/features/chat/chat-message-row-keys";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import { snapshotChatRequestOptions } from "@/features/chat/chat-queue.logic";
import { findChatRequestError } from "@/features/chat/chat-request-error";
import {
  isChatMessageStartError,
  sendThreadChatMessageUntilAccepted,
} from "@/features/chat/chat-runtime";
import type {
  ChatContinuationRequestBody,
  ChatRuntime,
  ChatSendMessageOptions,
} from "@/features/chat/chat-runtime";
import {
  showLocalChatMessages,
  showStoredChatThread,
} from "@/features/chat/chat-runtime-registry";
import { chatRefusal } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";

/**
 * Where a replay rewinds the thread to. Both rewind the same way: the page
 * drops everything after the target at once, and the request names the target,
 * so the server drops the same persisted turns before the model runs again.
 *
 * - `ask-user-answer`: an answered ask-user card is answered again. Its
 *   message stays up to the step that asked, under the new id `messageId`,
 *   with the card open to take the new answer.
 * - `user-message`: one of the user's own messages is replaced; it and every
 *   later message leave the page, and the edited message is sent in its
 *   place under the same id.
 */
export type TruncatedReplayTarget =
  | {
      type: "ask-user-answer";
      messageId: SafeId<"chatMessage">;
      output: AskUserOutput;
      toolCallId: string;
    }
  | { type: "user-message"; messageId: string };

export type TruncatedReplay = {
  /** The page's messages once the replay rewound them. */
  messages: PersistedChatMessage[];
  /** What the replay request carries so the server rewinds the same way. */
  body: Pick<
    ChatContinuationRequestBody,
    "answerAgain" | "truncateAfterMessageId"
  > &
    Required<Pick<ChatContinuationRequestBody, "turnIntent">>;
};

type AskUserToolCallPart = Extract<
  ChatPart,
  { name: "ask-user"; type: "tool-call" }
>;

const isAskUserCall = (
  part: ChatPart,
  toolCallId: string,
): part is AskUserToolCallPart =>
  part.type === "tool-call" &&
  part.name === "ask-user" &&
  part.id === toolCallId;

const resetAskUserToolCall = (
  part: AskUserToolCallPart,
): AskUserToolCallPart => {
  const { output: _discardedOutput, ...partWithoutOutput } = part;
  return { ...partWithoutOutput, state: "input-complete" };
};

const planAskUserReplay = (
  messages: readonly PersistedChatMessage[],
  {
    messageId,
    output,
    toolCallId,
  }: Extract<TruncatedReplayTarget, { type: "ask-user-answer" }>,
): TruncatedReplay | null => {
  const targetIndex = messages.findIndex(
    (message) =>
      message.role === "assistant" &&
      message.parts.some((part) => isAskUserCall(part, toolCallId)),
  );
  const target = messages[targetIndex];
  const kept =
    target === undefined ? null : partsUntilAnswered(target.parts, toolCallId);
  if (target === undefined || kept === null) {
    return null;
  }
  return {
    messages: [
      ...messages.slice(0, targetIndex),
      {
        id: messageId,
        // The call keeps its input, so the card's body does not flicker
        // before the new answer lands.
        parts: kept.map((part) =>
          isAskUserCall(part, toolCallId) ? resetAskUserToolCall(part) : part,
        ),
        role: "assistant",
      },
    ],
    body: {
      answerAgain: {
        messageId: toSafeId<"chatMessage">(target.id),
        output,
        toolCallId,
      },
      turnIntent: CHAT_TURN_INTENT.answerAgain,
    },
  };
};

const planUserMessageReplay = (
  messages: readonly PersistedChatMessage[],
  messageId: string,
): TruncatedReplay | null => {
  const targetIndex = messages.findIndex((message) => message.id === messageId);
  if (messages[targetIndex]?.role !== "user") {
    return null;
  }
  return {
    messages: messages.slice(0, targetIndex),
    body: {
      truncateAfterMessageId: toSafeId<"chatMessage">(messageId),
      turnIntent: CHAT_TURN_INTENT.edit,
    },
  };
};

/**
 * What an edit the server did not accept failed with, read from the error
 * the request ended on: the server's refusal of the edit, its refusal of
 * the request, or a request that never reached it.
 */
export const userMessageEditFailure = (
  error: Error,
): UserMessageEditFailure => {
  const code = chatMessageEditRefusalCode(error);
  if (code !== null) {
    return { type: "edit-refused", code };
  }
  const refusal = chatRefusal(error);
  if (refusal !== null && isSharedChatRefusalCode(refusal.code)) {
    return { type: "shared-chat-refused", message: refusal.message };
  }
  if (refusal !== null && refusal.transportKind === undefined) {
    return { type: "request-refused", status: refusal.status };
  }
  if (refusal?.transportKind === "timeout") {
    return { type: "request-failed", kind: "timed_out" };
  }
  if (refusal !== null) {
    return { type: "request-failed", kind: "connection_failed" };
  }
  const requestError = findChatRequestError(error);
  if (requestError !== undefined) {
    return { type: "request-failed", kind: requestError.kind };
  }
  if (isChatMessageStartError(error)) {
    return { type: "request-failed", kind: "not_started" };
  }
  return { type: "failed" };
};

/**
 * The one truncate-and-replay plan: what the page keeps and what the replay
 * request tells the server. Null when the target is not on the page.
 */
export const planTruncatedReplay = (
  messages: readonly PersistedChatMessage[],
  target: TruncatedReplayTarget,
): TruncatedReplay | null => {
  switch (target.type) {
    case "ask-user-answer":
      return planAskUserReplay(messages, target);
    case "user-message":
      return planUserMessageReplay(messages, target.messageId);
    default:
      target satisfies never;
      return panic("Unhandled replay target");
  }
};

/**
 * The one truncate-and-replay path. TanStack ChatClient has no rewind
 * primitive, so the page drops what follows the target (`planTruncatedReplay`)
 * and `replay` sends a request that names the same target. Null when the
 * target is not on the page.
 */
export const replayFromTruncation = async <TReplayed>({
  chat,
  replay,
  runTarget,
  sendMode,
  target,
}: {
  chat: ChatRuntime;
  replay: (
    options: ChatSendMessageOptions | undefined,
    /** The page's messages before the replay rewound them. */
    rewoundFrom: PersistedChatMessage[],
  ) => Promise<TReplayed>;
  /** Where the replay runs, as its member was shown when they asked for it. */
  runTarget: ChatRunTarget;
  sendMode: ChatSendMode | undefined;
  target: TruncatedReplayTarget;
}): Promise<TReplayed | null> => {
  const rewoundFrom = projectCanonicalChatUIMessages(
    chat.getSnapshot().messages,
  );
  const plan = planTruncatedReplay(rewoundFrom, target);
  if (plan === null) {
    return null;
  }
  if (plan.body.answerAgain !== undefined) {
    takeChatMessageRow({
      messageId: plan.messages.at(-1)?.id ?? panic("The plan keeps the card"),
      replacedId: plan.body.answerAgain.messageId,
      session: chat,
    });
  }
  showLocalChatMessages(chat, () => plan.messages);
  return await replay(
    snapshotChatRequestOptions({
      docxEditRepresentation: undefined,
      editApplyMode: undefined,
      options: { body: { ...plan.body, runTarget } },
      sendMode,
    }),
    rewoundFrom,
  );
};

type ReplaceUserMessageOptions = {
  chat: ChatRuntime;
  edit: UserMessageEdit;
  messageId: string;
  runTarget: ChatRunTarget;
  sendMode: ChatSendMode | undefined;
  timingSurface?: ChatSendMessageOptions["timingSurface"];
};

/**
 * Replace one of the user's own messages: the page rewinds to it, and the
 * edited message is sent in its place under the same id. Resolves once the
 * server accepted the edit's turn or did not; when it did not, the page shows
 * the thread as the server stores it.
 */
export const replaceUserMessage = async ({
  chat,
  edit,
  messageId,
  runTarget,
  sendMode,
  timingSurface,
}: ReplaceUserMessageOptions): Promise<UserMessageEditOutcome> => {
  const replayed = await replayFromTruncation({
    chat,
    replay: async (options, rewoundFrom): Promise<UserMessageEditOutcome> => {
      const acceptance = await sendThreadChatMessageUntilAccepted(
        chat,
        buildEditedUserMessage({ edit, messageId }),
        { ...options, timingSurface },
      );
      if (acceptance.status === "accepted" || acceptance.status === "queued") {
        return { type: "accepted" };
      }
      await showStoredChatThread(chat, rewoundFrom);
      return userMessageEditFailure(acceptance.error);
    },
    runTarget,
    sendMode,
    target: { type: "user-message", messageId },
  });
  // A message the page no longer holds cannot be edited from it.
  return (
    replayed ?? {
      type: "edit-refused",
      code: CHAT_MESSAGE_EDIT_ERROR_CODE.targetMissing,
    }
  );
};

type AnswerAskUserAgainResult = {
  delivery: ChatAnswerDelivery;
  /** Why the server did not take the answer, when a request failed. */
  error: Error | undefined;
};

/**
 * Answer an answered ask-user card again: the page rewinds to the card, and
 * the new answer drives the next turn. When the server did not take it, the
 * page shows the thread as the server stores it. One held for its place
 * leaves the page as it is.
 */
export const answerAskUserAgain = async ({
  chat,
  output,
  runTarget,
  sendMode,
  toolCallId,
}: {
  chat: ChatRuntime;
  output: AskUserOutput;
  runTarget: ChatRunTarget;
  sendMode: ChatSendMode | undefined;
  toolCallId: string;
}): Promise<AnswerAskUserAgainResult> => {
  const hold = chat.answerAgainHold(runTarget);
  if (hold !== null) {
    return { delivery: "not_sent", error: hold };
  }
  const answered = await replayFromTruncation({
    chat,
    replay: async (options, rewoundFrom): Promise<AnswerAskUserAgainResult> => {
      const delivery = await chat.answerAskUser(
        { output, toolCallId },
        options,
      );
      if (delivery === "sent") {
        return { delivery, error: undefined };
      }
      // A closed answer was never posted: an error shown is not its own.
      const error =
        delivery === "closed" ? undefined : chat.getSnapshot().error;
      await showStoredChatThread(chat, rewoundFrom);
      return { delivery, error };
    },
    runTarget,
    sendMode,
    target: {
      messageId: toSafeId<"chatMessage">(createUuid()),
      output,
      toolCallId,
      type: "ask-user-answer",
    },
  });
  // Nothing to replay from: the call left the transcript.
  return answered ?? { delivery: "not_sent", error: undefined };
};
