import { panic } from "better-result";

import {
  CHAT_THREAD_CONTEXT_MODE,
  type ChatThreadContextMode,
} from "@stll/api-contract/chat-thread-shares";

// The one decision of what a chat turn may draw on that belongs to one
// person rather than to the thread and its matters. A thread shared with
// anyone is `shared` (`chatThreadWriterOf`), for its owner too: everyone the
// thread is shared with reads every answer, so nothing only one of them could
// open may reach the model, and nothing in the thread becomes one person's
// memory. Every personal input of a turn is listed here with its decision;
// its consumer asks `personalContextAllowed` and never reads the mode itself,
// and `context-mode.test.ts` holds each `off` input to a consumer that asks.

const PERSONAL_CONTEXT_DECISION = {
  /** Off in a shared thread. */
  off: "off",
  /** Read in a shared thread too; the entry says why that is safe. */
  kept: "kept",
} as const;

type PersonalContextDecision =
  (typeof PERSONAL_CONTEXT_DECISION)[keyof typeof PERSONAL_CONTEXT_DECISION];

export const PERSONAL_CONTEXT_INPUTS = {
  /** The sender's personal (`user` scope) memories in the prompt. Firm and matter memories stay: every participant may open the thread's matters. */
  personalMemory: PERSONAL_CONTEXT_DECISION.off,
  /** The remember tools, and marking the thread's messages and compaction checkpoints for memory extraction. */
  memoryWrites: PERSONAL_CONTEXT_DECISION.off,
  /** Searching the sender's other chats (`search_past_chats`). */
  pastChats: PERSONAL_CONTEXT_DECISION.off,
  /** The sender's own browser through the extension: their sign-ins and site grants. */
  browser: PERSONAL_CONTEXT_DECISION.off,
  /** The sender's notes about websites, in the prompt and as tools. */
  browserSiteNotes: PERSONAL_CONTEXT_DECISION.off,
  /** External connectors and connecting one: their tools act with the sender's own connections. */
  externalConnectors: PERSONAL_CONTEXT_DECISION.off,
  /** Secrets the sender hands a turn (`request_secret` and its use). */
  secrets: PERSONAL_CONTEXT_DECISION.off,
  /** The sender's own calendar. */
  calendar: PERSONAL_CONTEXT_DECISION.off,
  /** The author's record of the skill this chat builds: their sources and checks. */
  skillBuild: PERSONAL_CONTEXT_DECISION.off,
  /** The sender's private marks on the active decision or statute; shared marks stay. */
  privateAnnotations: PERSONAL_CONTEXT_DECISION.off,
  /** The sender's name, language, time zone and edit author: who is asking, which every participant sees on the message anyway. */
  senderProfile: PERSONAL_CONTEXT_DECISION.kept,
  /** The sender's stored tool approvals: their own permission to act, applied to their own turn only. */
  toolGrants: PERSONAL_CONTEXT_DECISION.kept,
  /** Skills the sender may use: instructions they choose to run, whose results land in the thread like any answer. */
  skills: PERSONAL_CONTEXT_DECISION.kept,
  /** What the sender's request carries (active file, draft, decision, statute, attachments): their explicit input, whose matters the shared scope lock holds to every participant. */
  requestContext: PERSONAL_CONTEXT_DECISION.kept,
} as const satisfies Record<string, PersonalContextDecision>;

export type PersonalContextInput = keyof typeof PERSONAL_CONTEXT_INPUTS;

/** Whether a turn in a thread of this mode may read this personal input. */
export const personalContextAllowed = (
  mode: ChatThreadContextMode,
  input: PersonalContextInput,
): boolean => {
  switch (mode) {
    case CHAT_THREAD_CONTEXT_MODE.private:
      return true;
    case CHAT_THREAD_CONTEXT_MODE.shared:
      return PERSONAL_CONTEXT_INPUTS[input] === PERSONAL_CONTEXT_DECISION.kept;
    default:
      mode satisfies never;
      return panic("Unhandled chat thread context mode");
  }
};
