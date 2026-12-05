import { panic } from "better-result";

import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_TARGET,
  type ChatThreadAccess,
  type ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

/** How a reader reaches a thread someone else shared with them. */
export type ChatThreadReaderAccess = Extract<
  ChatThreadAccess,
  { type: typeof CHAT_THREAD_ACCESS_TYPE.participant }
>;

/** The reader's share of a thread, or null when the thread is their own. */
export const readerAccessOf = (
  access: ChatThreadAccess,
): ChatThreadReaderAccess | null =>
  access.type === CHAT_THREAD_ACCESS_TYPE.participant ? access : null;

/**
 * Where the signed-in member sits in a thread: its owner, who runs it and
 * changes its settings; a co-worker, who sends into it as themselves; or a
 * viewer, who follows it. The thread page draws its controls from this one
 * answer.
 */
export type ChatThreadSeat =
  | { type: "owner" }
  | { type: "cowork"; access: ChatThreadReaderAccess }
  | { type: "view"; access: ChatThreadReaderAccess };

export const threadSeatOf = (access: ChatThreadAccess): ChatThreadSeat => {
  if (access.type === CHAT_THREAD_ACCESS_TYPE.owner) {
    return { type: "owner" };
  }
  switch (access.role) {
    case CHAT_THREAD_PARTICIPANT_ROLE.cowork:
      return { type: "cowork", access };
    case CHAT_THREAD_PARTICIPANT_ROLE.view:
      return { type: "view", access };
    default:
      access.role satisfies never;
      return panic("Unhandled chat thread participant role");
  }
};

/** Whether the member sends into the thread: its owner or a co-worker. */
export const canSendInThread = (seat: ChatThreadSeat): boolean =>
  seat.type !== "view";

/**
 * Whether the reader can leave the thread: only a share naming them can be
 * left; one through the thread's matter ends only when its owner ends it.
 */
export const canLeaveThread = (access: ChatThreadReaderAccess): boolean =>
  access.via === CHAT_THREAD_SHARE_TARGET.member;

/**
 * Whether a chat the reader read through a share is gone for them: the share
 * ended or they lost a matter it draws on. The thread read keeps the access
 * it was last reached through when it then finds no thread
 * (`chatThreadOptions`).
 */
export const sharedChatEnded = ({
  access,
  threadExists,
}: {
  access: ChatThreadAccess;
  threadExists: boolean;
}): boolean => readerAccessOf(access) !== null && !threadExists;

/** The name a thread shows for a person, or null once they left the organization. */
export const threadPersonName = (person: ChatThreadPerson): string | null =>
  person.type === "member" ? person.name : null;

/**
 * A list's threads split into the reader's own and those shared with them,
 * each in the order the list holds them.
 */
export const splitSharedWithMe = <T extends { access: ChatThreadAccess }>(
  items: readonly T[],
): { own: T[]; sharedWithMe: T[] } => ({
  own: items.filter(({ access }) => readerAccessOf(access) === null),
  sharedWithMe: items.filter(({ access }) => readerAccessOf(access) !== null),
});
