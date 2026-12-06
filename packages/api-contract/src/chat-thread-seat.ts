import { panic } from "better-result";

import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_TARGET,
  type ChatThreadAccess,
  type ChatThreadAuthorship,
  type ChatThreadPerson,
} from "./chat-thread-shares";

// Where a member sits in a shared chat thread, who wrote each of its
// messages, and what each seat may do with a turn or a queued message: one
// set of rules for every client, matching what the API enforces.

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

/** Who wrote one message of the page, or null where the page names no one. */
export type MessageAuthorOf = (message: {
  id: string;
  role: string;
}) => ChatThreadPerson | null;

/**
 * Each message's author in a shared thread; nobody in a private one, which
 * renders as it always has. Every saved message has an author, so the page
 * names each one it holds. A message it does not hold yet is either the
 * member's own message on its way (only their own send puts a message of
 * theirs on the page before the server has it), which names them at once,
 * or an answer still streaming in, which names no one until the next read.
 */
export const messageAuthors = (
  authorship: ChatThreadAuthorship,
  self: ChatThreadPerson | null = null,
): MessageAuthorOf => {
  switch (authorship.type) {
    case "private":
      return () => null;
    case "shared": {
      const byMessage = new Map(
        authorship.authors.map(({ messageId, author }) => [messageId, author]),
      );
      return ({ id, role }) =>
        byMessage.get(id) ?? (role === "user" ? self : null);
    }
    default:
      authorship satisfies never;
      return panic("Unhandled chat thread authorship");
  }
};

/** Who wrote the older pages loaded after a thread's newest page. */
export type OlderPageAuthors = Extract<
  ChatThreadAuthorship,
  { type: "shared" }
>["authors"];

/**
 * A thread's authorship with its loaded older pages' authors added: the
 * thread read names only its newest page, and each older page names its own.
 * A private thread stays private.
 */
export const withOlderAuthors = (
  authorship: ChatThreadAuthorship,
  older: OlderPageAuthors,
): ChatThreadAuthorship =>
  authorship.type === "shared" && older.length > 0
    ? { ...authorship, authors: [...older, ...authorship.authors] }
    : authorship;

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
 * (approvals, questions, secrets, connectors), continue it when paused, edit
 * its answer or restore a revision of it. In a shared thread a turn is its
 * sender's alone; nobody acts on another person's turn, the owner included
 * (Stop excepted, which is not per turn). In a thread shared with no one its
 * owner acts on every turn. A turn the page does not name yet is one
 * streaming into the member's own session, since the API sends a turn's
 * prompts to its sender alone.
 *
 * Editing or resending a message and retrying an answer rewrite the thread
 * from that message instead: whoever sends into the thread may, on anyone's
 * message ({@link canSendInThread}), and a shared thread keeps what the
 * rewrite replaced.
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
