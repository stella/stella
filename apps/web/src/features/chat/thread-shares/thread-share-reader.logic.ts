import {
  CHAT_THREAD_ACCESS_TYPE,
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
