import { eq, type SQL, sql } from "drizzle-orm";

import { SKILL_FROM_CHAT_REFUSAL_CODE } from "@stll/api-contract/agent-skills";

import { chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * How a request built from a thread's stored content outside the chat turn
 * (a title, a recap, suggested prompts, a skill, a passage edit, a compaction
 * summary, memory extraction) may send it.
 *
 * - `anonymized`: not at all. These requests have no anonymization step, and
 *   the thread used anonymized mode at least once.
 * - `memberComputer`: only to a model on the member's own computer, where the
 *   thread's turns run.
 * - `raw`: to any model the organization allows.
 */
export const THREAD_STORED_CONTENT_SEND_MODE = {
  anonymized: "anonymized",
  memberComputer: "member-computer",
  raw: "raw",
} as const;

export type ThreadStoredContentSendMode =
  (typeof THREAD_STORED_CONTENT_SEND_MODE)[keyof typeof THREAD_STORED_CONTENT_SEND_MODE];

/** The modes that let some model read a stored chat. */
export type ReadableStoredChat = Exclude<
  ThreadStoredContentSendMode,
  typeof THREAD_STORED_CONTENT_SEND_MODE.anonymized
>;

export const threadStoredContentSendModeOf = (
  row:
    | {
        usedAnonymization: boolean;
        /**
         * Any stored target counts, also one the contract no longer reads,
         * since only a computer is stored here.
         */
        chatLocalRunTarget: unknown;
      }
    | undefined,
): ThreadStoredContentSendMode => {
  // A missing thread reads as anonymized, so nothing is sent.
  if (row === undefined || row.usedAnonymization) {
    return THREAD_STORED_CONTENT_SEND_MODE.anonymized;
  }
  return row.chatLocalRunTarget === null
    ? THREAD_STORED_CONTENT_SEND_MODE.raw
    : THREAD_STORED_CONTENT_SEND_MODE.memberComputer;
};

/**
 * SQL predicate matching `threadStoredContentSendModeOf(row) === "raw"` for a
 * `chat_threads AS thread` alias: stored content may leave to a cloud model as
 * it is.
 */
export const threadStoredContentIsRawSql = (): SQL =>
  sql`thread.used_anonymization = false AND thread.chat_local_run_target IS NULL`;

/**
 * Why no cloud model reads a chat whose turns run on the member's computer:
 * the work beside such a chat runs on that member's computer or not at all.
 * The member reads what their computer answered; this is the cause beside it,
 * under the code the contract already has for such a chat.
 */
export const chatOnComputerRefusal = (): HandlerError<409> =>
  new HandlerError({
    status: 409,
    code: SKILL_FROM_CHAT_REFUSAL_CODE.localRunThread,
    message:
      "This chat runs on the member's computer, so no cloud model does this for it",
  });

/**
 * Read the send mode a thread's stored content leaves under, right before it
 * leaves. A turn sent in anonymized mode sets `used_anonymization` in the
 * transaction that stores it, so a read after the payload was loaded sees
 * every such turn that payload holds; a read taken earlier (at claim or queue
 * time) does not.
 */
export const readThreadStoredContentSendModeOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Pick<Transaction, "select">;
}): Promise<ThreadStoredContentSendMode> => {
  const rows = await tx
    .select({
      usedAnonymization: chatThreads.usedAnonymization,
      chatLocalRunTarget: chatThreads.chatLocalRunTarget,
    })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId))
    .limit(1);
  return threadStoredContentSendModeOf(rows.at(0));
};
