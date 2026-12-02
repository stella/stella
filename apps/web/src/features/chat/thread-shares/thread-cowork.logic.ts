import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  type ChatThreadAuthorship,
  type ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import type { ChatSendRefusalAction } from "@/features/chat/hooks/use-chat-session";
import type { ChatThreadSeat } from "@/features/chat/thread-shares/thread-share-reader.logic";

/** What the signed-in member may do with one message waiting in the queue. */
export type QueuedMessageRights = {
  sendNow: boolean;
  edit: boolean;
  move: boolean;
  remove: boolean;
};

const ALL_RIGHTS: QueuedMessageRights = {
  sendNow: true,
  edit: true,
  move: true,
  remove: true,
};

/**
 * A queued message's actions for the member looking at it, as the API allows
 * them: its sender sends it now, edits, moves and removes it; the thread's
 * owner moves and removes anyone's; anyone else only sees it waiting.
 */
export const queuedMessageRights = ({
  seat,
  senderUserId,
  viewerUserId,
}: {
  seat: ChatThreadSeat;
  senderUserId: string;
  viewerUserId: string;
}): QueuedMessageRights => {
  if (senderUserId === viewerUserId) {
    return ALL_RIGHTS;
  }
  const owner = seat.type === "owner";
  return { sendNow: false, edit: false, move: owner, remove: owner };
};

/**
 * Whether the member may act on one turn of a thread: answer its prompts
 * (approvals, questions, secrets, connectors), retry or edit its answer,
 * restore a revision, edit or resend its message, continue it when paused.
 * In a shared thread a turn is its sender's alone; nobody acts on another
 * person's turn, the owner included (Stop excepted, which is not per turn).
 * A turn the page does not name yet is one streaming into the member's own
 * session, since the API sends a turn's prompts to its sender alone.
 */
export const viewerActsOnTurn = ({
  authorship,
  authorOf,
  viewerUserId,
}: {
  authorship: ChatThreadAuthorship;
  authorOf: ChatThreadPerson | null;
  viewerUserId: string;
}): boolean =>
  authorship.type === "private" ||
  authorOf === null ||
  authorOf.id === viewerUserId;

type OrganizationMember = {
  userId: string;
  user: { name: string; image?: string | null | undefined };
};

/**
 * Who queued a message, as the organization's member list names them; a
 * sender the list no longer holds left the organization.
 */
export const queueSenderOf = (
  members: readonly OrganizationMember[],
  senderUserId: string,
): ChatThreadPerson => {
  const member = members.find(({ userId }) => userId === senderUserId);
  return member === undefined
    ? { type: "former_member", id: senderUserId }
    : {
        type: "member",
        id: senderUserId,
        name: member.user.name,
        image: member.user.image ?? null,
      };
};

/**
 * A co-worker's way out of a send the shared scope lock refused: the same
 * "Continue in my own chat" a viewer has. The notice itself says to ask the
 * owner; nobody else's send offers it.
 */
export const scopeLockedWayOut = ({
  seat,
  label,
  continueInOwnChat,
}: {
  seat: ChatThreadSeat;
  label: string;
  continueInOwnChat: () => void;
}): ChatSendRefusalAction | undefined =>
  seat.type === "cowork"
    ? (refusal) =>
        refusal.code === CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked
          ? { label, onClick: continueInOwnChat }
          : undefined
    : undefined;
