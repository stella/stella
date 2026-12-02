import { panic } from "better-result";
import { and, eq, exists, ne, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
  CHAT_THREAD_SHARING,
  type ChatThreadAccess,
  type ChatThreadParticipantRole,
  type ChatThreadShareTarget,
} from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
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
 * The one place that decides which covering share applies to the reader: one
 * naming them before the matter share, so `via` names the share they can
 * leave. Every share carries the only role there is
 * (`CHAT_THREAD_PARTICIPANT_ROLES`); a second role decides here too.
 */
const effectiveShare = (reader: ChatThreadReader, column: SQLWrapper) =>
  new QueryBuilder()
    .select({ value: sql`${column}`.as("value") })
    .from(chatThreadShares)
    .where(coveringShares(reader))
    .orderBy(
      sql`${chatThreadShares.targetKind} = ${CHAT_THREAD_SHARE_TARGET.member} DESC`,
    )
    .limit(1);

/** One column of the thread owner's user row, while they are a member of its organization. */
const ownerMember = (column: SQLWrapper) =>
  new QueryBuilder()
    .select({ value: sql`${column}`.as("value") })
    .from(authUser)
    .innerJoin(
      member,
      and(
        eq(member.userId, authUser.id),
        eq(member.organizationId, chatThreads.organizationId),
      ),
    )
    .where(eq(authUser.id, chatThreads.userId))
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
 * a thread; select them beside the thread's own columns. Each is a probe of
 * one thread's shares or its owner's membership row inside the statement
 * that reads the thread, and the owner's identity is read only for a thread
 * the reader does not own.
 */
export const chatThreadAccessColumns = (reader: ChatThreadReader) => ({
  ownerUserId: chatThreads.userId,
  sharedRole: sql<ChatThreadParticipantRole | null>`(${effectiveShare(reader, chatThreadShares.role)})`,
  sharedVia: sql<ChatThreadShareTarget | null>`(${effectiveShare(reader, chatThreadShares.targetKind)})`,
  shared: chatThreadSharedColumn(),
  ownerName: sql<
    string | null
  >`CASE WHEN ${chatThreads.userId} <> ${reader.userId} THEN (${ownerMember(authUser.name)}) END`,
  ownerImage: sql<
    string | null
  >`CASE WHEN ${chatThreads.userId} <> ${reader.userId} THEN (${ownerMember(authUser.image)}) END`,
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
  sharedVia: ChatThreadShareTarget | null;
  shared: boolean;
  ownerName: string | null;
  ownerImage: string | null;
};

/** How the reader reaches a thread a readable-thread query returned. */
export const chatThreadAccessOf = (
  row: AccessRow,
  userId: SafeId<"user">,
): ChatThreadAccess => {
  if (row.ownerUserId === userId) {
    return {
      type: CHAT_THREAD_ACCESS_TYPE.owner,
      sharing: row.shared
        ? CHAT_THREAD_SHARING.shared
        : CHAT_THREAD_SHARING.private,
    };
  }
  if (row.sharedRole === null || row.sharedVia === null) {
    return panic("A readable chat thread is neither owned nor shared");
  }
  return {
    type: CHAT_THREAD_ACCESS_TYPE.participant,
    role: row.sharedRole,
    // A user's name is required, so no name is an owner who left.
    owner:
      row.ownerName === null
        ? { type: "former_member", id: row.ownerUserId }
        : {
            type: "member",
            id: row.ownerUserId,
            name: row.ownerName,
            image: row.ownerImage,
          },
    via: row.sharedVia,
  };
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
