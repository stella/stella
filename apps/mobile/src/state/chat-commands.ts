import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import type { ChatCommandLedger } from "@stll/api-contract/chat-command-ledger";

import type { StoredSession } from "@/connection/session";

import { ownerOf } from "./chat-drafts";
import type { Owner } from "./chat-drafts";

/**
 * The sends and answers whose outcome is open, by thread. Kept past the
 * thread's screen, as the draft a send hands back is: sent again when the
 * member returns, it is still the same command.
 */
export const createChatCommands = (createId: () => string) => {
  const owners = new Map<string, Map<string, ChatCommandLedger>>();

  /** The commands of thread `threadId` under `session`. */
  const of = (session: Owner, threadId: string): ChatCommandLedger => {
    const owner = ownerOf(session);
    const threads = owners.get(owner) ?? new Map<string, ChatCommandLedger>();
    owners.set(owner, threads);
    const ledger = threads.get(threadId) ?? createChatCommandLedger(createId);
    threads.set(threadId, ledger);
    return ledger;
  };

  /** Forgets what was said under a session that ends. */
  const forget = (_reason: unknown, session: StoredSession): void => {
    owners.delete(ownerOf(session));
  };

  return { forget, of };
};
