import type { Result } from "better-result";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { USER_FILE_URL_PREFIX } from "@stll/api-contract/user-file-url";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { chatMessages, userFiles } from "@/api/db/schema";
import {
  DELIVERED_FILES_LISTED_MAX,
  deliveredFilesOf,
} from "@/api/handlers/chat/local-run-prompt";
import type { DeliveredFilesListing } from "@/api/handlers/chat/local-run-prompt";
import type { SafeId } from "@/api/lib/branded-types";
import { readChatCopyProjection } from "@/api/lib/chat/withdrawn-copies";
import { readCapped } from "@/api/lib/db/read-bounded";

const STORED_FILE_PART = `$.data[*].source.value ? (@ starts with "${USER_FILE_URL_PREFIX}")`;

type ReadDeliveredFilesOptions = {
  caseLawDb?: Parameters<typeof readChatCopyProjection>[0]["caseLawDb"];
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
};

/** The newest answers looked at for files; an older one's are not listed. */
export const DELIVERED_FILES_ANSWERS_MAX = 200;

/**
 * The newest files the thread's answers delivered, newest first. Read from the
 * stored thread, not from the turn's history: a compacted answer leaves the
 * history while its files stay in the chat.
 *
 * No column says which answer delivered a file, so answers are searched for
 * it. A chat that stores no file has none searched, and any other only its
 * newest ones, picked by index before their content is read. `more` says that
 * older answers were left out, which may have delivered files too.
 */
export const readDeliveredFiles = async ({
  caseLawDb,
  safeDb,
  threadId,
}: ReadDeliveredFilesOptions): Promise<
  Result<DeliveredFilesListing, SafeDbError>
> =>
  await safeDb(async (tx) => {
    const stored = await tx
      .select({ id: userFiles.id })
      .from(userFiles)
      .where(eq(userFiles.threadId, threadId))
      .limit(1);
    if (stored.length === 0) {
      return { files: [], more: false };
    }
    const answers = await readCapped(
      tx
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.threadId, threadId),
            eq(chatMessages.role, "assistant"),
          ),
        )
        .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)),
      DELIVERED_FILES_ANSWERS_MAX,
    );
    const searched = answers.type === "partial" ? answers.shown : answers.rows;
    const delivering = await readCapped(
      tx
        .select({ role: chatMessages.role, content: chatMessages.content })
        .from(chatMessages)
        .where(
          and(
            inArray(
              chatMessages.id,
              searched.map(({ id }) => id),
            ),
            sql`jsonb_path_exists(${chatMessages.content}, ${STORED_FILE_PART}::jsonpath)`,
          ),
        )
        .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)),
      DELIVERED_FILES_LISTED_MAX,
    );
    const rows =
      delivering.type === "partial" ? delivering.shown : delivering.rows;
    // Told by the reads, before withdrawn answers leave the rows.
    const more = answers.type === "partial" || delivering.type === "partial";
    if (rows.length === 0) {
      return { files: [], more };
    }
    // An answer withdrawn from the history withholds its files here too.
    const { projection, subjectByThread } = await readChatCopyProjection({
      tx,
      threadIds: [threadId],
      values: rows,
      caseLawDb,
    });
    const files = deliveredFilesOf(
      rows
        .toReversed()
        .map((row) => projection.chat(row, subjectByThread.get(threadId)))
        .map(({ content, role }) => ({ parts: content.data, role })),
    );
    return { files, more };
  });
