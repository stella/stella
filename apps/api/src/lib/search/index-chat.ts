import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { rootDb } from "@/api/db/root";
import {
  chatThreads,
  chatThreadSearchDocuments,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockChatThreadAgainstDeletionOnTx,
  withAggregateLock,
  withAggregateSavepoint,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { errorSystemFields } from "@/api/lib/errors/utils";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import { pgErrorFields } from "@/api/lib/pg-error";
import { CHAT_SEARCH_DISPLAY_METADATA_GENERATION } from "@/api/lib/search/chat-search-generation";
import type { SearchProjectionRepairFence } from "@/api/lib/search/projection-repair-fence";

import {
  chatSearchVectorSql,
  extractMessageSearchText,
} from "./chat-search-text";
import type { SearchablePersistedChatMessageContent } from "./chat-search-text";

const BACKFILL_BATCH_SIZE = 200;
/**
 * How much message text one step indexes, so an edit that waits for the step
 * waits briefly. A native Postgres builds the vectors of this much text in
 * under a tenth of a second. A longer message is a page of its own.
 */
export const CHAT_SEARCH_PAGE_TEXT_MAX = 100_000;
/**
 * How many stored bytes of message content, tool parts included, one step
 * reads. Tool parts are read and dropped, which costs far less than indexing
 * the same amount of text.
 */
export const CHAT_SEARCH_PAGE_STORED_MAX = 1_000_000;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

type ChatSearchMessageRow = {
  content: SearchablePersistedChatMessageContent;
  createdAtToken: TimestampCasToken;
  id: SafeId<"chatMessage">;
  role: "assistant" | "system" | "user";
  /** Messages the read found from the cursor on, before the size limit. */
  windowRows: number;
};

/** Which of a thread's messages a rebuild writes. */
type MessageSelection = "all" | "changed";

type IndexedChatMessage = { message: ChatSearchMessageRow; text: string };

type ChatIndexDatabase = Pick<typeof rootDb, "execute" | "select">;

/**
 * How one rebuild reaches the database. Each step runs in its own transaction
 * and holds the thread's row against a deletion before it reads or writes, so
 * it takes the row and the documents in the deletion's order. A refresh yields
 * to a document of a later thread time. A repair writes for one revision of
 * the thread's mark: behind every other repair of the thread, and only while
 * the mark still holds that revision. So the last edit's repair writes last,
 * whatever the clocks of the servers said. An edit takes no part in this
 * order: a plain update of the thread never waits for a step, and one that
 * locks the thread's row waits for the step under way, not for the rebuild or
 * for another repair queued behind it.
 */
type ChatIndexRun = {
  type: "refresh" | "repair";
  step: <T>(
    threadId: SafeId<"chatThread">,
    work: (database: ChatIndexDatabase) => Promise<T>,
  ) => Promise<ChatIndexStep<T>>;
};

/** `superseded`: the thread is gone, or the mark is gone or names a newer
 *  edit, whose repair has the thread now. */
type ChatIndexStep<T> = { status: "done"; value: T } | { status: "superseded" };

/**
 * For a thread the index holds nothing or an old form of. Given a transaction,
 * the steps are its savepoints and the thread's row stays held to its end, so
 * that transaction must hold none of the thread's search documents before.
 */
export const refreshRun = (
  database: Pick<typeof rootDb, "transaction">,
): ChatIndexRun => ({
  type: "refresh",
  step: async (threadId, work) =>
    await withAggregateSavepoint(database, async (tx) =>
      (await lockChatThreadAgainstDeletionOnTx({ threadId, tx }))
        ? { status: "done", value: await work(tx) }
        : { status: "superseded" },
    ),
});

const repairRun = (
  { kind, revision, sourceId }: SearchProjectionRepairFence<"chat-thread">,
  database: Pick<typeof rootDb, "transaction">,
): ChatIndexRun => ({
  type: "repair",
  step: async (threadId, work) =>
    await withAggregateTransaction(database, async (tx) => {
      // The wait for another repair comes before the thread's row, so a
      // waiting repair holds nothing an edit of the thread asks for.
      await withAggregateLock({
        aggregate: "chatThreadSearchRebuild",
        id: threadId,
        tx,
      });
      if (!(await lockChatThreadAgainstDeletionOnTx({ threadId, tx }))) {
        return { status: "superseded" };
      }
      const current = await tx
        .select({ revision: searchProjectionRepairQueue.revision })
        .from(searchProjectionRepairQueue)
        .where(
          and(
            eq(searchProjectionRepairQueue.kind, kind),
            eq(searchProjectionRepairQueue.sourceId, sourceId),
            eq(searchProjectionRepairQueue.revision, revision),
          ),
        )
        .limit(1);
      return current.length === 0
        ? { status: "superseded" }
        : { status: "done", value: await work(tx) };
    }),
});

/** Recompute the search document for one thread (title + rolled-up
 *  message text) plus the per-message history search documents.
 *  Tenancy is not stored here; search queries derive it by joining
 *  back to `chat_threads` or through RLS on the owning thread. Safe
 *  to call after any thread mutation; a missing thread is a no-op.
 *
 *  Messages are keyset-paginated by `(created_at, id)` in bounded
 *  pages rather than eager-loaded in one shot: a long thread that is
 *  re-indexed after every message persist must not re-read its whole
 *  history into memory on each send. The rolled-up thread text is
 *  accumulated page by page and stops growing once the thread text cap
 *  is reached, so the stored thread tsv/text is byte-identical to the
 *  previous full-history build for any thread under the cap. Per-message
 *  search documents are still written for every page (all messages stay
 *  individually searchable), so paging continues past the thread-text
 *  cap. This is a background derived-document refresh after a thread
 *  mutation, not on the request hot path. */
export const upsertChatThreadSearchDocument = async (
  threadId: SafeId<"chatThread">,
  run: ChatIndexRun = refreshRun(rootDb),
): Promise<void> => {
  const read = await run.step(
    threadId,
    async (database) =>
      await database
        .select({
          id: chatThreads.id,
          title: chatThreads.title,
          updatedAtToken: timestampCasToken(chatThreads.updatedAt),
          indexedGeneration: chatThreadSearchDocuments.previewGeneration,
        })
        .from(chatThreads)
        .leftJoin(
          chatThreadSearchDocuments,
          eq(chatThreadSearchDocuments.threadId, chatThreads.id),
        )
        .where(eq(chatThreads.id, threadId))
        .limit(1),
  );
  const thread = read.status === "done" ? read.value.at(0) : undefined;
  if (thread === undefined) {
    return;
  }
  const { id, indexedGeneration, title, updatedAtToken } = thread;

  const searchableText = await rollUpThreadText({
    // While the thread's own document is not of the current form, its
    // messages' documents may not be either.
    messages:
      indexedGeneration === CHAT_SEARCH_DISPLAY_METADATA_GENERATION
        ? "changed"
        : "all",
    run,
    threadId: id,
    threadUpdatedAtToken: updatedAtToken,
  });
  if (searchableText === null) {
    return;
  }
  await run.step(threadId, async (database) => {
    // The vector is built only for a text that differs from the stored one: a
    // chat past the text cap keeps its document through every further turn.
    // audit: skip - derived search projection; the edit that moved the thread's time is audited
    const kept = await database.execute(sql`
      UPDATE chat_thread_search_documents
      SET updated_at = ${updatedAtToken}::timestamptz
      WHERE thread_id = ${id}
        AND preview_generation = ${CHAT_SEARCH_DISPLAY_METADATA_GENERATION}::uuid
        AND tsv IS NOT NULL
        AND title = ${title}
        AND searchable_text = ${searchableText}
        ${onlyInRefresh(run, sql`AND updated_at <= ${updatedAtToken}::timestamptz`)}
      RETURNING thread_id
    `);
    if (kept.length > 0) {
      return;
    }
    await database.execute(sql`
      INSERT INTO chat_thread_search_documents (
        thread_id, title, searchable_text, preview_generation, updated_at, tsv
      ) VALUES (
        ${id},
        ${title},
        ${searchableText},
        NULL,
        ${updatedAtToken}::timestamptz,
        ${chatSearchVectorSql(sql`coalesce(${title}, '') || ' ' || coalesce(${searchableText}, '')`)}
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        title = EXCLUDED.title,
        searchable_text = EXCLUDED.searchable_text,
        preview_generation = NULL,
        updated_at = EXCLUDED.updated_at,
        tsv = EXCLUDED.tsv
      ${onlyInRefresh(run, sql`WHERE EXCLUDED.updated_at >= chat_thread_search_documents.updated_at`)}
    `);
    await database.execute(sql`
      UPDATE chat_thread_search_documents
      SET preview_generation = ${CHAT_SEARCH_DISPLAY_METADATA_GENERATION}::uuid
      WHERE thread_id = ${id}
        AND updated_at = ${updatedAtToken}::timestamptz
    `);
  });
};

/** A refresh replaces only documents of an earlier or the same thread time. */
const onlyInRefresh = (run: ChatIndexRun, condition: SQL): SQL => {
  switch (run.type) {
    case "refresh":
      return condition;
    case "repair":
      return sql``;
    default:
      run.type satisfies never;
      return panic("Unknown chat index run");
  }
};

/** Rebuilds the search documents of the thread whose mark `fence` names. */
export const repairChatThreadSearchDocument = async (
  fence: SearchProjectionRepairFence<"chat-thread">,
  database: Pick<typeof rootDb, "transaction">,
): Promise<void> => {
  await upsertChatThreadSearchDocument(
    toSafeId<"chatThread">(fence.sourceId),
    repairRun(fence, database),
  );
};

/** Page through a thread's messages by `(created_at, id)`, write the
 *  per-message search documents for each page, and accumulate the
 *  rolled-up thread text: the prose of every `text` part across all
 *  messages, in order, from both the user and the assistant (tool-call,
 *  reasoning, and data parts carry no user-meaningful prose and are
 *  skipped). The returned text is byte-identical to a full-history build
 *  for any thread whose rolled-up text is at or under
 *  `chatSearchTextMaxLength`: parts are joined with a single space in
 *  `(created_at, id)` order and the same cap is applied. Once the cap is
 *  reached we stop accumulating thread text (further messages cannot
 *  change a `slice(0, cap)` result) but keep paging so every message
 *  still gets a per-message search document. A page ends at the row limit,
 *  at `CHAT_SEARCH_PAGE_STORED_MAX` or at `CHAT_SEARCH_PAGE_TEXT_MAX`,
 *  whichever comes first. `null` once a step is superseded.
 *
 *  Note: the previous build ordered messages by `created_at` only, with
 *  no tiebreaker, so the relative order of same-timestamp messages was
 *  database-defined (undefined). Adding `id` as a deterministic
 *  tiebreaker only makes that order stable; there is no defined prior
 *  order to diverge from. */
const rollUpThreadText = async ({
  messages: selection,
  run,
  threadId,
  threadUpdatedAtToken,
}: {
  messages: MessageSelection;
  run: ChatIndexRun;
  threadId: SafeId<"chatThread">;
  threadUpdatedAtToken: TimestampCasToken;
}): Promise<string | null> => {
  const textParts: string[] = [];
  let accumulatedLength = 0;
  let threadTextFull = false;
  // Id-only cursor resolved in-DB: comparing against the boundary row's exact
  // (created_at, id) avoids round-tripping created_at through a JS Date, which
  // would truncate Postgres microseconds and could re-read or stall on a page
  // of same-millisecond rows.
  let cursor: SafeId<"chatMessage"> | undefined;
  // Stored sizes are compressed, so repetitive messages can be far longer than
  // the read expects. After a page cut by its text the next one reads as many
  // messages as fitted, and one more to see whether it is cut again.
  let windowLimit = BACKFILL_BATCH_SIZE;

  for (;;) {
    const limit = windowLimit;
    const where = cursor
      ? sql`thread_id = ${threadId}
          AND (created_at, id) > (select created_at, id from chat_messages where id = ${cursor})`
      : sql`thread_id = ${threadId}`;

    // db-await-in-loop: one keyset page and its batched write per iteration
    const step = await run.step(threadId, async (database) => {
      const messages = await database.execute<ChatSearchMessageRow>(sql`
        SELECT id, role, content, created_at::text AS "createdAtToken",
          window_rows AS "windowRows"
        FROM (
          SELECT id, role, content, created_at,
            count(*) OVER ()::int AS window_rows,
            sum(pg_column_size(content)) OVER (
              ORDER BY created_at, id
              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS stored_before
          FROM (
            SELECT id, role, content, created_at
            FROM chat_messages
            WHERE ${where}
            ORDER BY created_at, id
            LIMIT ${limit}
          ) AS message_window
        ) AS sized
        WHERE coalesce(stored_before, 0) < ${CHAT_SEARCH_PAGE_STORED_MAX}
        ORDER BY created_at, id
      `);
      const page = takeIndexPage(messages);
      await upsertChatMessageSearchDocuments({
        database,
        page,
        run,
        selection,
        threadId,
        threadUpdatedAtToken,
      });
      return { page, cutByText: page.length < messages.length };
    });
    if (step.status === "superseded") {
      return null;
    }
    const { cutByText, page } = step.value;

    for (const { text } of page) {
      if (threadTextFull) {
        break;
      }
      if (!text) {
        continue;
      }

      textParts.push(text);
      // +1 per part beyond the first accounts for the single-space join.
      accumulatedLength += text.length + (textParts.length > 1 ? 1 : 0);
      if (accumulatedLength >= LIMITS.chatSearchTextMaxLength) {
        threadTextFull = true;
      }
    }

    const last = page.at(-1);
    if (
      !last ||
      (last.message.windowRows < limit &&
        page.length === last.message.windowRows)
    ) {
      break;
    }
    cursor = last.message.id;
    windowLimit = Math.min(
      cutByText ? page.length + 1 : limit * 2,
      BACKFILL_BATCH_SIZE,
    );
  }

  return textParts.join(" ").slice(0, LIMITS.chatSearchTextMaxLength);
};

/** The leading messages whose text fits one step, and always the first. */
const takeIndexPage = (
  messages: readonly ChatSearchMessageRow[],
): IndexedChatMessage[] => {
  const page: IndexedChatMessage[] = [];
  let length = 0;
  for (const message of messages) {
    const text = extractMessageSearchText(message.content);
    length += text.length;
    if (page.length > 0 && length > CHAT_SEARCH_PAGE_TEXT_MAX) {
      break;
    }
    page.push({ message, text });
  }
  return page;
};

/**
 * Writes the documents of a page's messages. For a selection of the changed
 * ones every text is still sent and compared with the stored one; the vectors
 * and index writes of the messages that stayed the same are saved. The vector
 * itself is not compared: see `CHAT_SEARCH_DISPLAY_METADATA_GENERATION`.
 */
const upsertChatMessageSearchDocuments = async ({
  database,
  page,
  run,
  selection,
  threadId,
  threadUpdatedAtToken,
}: {
  database: Pick<ChatIndexDatabase, "execute">;
  page: readonly IndexedChatMessage[];
  run: ChatIndexRun;
  selection: MessageSelection;
  threadId: SafeId<"chatThread">;
  threadUpdatedAtToken: TimestampCasToken;
}): Promise<void> => {
  if (page.length === 0) {
    return;
  }

  const payload = page.map(({ message, text }) => ({
    message_id: message.id,
    role: message.role,
    searchable_text: text,
    created_at: message.createdAtToken,
  }));

  await database.execute(sql`
    INSERT INTO chat_message_search_documents (
      message_id, thread_id, role, searchable_text, tsv, created_at, updated_at
    )
    SELECT
      v.message_id,
      ${threadId}::uuid,
      v.role,
      v.searchable_text,
      ${chatSearchVectorSql(sql`v.searchable_text`)},
      v.created_at,
      ${threadUpdatedAtToken}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(payload)}::text::jsonb) AS v(
      message_id uuid,
      role text,
      searchable_text text,
      created_at timestamptz
    )
    LEFT JOIN chat_message_search_documents stored
      ON stored.message_id = v.message_id
    WHERE ${selection === "all"}
      OR stored.message_id IS NULL
      OR stored.tsv IS NULL
      OR stored.thread_id <> ${threadId}::uuid
      OR stored.role <> v.role
      OR stored.created_at <> v.created_at
      OR stored.searchable_text <> v.searchable_text
    ON CONFLICT (message_id) DO UPDATE SET
      thread_id = EXCLUDED.thread_id,
      role = EXCLUDED.role,
      searchable_text = EXCLUDED.searchable_text,
      tsv = EXCLUDED.tsv,
      created_at = EXCLUDED.created_at,
      updated_at = EXCLUDED.updated_at
    ${onlyInRefresh(run, sql`WHERE EXCLUDED.updated_at >= chat_message_search_documents.updated_at`)}
  `);
};

/** Periodic repair: index every thread with a missing or stale projection.
 *  Idempotent and resumable. Keyset-paginates by thread id so a thread that
 *  cannot be indexed (e.g. deleted mid-run) advances the cursor instead of
 *  looping. */
type BackfillChatThreadSearchIndexOptions = {
  signal?: AbortSignal;
  database?: Pick<typeof rootDb, "execute" | "transaction">;
};

// oxlint-disable-next-line require-search-scope/require-search-scope -- tenant-wide repair job, not a request path: it selects only the ids of threads whose projection row is missing or stale and returns no projection content to any caller
export const chatThreadBackfillCandidatesQuery = (cursor: string) => sql`
  SELECT t.id
  FROM chat_threads t
  LEFT JOIN chat_thread_search_documents d ON d.thread_id = t.id
  LEFT JOIN LATERAL (
    SELECT 1 AS missing
    FROM chat_messages m
    LEFT JOIN chat_message_search_documents md ON md.message_id = m.id
    WHERE m.thread_id = t.id AND md.message_id IS NULL
    LIMIT 1
  ) mm ON TRUE
  WHERE t.id > ${cursor}::uuid
    AND (
      d.thread_id IS NULL
      -- The previous writer stored UUIDv7 passage generations. The
      -- reserved display-metadata generation marks the current projection.
      OR d.preview_generation IS DISTINCT FROM
        ${CHAT_SEARCH_DISPLAY_METADATA_GENERATION}::uuid
      OR mm.missing IS NOT NULL
    )
  ORDER BY t.id
  LIMIT ${BACKFILL_BATCH_SIZE}
`;

export const backfillChatThreadSearchIndex = async ({
  signal,
  database = rootDb,
}: BackfillChatThreadSearchIndexOptions = {}): Promise<number> => {
  let cursor = ZERO_UUID;
  let total = 0;

  for (;;) {
    if (signal?.aborted) {
      return total;
    }
    // db-await-in-loop: keyset page per iteration; the page is the batch
    const batch = await database.execute<{ id: SafeId<"chatThread"> }>(
      chatThreadBackfillCandidatesQuery(cursor),
    );

    const last = batch.at(-1);
    if (!last) {
      break;
    }

    for (const row of batch) {
      if (signal?.aborted) {
        return total;
      }
      try {
        // db-await-in-loop: per-thread rebuild so one failing thread is logged and skipped without failing its page; each rebuild reads the thread's messages in bounded pages, and the repair page bounds the threads per pass
        await upsertChatThreadSearchDocument(row.id, refreshRun(database));
      } catch (error) {
        captureError(
          error,
          handlerErrorContext("search.backfillChatThreadSearchIndex", {
            feature: "chat_search.backfill",
            threadId: row.id,
          }),
        );
        logger.error("chat_search.backfill_failed", {
          threadId: row.id,
          ...errorSystemFields(error),
          ...pgErrorFields(error),
        });
      }
    }

    cursor = String(last.id);
    total += batch.length;
    logger.info("chat_search.backfill_progress", { indexed: total });
  }

  return total;
};
