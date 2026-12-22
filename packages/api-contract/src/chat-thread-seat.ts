import { panic } from "better-result";

import { CHAT_QUEUE_ERROR_CODE } from "./chat-queue";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
  CHAT_THREAD_SHARING,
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
 * Whether anyone besides its owner reads the thread now. Its pages may hold
 * what others wrote after the last share ended (`ChatThreadAuthorship`).
 */
export const isThreadShared = (access: ChatThreadAccess): boolean =>
  access.type === CHAT_THREAD_ACCESS_TYPE.participant ||
  access.sharing === CHAT_THREAD_SHARING.shared;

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
 * Each message's author where a thread's members wrote it; nobody where its
 * owner alone did, which renders as it always has. Every saved message has an author, so the page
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
    case "owner":
      return () => null;
    case "members": {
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

/** One loaded page of a thread: who wrote it, and the messages it holds. */
export type ThreadPageAuthorship = {
  authorship: ChatThreadAuthorship;
  messageIds: readonly string[];
};

/**
 * Who wrote the loaded pages of a thread together, oldest page first. Each
 * page names its own authors, so once one is the members' the whole is, and
 * a page its owner alone wrote names the owner for each of its messages.
 */
export const threadAuthorshipOf = (
  pages: readonly ThreadPageAuthorship[],
): ChatThreadAuthorship => {
  const owner = pages
    .map(({ authorship }) => authorship)
    .find((authorship) => authorship.type === "members")?.owner;
  return owner === undefined
    ? { type: "owner" }
    : {
        type: "members",
        owner,
        authors: pages.flatMap(({ authorship, messageIds }) =>
          authorship.type === "members"
            ? authorship.authors
            : messageIds.map((messageId) => ({
                messageId,
                author: owner,
                edit: null,
                rewrite: null,
              })),
        ),
      };
};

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
 * Each message's latest rewrite where a thread's members wrote it, as the
 * page names it; none where its owner alone did, or for a message the page
 * does not name.
 */
export const messageRewrites = (
  authorship: ChatThreadAuthorship,
): ((message: { id: string }) => ChatMessageRewriteMark | null) => {
  switch (authorship.type) {
    case "owner":
      return () => null;
    case "members": {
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
 * its answer or restore a revision of it. A turn is its sender's alone;
 * nobody acts on another person's turn, the owner included (Stop excepted,
 * which is not per turn), and a share that ended changes nothing about it. A
 * turn that names no one is either on a page its owner alone wrote or
 * streaming into the member's own session, since the API sends a turn's
 * prompts to its sender alone.
 *
 * Editing or resending a message and retrying an answer rewrite the thread
 * from that message instead: whoever sends into the thread may, on anyone's
 * message ({@link viewerRewritesMessages}), and a shared thread keeps what the
 * rewrite replaced.
 */
export const viewerActsOnTurn = ({
  authorOf,
  viewerUserId,
}: {
  authorOf: ChatThreadPerson | null;
  viewerUserId: string;
}): boolean => authorOf === null || authorOf.id === viewerUserId;
