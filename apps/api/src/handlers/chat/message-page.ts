import { Result } from "better-result";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner-stored";
import {
  type UnscannedContentReason,
  unscannedContentReasons,
} from "@stll/api-contract/file-scan-warnings";

import { lifecycleIn } from "@/api/db/literal-comparison";
import type { Transaction } from "@/api/db/root";
import type { SafeDb, SafeDbError, SafeDbOrTx } from "@/api/db/safe-db";
import { withScopedTx } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
} from "@/api/db/schema";
import {
  chatMessageFromPersisted,
  clientVisibleChatPart,
  getChatAttachmentUrl,
  isChatAttachmentPart,
  normalizePersistedChatMessageContent,
} from "@/api/handlers/chat/chat-message-parts";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/handlers/chat/chat-turn-state";
import type { StoredHistory } from "@/api/handlers/chat/stream-message-identity";
import type {
  ChatMessageMetadata,
  ChatMessageRole,
  ChatPart,
  ChatTurnTiming,
  PersistedChatMessageContent,
} from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import { storedLevelOf } from "@/api/lib/chat/run-target";
import { messageTurnTiming } from "@/api/lib/chat/turn-timing";
import { readChatCopyProjection } from "@/api/lib/chat/withdrawn-copies";
import { LIMITS } from "@/api/lib/limits";
import {
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedChatMessageId } from "@/api/lib/safe-id-boundaries";
import { parseUserFileId } from "@/api/lib/user-files/types";

export type ClientMessage = {
  createdAt: string;
  edited: boolean;
  id: SafeId<"chatMessage">;
  metadata?: ChatMessageMetadata;
  role: ChatMessageRole;
  revision: number;
  parts: ChatPart[];
};

/** A file the page holds no row of says nothing of its content. */
const NO_REASONS: readonly UnscannedContentReason[] = [];

/** What the page serves of a stored file beside a part that references it. */
export type ServedFileDetails = {
  /** The blur placeholder, when a thumbnail was generated. */
  placeholder: string | null;
  /** Why some of the file's content was not scanned when it was stored. */
  unscannedContent: UnscannedContentReason[];
};

/**
 * Attach what the referenced file's row holds of it: the stored blur
 * placeholder, so the client can render a blur-up while the thumbnail loads
 * (the thumbnail URL itself is derived client-side from the user-file id),
 * and the reasons part of the file was not scanned, read from its stored scan
 * warnings. The row is the only source of the reasons: whatever a stored part
 * says of them is replaced, so a value a client wrote into a part never
 * reaches the page, and a file that holds none shows none.
 */
const attachServedFileDetails = (
  parts: ChatPart[],
  detailsById: ReadonlyMap<string, ServedFileDetails>,
): ChatPart[] =>
  parts.map((part) => {
    if (!isChatAttachmentPart(part)) {
      return part;
    }
    const fileId = parseUserFileId(getChatAttachmentUrl(part));
    const details = fileId ? detailsById.get(fileId) : undefined;
    const placeholder = details?.placeholder ?? null;
    const unscannedContent =
      details === undefined ? NO_REASONS : details.unscannedContent;
    const { unscannedContent: stored, ...metadata } = part.metadata ?? {};
    if (
      placeholder === null &&
      unscannedContent.length === 0 &&
      stored === undefined
    ) {
      return part;
    }
    return {
      ...part,
      metadata: {
        ...metadata,
        ...(placeholder === null ? {} : { placeholder }),
        ...(unscannedContent.length === 0
          ? {}
          : { unscannedContent: [...unscannedContent] }),
      },
    };
  });

// The cursor is the boundary message id alone. loadChatMessagePage resolves
// that row's exact (createdAt, id) in-DB, so the cursor never round-trips a
// timestamp through a millisecond-precision JS Date; messages sharing a
// millisecond (e.g. inserted in one transaction, which share now()) cannot be
// skipped. A malformed id is rejected here so it never reaches the uuid cast.
export const encodeMessagePageCursor = (id: SafeId<"chatMessage">): string =>
  encodePaginationCursor([id]);

export const decodeMessagePageCursor = (
  cursor: string,
): SafeId<"chatMessage"> | null => {
  const parts = decodePaginationCursor(cursor);
  if (!parts || parts.length !== 1) {
    return null;
  }

  const [rawId] = parts;
  if (!isUuidPaginationCursorPart(rawId)) {
    return null;
  }

  return brandPersistedChatMessageId(rawId);
};

type LoadChatMessagePageOnTxArgs = {
  tx: Transaction;
  threadId: SafeId<"chatThread">;
  /** The thread's owner: a page with a message of anyone else is its members'. */
  userId: SafeId<"user">;
  /** Boundary message id; the page returns rows strictly older than it. */
  before?: SafeId<"chatMessage"> | undefined;
};

type LoadChatMessagePageArgs = SafeDbOrTx &
  Omit<LoadChatMessagePageOnTxArgs, "tx">;

/**
 * Who may have written a page of a thread.
 * - `owner`: its owner wrote every message, and no one else can write one.
 * - `members`: it holds another member's message, or the thread is shared,
 *   so it may. What a member wrote stays theirs once every share has ended.
 */
type ChatMessagePageWriters = "owner" | "members";

export type ChatMessagePage = {
  /** The thread's turn not yet settled (accepted, running, or awaiting the
   *  user), which the page stops; null when every turn has settled. */
  activeTurnId: SafeId<"chatTurn"> | null;
  /** The level that turn is held to (`storedLevelOf`); null when there is
   *  none. */
  activeTurnApprovals: DesktopRunnerApprovalMode | null;
  messages: ClientMessage[];
  olderCursor: string | null;
  /** Who may have written the page, from its own snapshot. */
  writers: ChatMessagePageWriters;
  /** Whether the thread had used anonymized mode as the page was read, from
   *  the page's own snapshot: a turn marks its thread as it stores its first
   *  message, so a page of an unmarked thread holds no anonymized turn. False
   *  for an empty page, which holds none either. */
  usedAnonymization: boolean;
  /** ISO timestamp of the newest message in this page (the last ascending
   *  row), or null when the page is empty. For the most-recent page this is
   *  the thread's last-activity timestamp. */
  lastActivityAt: string | null;
};

/**
 * Core query, callable directly against an already-open transaction so
 * callers sharing one scoped tx (e.g. get-messages.ts) can run it without
 * paying for a second `set_config`.
 */
const loadChatMessagePageOnTx = async ({
  tx,
  threadId,
  userId,
  before,
}: LoadChatMessagePageOnTxArgs): Promise<ChatMessagePage> => {
  const pageSize = normalizeTenantPageLimit(LIMITS.chatMessagesPageSizeDefault);

  // The thread's unsettled turn is read in the same statement as its
  // messages, so both come from one snapshot. Read apart, a turn accepted (its
  // message and its row commit together) or settled between the two reads
  // pairs a running turn with a page missing its message, or a page missing
  // its answer with no running turn.
  const isActiveTurn = and(
    eq(chatTurns.threadId, threadId),
    lifecycleIn(chatTurns.status, [...ACTIVE_CHAT_TURN_STATUSES]),
  );
  const activeTurnId = tx
    .select({ id: chatTurns.id })
    .from(chatTurns)
    .where(isActiveTurn)
    .limit(1);
  const activeTurnApprovals = tx
    .select({ approvals: chatTurns.placedApprovals })
    .from(chatTurns)
    .where(isActiveTurn)
    .limit(1);
  const usedAnonymization = tx
    .select({ usedAnonymization: chatThreads.usedAnonymization })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId))
    .limit(1);
  const rows = await tx
    .select({
      activeTurnId: sql<SafeId<"chatTurn"> | null>`(${activeTurnId})`,
      activeTurnApprovals: sql<DesktopRunnerApprovalMode | null>`(${activeTurnApprovals})`,
      // In the same statement, so who may have written the page is read
      // from the snapshot the page is.
      byOwner: sql<boolean>`${chatMessages.userId} = ${userId}`,
      shared: sql<boolean>`EXISTS (SELECT 1 FROM ${chatThreadShares} WHERE ${chatThreadShares.threadId} = ${threadId})`,
      // A thread this read cannot see never passes for an unmarked one.
      usedAnonymization: sql<boolean>`COALESCE((${usedAnonymization}), TRUE)`,
      id: chatMessages.id,
      role: chatMessages.role,
      content: chatMessages.content,
      revision: chatMessages.revision,
      createdAt: chatMessages.createdAt,
      turnTiming: messageTurnTiming({
        messageId: chatMessages.id,
        threadId: chatMessages.threadId,
      }),
    })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.threadId, threadId),
        // Compare the full-precision (createdAt, id) tuple in-DB against
        // the boundary row (looked up by id), so the comparison stays at
        // the column's microsecond precision instead of the cursor's
        // millisecond JS Date.
        before
          ? sql`(${chatMessages.createdAt}, ${chatMessages.id}) < (select b.created_at, b.id from chat_messages b where b.id = ${before})`
          : undefined,
      ),
    )
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
    .limit(pageSize + 1);

  const hasOlder = rows.length > pageSize;
  const pageAscending = rows.slice(0, pageSize).toReversed();

  const oldest = pageAscending.at(0);
  const olderCursor =
    hasOlder && oldest ? encodeMessagePageCursor(oldest.id) : null;

  const lastActivityAt = pageAscending.at(-1)?.createdAt.toISOString() ?? null;

  // No message, no turn: a turn's row commits with its message.
  const activeTurn = rows.at(0);

  return {
    activeTurnId: activeTurn?.activeTurnId ?? null,
    activeTurnApprovals:
      typeof activeTurn?.activeTurnId === "string"
        ? storedLevelOf(activeTurn.activeTurnApprovals)
        : null,
    messages: await projectPageRowsOnTx({
      rows: pageAscending,
      tx,
      threadId,
    }),
    olderCursor,
    writers:
      rows.at(0)?.shared === true || pageAscending.some((row) => !row.byOwner)
        ? "members"
        : "owner",
    usedAnonymization: rows.at(0)?.usedAnonymization === true,
    lastActivityAt,
  };
};

/**
 * Rows as the thread's page serves them: each message with its stored
 * timestamp, its attachments carrying the placeholders of the files they
 * reference.
 */
export const projectPageRowsOnTx = async ({
  rows,
  tx,
  threadId,
  withdrawal,
}: {
  threadId: SafeId<"chatThread">;
  withdrawal?: WithdrawnCopyProjection;
  rows: readonly ChatMessagePageRow[];
  tx: Transaction;
}): Promise<ClientMessage[]> => {
  const read =
    withdrawal === undefined
      ? await readChatCopyProjection({
          tx,
          threadIds: [threadId],
          values: rows,
        })
      : {
          projection: withdrawal,
          subjectByThread: new Map<
            SafeId<"chatThread">,
            SafeId<"caseLawDecision"> | null
          >(),
        };
  const masked = rows.map((row) =>
    read.projection.chat(row, read.subjectByThread.get(threadId)),
  );
  const detailsById = await loadServedFileDetailsOnTx({
    rows: masked,
    tx,
  });
  return masked.map((row) => clientMessageFromPageRow(row, detailsById));
};

/**
 * Load one descending page of a thread's messages, returned ascending
 * (oldest-first), plus a cursor to fetch the page strictly older than the
 * oldest row. `before` walks backwards through history; omit it for the most
 * recent page.
 */
export const loadChatMessagePage = async ({
  threadId,
  userId,
  before,
  ...handle
}: LoadChatMessagePageArgs): Promise<Result<ChatMessagePage, SafeDbError>> =>
  await withScopedTx(
    handle,
    async (tx) =>
      await loadChatMessagePageOnTx({ tx, threadId, userId, before }),
  );

/**
 * The thread's messages `messageIds` names, as its page serves them, in
 * thread order. Naming none reads nothing.
 */
export const loadClientMessages = async ({
  messageIds,
  threadId,
  ...handle
}: SafeDbOrTx & {
  messageIds: readonly SafeId<"chatMessage">[];
  threadId: SafeId<"chatThread">;
}): Promise<Result<ClientMessage[], SafeDbError>> => {
  if (messageIds.length === 0) {
    return Result.ok([]);
  }
  return await withScopedTx(handle, async (tx) => {
    const rows = await tx
      .select({
        id: chatMessages.id,
        role: chatMessages.role,
        content: chatMessages.content,
        revision: chatMessages.revision,
        createdAt: chatMessages.createdAt,
        turnTiming: messageTurnTiming({
          messageId: chatMessages.id,
          threadId: chatMessages.threadId,
        }),
      })
      .from(chatMessages)
      .where(
        and(
          eq(chatMessages.threadId, threadId),
          inArray(chatMessages.id, [...messageIds]),
        ),
      )
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
      .limit(messageIds.length);
    return await projectPageRowsOnTx({ rows, tx, threadId });
  });
};

/**
 * What a run's client-visible stream reads of the history the run was handed,
 * once a snapshot needs it: each message as the page serves it, by id, to the
 * member `safeDb` acts for.
 */
export const servedHistoryReader =
  ({
    historyIds,
    safeDb,
    threadId,
  }: {
    /** Every stored message the run was handed except the one it continues. */
    historyIds: readonly SafeId<"chatMessage">[];
    safeDb: SafeDb;
    threadId: SafeId<"chatThread">;
  }): StoredHistory["loadServed"] =>
  async () =>
    (
      await loadClientMessages({ messageIds: historyIds, safeDb, threadId })
    ).map((served) => new Map(served.map((message) => [message.id, message])));

type ChatMessagePageRow = {
  content: PersistedChatMessageContent;
  createdAt: Date;
  id: SafeId<"chatMessage">;
  role: ChatMessageRole;
  turnTiming?: ChatTurnTiming | null;
  revision: number;
};

export const clientMessageFromPageRow = (
  row: ChatMessagePageRow,
  detailsById: ReadonlyMap<string, ServedFileDetails>,
): ClientMessage => {
  const message = chatMessageFromPersisted(row);
  let metadata = message.metadata;
  if (
    row.turnTiming !== undefined &&
    (row.turnTiming !== null || metadata !== undefined)
  ) {
    metadata = { ...metadata, turnTiming: row.turnTiming ?? undefined };
  }
  return {
    createdAt: row.createdAt.toISOString(),
    edited: row.revision > 0,
    id: message.id,
    ...(metadata === undefined ? {} : { metadata }),
    role: message.role,
    revision: row.revision,
    parts: attachServedFileDetails(message.parts, detailsById).map(
      clientVisibleChatPart,
    ),
  };
};

type LoadServedFileDetailsOnTxArgs = {
  tx: Transaction;
  rows: readonly { content: PersistedChatMessageContent }[];
};

/**
 * What a page says of the files its messages attach, whichever of the
 * thread's members uploaded them: the row policy admits the files of the
 * threads the caller reads.
 */
const loadServedFileDetailsOnTx = async ({
  tx,
  rows,
}: LoadServedFileDetailsOnTxArgs): Promise<Map<string, ServedFileDetails>> => {
  const referencedFileIds = new Set<SafeId<"userFile">>();
  for (const row of rows) {
    for (const part of normalizePersistedChatMessageContent(row.content)
      .parts) {
      if (!isChatAttachmentPart(part)) {
        continue;
      }
      const fileId = parseUserFileId(getChatAttachmentUrl(part));
      if (fileId) {
        referencedFileIds.add(fileId);
      }
    }
  }

  const detailsById = new Map<string, ServedFileDetails>();
  if (referencedFileIds.size === 0) {
    return detailsById;
  }

  const fileRows = await tx.query.userFiles.findMany({
    where: {
      id: { in: [...referencedFileIds] },
    },
    columns: { id: true, placeholder: true, scanWarnings: true },
    limit: referencedFileIds.size,
  });
  for (const fileRow of fileRows) {
    detailsById.set(fileRow.id, {
      placeholder: fileRow.placeholder,
      unscannedContent: unscannedContentReasons(fileRow.scanWarnings),
    });
  }

  return detailsById;
};
