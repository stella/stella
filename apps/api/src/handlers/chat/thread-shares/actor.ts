import { panic, Result } from "better-result";

import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";

import type { SafeId } from "@/api/lib/branded-types";
import { chatThreadWriterOf } from "@/api/lib/chat/thread-access";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

// The one decision of who among the people who may write a thread may act on
// one part of it: a turn, a queued message, or the stored history. Row
// security admits every writer of the thread (its owner and co-workers) to
// these rows; what each of them may do to another person's part is decided
// here, and every handler that acts on such a part asks.
//
// Handlers that ask (chat routes): POST /threads/:threadId/turns/:turnId/cancel
// (stopTurn), POST .../turns/:turnId/steer and POST
// .../turns/:turnId/requests/:requestId/answer (steerTurn, answerTurn, through
// the sender's own turn read), POST /chat with an assistant message that
// continues a turn waiting on its user (answerTurn, in the turn claim) or
// answers a question of it again (answerTurn, `answer-again.ts`), PUT
// /threads/:threadId/queue/:messageId (editQueued), POST
// .../queue/:messageId/send-now (sendQueuedNow), DELETE
// .../queue/:messageId (removeQueued), POST .../queue/:messageId/move
// (moveQueued). Any writer may edit, regenerate or truncate the stored
// history, anyone's message included: in a shared thread the send keeps what
// it replaced, with its editor (`chat_message_rewrites`). Editing a stored
// answer (reading it to edit, proposing, accepting or reverting a revision of
// it: GET .../messages/:messageId, POST .../revisions/accept, .../revert,
// .../span-edit) is its turn's sender's (`chatAnswerEditStandingOf`, and the
// row policy `chat_message_revision_insert`).

/** Who may take an action: any writer, the part's author, or its author or the thread's owner. */
const ACTOR_RULE = {
  anyWriter: "anyWriter",
  author: "author",
  authorOrOwner: "authorOrOwner",
} as const;

type ActorRule = (typeof ACTOR_RULE)[keyof typeof ACTOR_RULE];

const CHAT_THREAD_ACTS = {
  /** Stop the running turn, whoever's message started it (audited when not one's own). */
  stopTurn: ACTOR_RULE.anyWriter,
  /** Hand a running turn a message. */
  steerTurn: ACTOR_RULE.author,
  /** Answer a turn's question, or approve or deny its tool call. */
  answerTurn: ACTOR_RULE.author,
  /** Change a queued message's text or settings. */
  editQueued: ACTOR_RULE.author,
  /** Send a queued message ahead, stopping the running turn. */
  sendQueuedNow: ACTOR_RULE.author,
  /** Take a message out of the queue. */
  removeQueued: ACTOR_RULE.authorOrOwner,
  /** Reorder a queued message. */
  moveQueued: ACTOR_RULE.authorOrOwner,
} as const satisfies Record<string, ActorRule>;

export type ChatThreadAct = keyof typeof CHAT_THREAD_ACTS;

type ActorOptions = {
  /** Who asks; already admitted as a writer of the thread. */
  callerId: string;
  /** The thread's owner; null where the rule asked never needs it. */
  ownerUserId: string | null;
  /** Whose part it is: the turn's sender or the queued message's. */
  authorId: string | null;
};

/** Whether the caller may take `act` on the part `authorId` owns. */
export const mayActOnChatThread = (
  act: ChatThreadAct,
  { authorId, callerId, ownerUserId }: ActorOptions,
): boolean => {
  const rule = CHAT_THREAD_ACTS[act];
  switch (rule) {
    case ACTOR_RULE.anyWriter:
      return true;
    case ACTOR_RULE.author:
      return authorId === callerId;
    case ACTOR_RULE.authorOrOwner:
      return authorId === callerId || ownerUserId === callerId;
    default:
      rule satisfies never;
      return panic("Unhandled chat thread actor rule");
  }
};

/** Where the caller stands to edit an answer, or restore a revision of it. */
export type ChatAnswerEditStanding =
  "editable" | "view-only" | "not-turn-sender";

/**
 * Whether the caller may edit an answer of the turn `senderId` sent (who
 * asked for it), or restore an earlier revision of it: in a shared thread
 * that sender alone, while they may write the thread, the owner included only
 * for their own turns; in a thread shared with no one its owner, whoever
 * asked. The same rule as `chat_message_revision_insert` and the contract's
 * `viewerActsOnTurn`.
 */
export const chatAnswerEditStandingOf = (
  row: Parameters<typeof chatThreadWriterOf>[0],
  { senderId, userId }: { senderId: string; userId: SafeId<"user"> },
): ChatAnswerEditStanding => {
  if (Result.isError(chatThreadWriterOf(row, userId))) {
    return "view-only";
  }
  if (senderId === userId || (!row.shared && row.ownerUserId === userId)) {
    return "editable";
  }
  return "not-turn-sender";
};

const ANSWER_EDIT_REFUSALS = {
  "view-only": () =>
    new HandlerError({
      status: 403,
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly,
      message:
        "This chat is shared with you to view, so its answers cannot be edited. Continue in your own copy, or ask its owner to let you work in it.",
    }),
  "not-turn-sender": () =>
    new HandlerError({
      status: 403,
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.notTurnSender,
      message:
        "Someone else asked for this answer, so only they can edit it or restore an earlier version.",
    }),
} as const satisfies Record<
  Exclude<ChatAnswerEditStanding, "editable">,
  () => HandlerError<403>
>;

/** The refusal of an answer edit by someone who may not make it. */
export const chatAnswerEditRefusal = (
  standing: Exclude<ChatAnswerEditStanding, "editable">,
): HandlerError<403> => ANSWER_EDIT_REFUSALS[standing]();
