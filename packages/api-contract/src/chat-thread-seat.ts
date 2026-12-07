import { panic } from "better-result";

import { CHAT_QUEUE_ERROR_CODE } from "./chat-queue";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
  type ChatMessageRewriteMark,
  type ChatThreadAccess,
  type ChatThreadAuthorship,
  type ChatThreadPerson,
  type ChatThreadShareRefusalCode,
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
 * The refusals particular to a shared chat: a share change the server did
 * not take, or a send, edit or regeneration it refused for the chat's
 * sharing (a view-only seat, the scope lock, another person's turn or queue).
 */
export type SharedChatRefusalCode =
  ChatThreadShareRefusalCode | typeof CHAT_QUEUE_ERROR_CODE.senderFull;

const SHARED_CHAT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ...Object.values(CHAT_THREAD_SHARE_REFUSAL_CODE),
  CHAT_QUEUE_ERROR_CODE.senderFull,
]);

export const isSharedChatRefusalCode = (
  code: string | undefined,
): code is SharedChatRefusalCode =>
  code !== undefined && SHARED_CHAT_REFUSAL_CODES.has(code);

/**
 * Whether the member may rewrite a message of the thread: edit and resend a
 * message, or answer it again. In a shared thread any writer, its owner or a
 * co-worker, may rewrite anyone's message, the new turn then running as
 * them; a viewer rewrites nothing. A private thread is its owner's.
 */
export const viewerRewritesMessages = (seat: ChatThreadSeat): boolean =>
  canSendInThread(seat);

/**
 * Each message's latest rewrite in a shared thread, as the page names it;
 * none in a private one, or for a message the page does not name.
 */
export const messageRewrites = (
  authorship: ChatThreadAuthorship,
): ((message: { id: string }) => ChatMessageRewriteMark | null) => {
  switch (authorship.type) {
    case "private":
      return () => null;
    case "shared": {
      const byMessage = new Map(
        authorship.authors.map(({ messageId, rewrite }) => [
          messageId,
          rewrite,
        ]),
      );
      return ({ id }) => byMessage.get(id) ?? null;
    }
    default:
      authorship satisfies never;
      return panic("Unhandled chat thread authorship");
  }
};

/**
 * The rewrite a message tells its readers about: one by someone other than
 * its author, who then shows as its editor. An author rewriting their own
 * message is the chat as it always was, so it says nothing.
 */
export const rewriteNoteOf = ({
  author,
  rewrite,
}: {
  author: ChatThreadPerson | null;
  rewrite: ChatMessageRewriteMark | null;
}): ChatMessageRewriteMark | null =>
  rewrite === null ||
  (author !== null &&
    rewrite.editor !== null &&
    rewrite.editor.id === author.id)
    ? null
    : rewrite;

/**
 * Whom an answer answers, and whether it answers someone else's edit of the
 * message before it: an edit runs as its editor, so the answer names them,
 * and says it answers their edit rather than their own message.
 */
export const answerAttributionOf = ({
  answerAuthor,
  questionNote,
}: {
  answerAuthor: ChatThreadPerson | null;
  /** The rewrite note of the user message the answer follows. */
  questionNote: ChatMessageRewriteMark | null;
}): { person: ChatThreadPerson; ofEdit: boolean } | null =>
  answerAuthor === null
    ? null
    : {
        person: answerAuthor,
        ofEdit:
          questionNote?.kind === CHAT_MESSAGE_REWRITE_KIND.edit &&
          questionNote.editor?.id === answerAuthor.id,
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
 * message ({@link viewerRewritesMessages}), and a shared thread keeps what the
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
