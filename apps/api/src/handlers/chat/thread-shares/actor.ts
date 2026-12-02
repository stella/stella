import { panic, Result } from "better-result";

import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";

import type { ChatThreadWriteAccess } from "@/api/handlers/chat/thread-shares/access";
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
// continues a turn waiting on its user (answerTurn, in the turn claim), POST
// /chat with an edit, a regeneration or a truncation (rewriteHistory), PUT
// /threads/:threadId/queue/:messageId (editQueued), POST
// .../queue/:messageId/send-now (sendQueuedNow), DELETE
// .../queue/:messageId (removeQueued), POST .../queue/:messageId/move
// (moveQueued). Accepting, reverting or proposing a revision of a stored
// message stays the thread owner's in its row policy
// (`chat_message_revision_insert`).

/** Who may take an action: any writer, the part's author, its author or the thread's owner, or the owner alone. */
const ACTOR_RULE = {
  anyWriter: "anyWriter",
  author: "author",
  authorOrOwner: "authorOrOwner",
  owner: "owner",
} as const;

type ActorRule = (typeof ACTOR_RULE)[keyof typeof ACTOR_RULE];

export const CHAT_THREAD_ACTS = {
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
  /**
   * Edit, regenerate or truncate the stored history: it rewrites or drops
   * messages other people may have written, so it is the owner's alone.
   */
  rewriteHistory: ACTOR_RULE.owner,
} as const satisfies Record<string, ActorRule>;

export type ChatThreadAct = keyof typeof CHAT_THREAD_ACTS;

type ActorOptions = {
  /** Who asks; already admitted as a writer of the thread. */
  callerId: string;
  /** The thread's owner; null where the rule asked never needs it. */
  ownerUserId: string | null;
  /** Whose part it is: the turn's sender or the queued message's; null for the history as a whole. */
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
    case ACTOR_RULE.owner:
      return ownerUserId === callerId;
    default:
      rule satisfies never;
      return panic("Unhandled chat thread actor rule");
  }
};

/**
 * Refuses a send that edits, regenerates or truncates the stored history
 * unless the caller owns the thread (`rewriteHistory`).
 */
export const refuseHistoryRewriteByCoworker = (
  rewritesHistory: boolean,
  { writer }: ChatThreadWriteAccess,
  callerId: string,
): Result<void, HandlerError<403>> =>
  !rewritesHistory ||
  mayActOnChatThread("rewriteHistory", {
    authorId: null,
    callerId,
    ownerUserId: writer.type === "owner" ? callerId : writer.ownerUserId,
  })
    ? Result.ok(undefined)
    : Result.err(historyRewriteOwnerOnlyError());

/** The refusal for rewriting a shared thread's history as a co-worker. */
export const historyRewriteOwnerOnlyError = () =>
  new HandlerError({
    status: 403,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly,
    message:
      "Only the person who owns this chat can edit or regenerate its messages.",
  });
