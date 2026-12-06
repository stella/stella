import type { ChatThreadSeat } from "@stll/api-contract/chat-thread-seat";
import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  type ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import type { ChatSendRefusalAction } from "@/features/chat/hooks/use-chat-session";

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
