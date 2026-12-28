import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import { CITATION_CHECK_CHAT_ANONYMIZED_CODE } from "@stll/api-contract/citation-check";
import type { CitationCheckRefusalCode } from "@stll/api-contract/citation-check";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { readableChatThreadPredicate } from "@/api/lib/chat/thread-access";
import {
  THREAD_STORED_CONTENT_SEND_MODE,
  threadStoredContentSendModeOf,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * Whether a sentence from a chat's answer may be sent to the decision model.
 * The answer shows the values the chat withheld from its own model, and a
 * check has no anonymization step, so a chat that ever withheld one is
 * refused. An anonymized turn marks its chat before its answer is written, so
 * a read taken here covers every answer the caller can have seen.
 */
export const admitLinkedClaim = async ({
  reader,
  safeDb,
  threadId,
}: {
  reader: Parameters<typeof readableChatThreadPredicate>[0];
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
}): Promise<Result<void, HandlerError | SafeDbError>> => {
  const read = await safeDb(
    async (tx) =>
      await tx
        .select({
          usedAnonymization: chatThreads.usedAnonymization,
          chatLocalRunTarget: chatThreads.chatLocalRunTarget,
        })
        .from(chatThreads)
        .where(
          and(
            eq(chatThreads.id, threadId),
            readableChatThreadPredicate(reader),
          ),
        )
        .limit(1),
  );
  if (Result.isError(read)) {
    return Result.err(read.error);
  }
  const thread = read.value.at(0);
  if (thread === undefined) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: CHAT_THREAD_NOT_FOUND_ERROR_CODE satisfies CitationCheckRefusalCode,
        message: "Chat thread not found",
      }),
    );
  }
  const sendMode = threadStoredContentSendModeOf(thread);
  switch (sendMode) {
    // The member picks one sentence and asks for its check, which only the
    // organization's decision model makes, wherever the chat runs.
    case THREAD_STORED_CONTENT_SEND_MODE.memberComputer:
    case THREAD_STORED_CONTENT_SEND_MODE.raw:
      return Result.ok(undefined);
    case THREAD_STORED_CONTENT_SEND_MODE.anonymized:
      return Result.err(
        new HandlerError({
          status: 403,
          code: CITATION_CHECK_CHAT_ANONYMIZED_CODE satisfies CitationCheckRefusalCode,
          message:
            "Citation checks are unavailable for anonymized conversations",
        }),
      );
    default:
      sendMode satisfies never;
      return panic("Unhandled thread send mode");
  }
};
