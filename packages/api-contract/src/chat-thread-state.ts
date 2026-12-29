/**
 * Title a thread is persisted with until its first message generates a real
 * one. Deliberately untranslated: it is a sentinel both sides compare
 * against, and the UI substitutes a localized label when it matches.
 */
export const CHAT_THREAD_PLACEHOLDER_TITLE = "New chat";

/**
 * What the client that writes to a chat holds of it. `stored`: it has seen the
 * chat stored, so the write goes to that chat or nowhere. `new`: it has not,
 * so the write may be the chat's first and store it.
 */
export const CHAT_THREAD_EXPECTATION = {
  new: "new",
  stored: "stored",
} as const;
export type ChatThreadExpectation =
  (typeof CHAT_THREAD_EXPECTATION)[keyof typeof CHAT_THREAD_EXPECTATION];

type ChatThreadOnDevice = {
  /** The device named the chat, and no message of it was accepted yet. */
  startedHere: boolean;
};

/**
 * What a write to a chat says. Only the device that named a chat may store it;
 * an id from anywhere else (a list, a link, a document) is a stored chat's.
 */
export const expectedThreadOf = ({
  startedHere,
}: ChatThreadOnDevice): ChatThreadExpectation =>
  startedHere ? CHAT_THREAD_EXPECTATION.new : CHAT_THREAD_EXPECTATION.stored;

/**
 * Whether a chat the server does not find is gone for the member. One started
 * here is only not stored yet.
 */
export const isMissingThreadGone = ({
  startedHere,
}: ChatThreadOnDevice): boolean => !startedHere;

/** Whether a thread started independently or as a fork of another thread. */
export const CHAT_THREAD_ORIGIN = {
  fork: "fork",
  original: "original",
} as const;
export type ChatThreadOrigin =
  (typeof CHAT_THREAD_ORIGIN)[keyof typeof CHAT_THREAD_ORIGIN];

/**
 * Where one of the caller's unfinished chat runs stands: the assistant is
 * `working` on it, or it `needs-you` to answer before it can go on.
 */
export const CHAT_ACTIVE_RUN_STATE = {
  needsYou: "needs-you",
  working: "working",
} as const;
export type ChatActiveRunState =
  (typeof CHAT_ACTIVE_RUN_STATE)[keyof typeof CHAT_ACTIVE_RUN_STATE];

/**
 * What a turn that `needs-you` waits on: an answer to the assistant's
 * question, an approval, a step the app runs itself once the chat is open
 * again, or a question from a harness on the member's computer.
 */
export const CHAT_TURN_INTERACTION_TYPES = [
  "ask-user",
  "approval",
  "client-tool",
  "harness-question",
] as const;
export type ChatTurnInteractionType =
  (typeof CHAT_TURN_INTERACTION_TYPES)[number];

/**
 * Whether the reader has seen a chat's latest answer: `unread` once an answer
 * settles after they last had the chat open, or after they marked it unread.
 */
export const CHAT_THREAD_READ_STATE = {
  read: "read",
  unread: "unread",
} as const;
export type ChatThreadReadState =
  (typeof CHAT_THREAD_READ_STATE)[keyof typeof CHAT_THREAD_READ_STATE];

/** Whether the reader pinned a chat to the top of their list. */
export const CHAT_THREAD_PIN_STATE = {
  pinned: "pinned",
  unpinned: "unpinned",
} as const;
export type ChatThreadPinState =
  (typeof CHAT_THREAD_PIN_STATE)[keyof typeof CHAT_THREAD_PIN_STATE];

/** One unfinished chat run of the caller, as the active-runs read lists it. */
export type ChatActiveRun = {
  threadId: string;
  threadTitle: string;
  workspaceId: string | null;
  /** ISO instant the run entered its current state. */
  since: string;
} & (
  | { state: typeof CHAT_ACTIVE_RUN_STATE.working }
  | {
      state: typeof CHAT_ACTIVE_RUN_STATE.needsYou;
      interaction: ChatTurnInteractionType;
      /** Opaque identity of the pending interaction. */
      waitId: string;
    }
);
