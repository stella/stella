import type { Result } from "better-result";
import { and, desc, eq, sql } from "drizzle-orm";

import { USER_FILE_URL_PREFIX } from "@stll/api-contract/user-file-url";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { chatMessages } from "@/api/db/schema";
import {
  DELIVERED_FILES_LISTED_MAX,
  deliveredFilesOf,
} from "@/api/handlers/chat/local-run-prompt";
import type { SafeId } from "@/api/lib/branded-types";
import { readChatCopyProjection } from "@/api/lib/chat/withdrawn-copies";

const STORED_FILE_PART = `$.data[*].source.value ? (@ starts with "${USER_FILE_URL_PREFIX}")`;

type ReadDeliveredFilesOptions = {
  caseLawDb?: Parameters<typeof readChatCopyProjection>[0]["caseLawDb"];
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
};

/**
 * The newest files the thread's answers delivered, newest first. Read from the
 * stored thread, not from the turn's history: a compacted answer leaves the
 * history while its files stay in the chat. Reads one answer more than the
 * prompt lists, so the prompt can say that there are more.
 */
export const readDeliveredFiles = async ({
  caseLawDb,
  safeDb,
  threadId,
}: ReadDeliveredFilesOptions): Promise<
  Result<ReturnType<typeof deliveredFilesOf>, SafeDbError>
> =>
  await safeDb(async (tx) => {
    const rows = await tx
      .select({ role: chatMessages.role, content: chatMessages.content })
      .from(chatMessages)
      .where(
        and(
          eq(chatMessages.threadId, threadId),
          eq(chatMessages.role, "assistant"),
          sql`jsonb_path_exists(${chatMessages.content}, ${STORED_FILE_PART}::jsonpath)`,
        ),
      )
      .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
      .limit(DELIVERED_FILES_LISTED_MAX + 1);
    if (rows.length === 0) {
      return [];
    }
    // An answer withdrawn from the history withholds its files here too.
    const { projection, subjectByThread } = await readChatCopyProjection({
      tx,
      threadIds: [threadId],
      values: rows,
      caseLawDb,
    });
    return deliveredFilesOf(
      rows
        .toReversed()
        .map((row) => projection.chat(row, subjectByThread.get(threadId)))
        .map(({ content, role }) => ({ parts: content.data, role })),
    );
  });
