import { panic } from "better-result";
import { and, eq, exists, ne, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
  type ChatThreadAccess,
  type ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";

import { chatThreads, chatThreadShares } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizedWorkspaceIdSubquery } from "@/api/lib/workspaces/authorized-workspace-ids";

// The one owner of "may this caller read this chat thread": its owner, a
// member a share names, or anyone who can open the thread's matter when the
// thread is shared with that matter. Row security enforces the same rule
// (`chat_thread_select`); read handlers repeat it in their query so the
// tenant boundary holds in both layers. Writes stay owner-only and keep
// filtering on `chat_threads.user_id`.

type ChatThreadReader = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** The shares of the `chat_threads` row in the enclosing statement that cover the reader. */
const coveringShares = ({ organizationId, userId }: ChatThreadReader): SQL =>
  and(
    eq(chatThreadShares.threadId, chatThreads.id),
    eq(chatThreadShares.organizationId, organizationId),
    or(
      and(
        eq(chatThreadShares.targetKind, CHAT_THREAD_SHARE_TARGET.member),
        eq(chatThreadShares.userId, userId),
      ),
      and(
        eq(chatThreadShares.targetKind, CHAT_THREAD_SHARE_TARGET.matter),
        eq(chatThreadShares.workspaceId, chatThreads.workspaceId),
        sql`${chatThreadShares.workspaceId} IN (${authorizedWorkspaceIdSubquery()})`,
      ),
    ),
  ) ?? sql`false`;

/**
 * The one place that decides the reader's role when shares cover them. Every
 * share carries the only role there is (`CHAT_THREAD_PARTICIPANT_ROLES`), so
 * any covering share answers; a second role decides here which one applies.
 */
const effectiveShareRole = (reader: ChatThreadReader) =>
  new QueryBuilder()
    .select({ role: chatThreadShares.role })
    .from(chatThreadShares)
    .where(coveringShares(reader))
    .limit(1);

/**
 * A reader through a share reaches every matter the owner pinned, so the
 * thread's settings name no matter that reader cannot open.
 */
const readerReachesPinnedMatters = sql`NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(${chatThreads.contextMatterIds}) AS pinned(workspace_id)
  WHERE pinned.workspace_id NOT IN (${authorizedWorkspaceIdSubquery()})
)`;

const coveredByShare = (reader: ChatThreadReader) =>
  and(
    exists(
      new QueryBuilder()
        .select({ one: sql`1` })
        .from(chatThreadShares)
        .where(coveringShares(reader)),
    ),
    readerReachesPinnedMatters,
  ) ?? sql`false`;

/**
 * Threads of the organization the reader owns or a share covers them for.
 * Callers name one thread by id; the thread list reads owned and shared
 * threads as separate streams instead.
 */
// sql-perf-allow: bounded by one thread id per caller; the share probe seeks chat_thread_shares_target_key
export const readableChatThreadPredicate = (reader: ChatThreadReader): SQL =>
  and(
    eq(chatThreads.organizationId, reader.organizationId),
    or(eq(chatThreads.userId, reader.userId), coveredByShare(reader)),
  ) ?? sql`false`;

/** Threads shared with the reader, never their own. */
export const sharedWithReaderPredicate = (reader: ChatThreadReader): SQL =>
  and(
    eq(chatThreads.organizationId, reader.organizationId),
    ne(chatThreads.userId, reader.userId),
    coveredByShare(reader),
  ) ?? sql`false`;

/**
 * Columns from which {@link chatThreadAccessOf} derives how the reader reaches
 * a thread; select them beside the thread's own columns.
 */
export const chatThreadAccessColumns = (reader: ChatThreadReader) => ({
  ownerUserId: chatThreads.userId,
  sharedRole: sql<ChatThreadParticipantRole | null>`(${effectiveShareRole(reader)})`,
});

/**
 * Whether the `chat_threads` row in the enclosing statement is shared at
 * all. Its owner sees every share of it, and a reader reaches it only
 * through one, so the answer is the same for both. One probe of
 * `chat_thread_shares_target_key` per thread, never per message.
 */
export const chatThreadSharedColumn = () =>
  sql<boolean>`${exists(
    new QueryBuilder()
      .select({ one: sql`1` })
      .from(chatThreadShares)
      .where(eq(chatThreadShares.threadId, chatThreads.id)),
  )}`;

type AccessRow = {
  ownerUserId: string;
  sharedRole: ChatThreadParticipantRole | null;
};

/** How the reader reaches a thread a readable-thread query returned. */
export const chatThreadAccessOf = (
  { ownerUserId, sharedRole }: AccessRow,
  userId: SafeId<"user">,
): ChatThreadAccess => {
  if (ownerUserId === userId) {
    return { type: CHAT_THREAD_ACCESS_TYPE.owner };
  }
  if (sharedRole === null) {
    return panic("A readable chat thread is neither owned nor shared");
  }
  return { type: CHAT_THREAD_ACCESS_TYPE.participant, role: sharedRole };
};

/**
 * The refusal a participant gets for an operation only the thread's owner may
 * perform. A thread the caller cannot read at all stays a plain not-found.
 */
export const ownerOnlyChatThreadError = () =>
  new HandlerError({
    status: 403,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly,
    message: "Only the person who owns this chat can do this.",
  });
