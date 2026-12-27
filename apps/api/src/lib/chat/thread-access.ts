import { panic, Result } from "better-result";
import { and, eq, exists, inArray, ne, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import {
  CHAT_RUN_TARGET_KIND,
  type ChatLocalRunApprovalCeiling,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_CONTEXT_MODE,
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
  CHAT_THREAD_SHARING,
  type ChatThreadAccess,
  type ChatThreadContextMode,
  type ChatThreadParticipantRole,
  type ChatThreadShareTarget,
} from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  chatThreads,
  chatThreadShares,
  organizationSettings,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { localRunApprovalCeilingOf } from "@/api/lib/chat/local-run-approval-ceiling";
import { chatRunTargetOf } from "@/api/lib/chat/run-target";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";
import { authorizedWorkspaceIdSubquery } from "@/api/lib/workspaces/authorized-workspace-ids";

// The one owner of "may this caller read this chat thread": its owner, a
// member a share names, or anyone who can open the thread's matter when the
// thread is shared with that matter. Row security enforces the same rule
// (`chat_thread_select`); read handlers repeat it in their query so the
// tenant boundary holds in both layers. Managing, renaming and deleting stay
// owner-only and keep filtering on `chat_threads.user_id`; sending is the
// owner's or a co-worker's (`chatThreadWriterOf`).

export type ChatThreadReader = {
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
 * The one place that decides what the reader's covering shares give them:
 * their role is the strongest any covering share holds (`cowork` over
 * `view`), and `via` is a share naming them before the matter share, so it
 * names the share they can leave. Row security asks the same of a writer
 * (`chatThreadCoworkShareCheck` in `rls.ts`: any covering `cowork` share).
 */
const EFFECTIVE_SHARE_ORDER = {
  role: sql`${chatThreadShares.role} = ${CHAT_THREAD_PARTICIPANT_ROLE.cowork} DESC`,
  via: sql`${chatThreadShares.targetKind} = ${CHAT_THREAD_SHARE_TARGET.member} DESC`,
} as const;

const effectiveShare = (
  reader: ChatThreadReader,
  column: SQLWrapper,
  order: keyof typeof EFFECTIVE_SHARE_ORDER,
) =>
  new QueryBuilder()
    .select({ value: sql`${column}`.as("value") })
    .from(chatThreadShares)
    .where(coveringShares(reader))
    .orderBy(EFFECTIVE_SHARE_ORDER[order])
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
  sharedRole: sql<ChatThreadParticipantRole | null>`(${effectiveShare(reader, chatThreadShares.role, "role")})`,
  sharedVia: sql<ChatThreadShareTarget | null>`(${effectiveShare(reader, chatThreadShares.targetKind, "via")})`,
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
const chatThreadSharedColumn = () =>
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
 * Columns from which {@link chatThreadWriterOf} derives whether the reader
 * may send into a thread they can read, and its context mode; select them
 * beside the thread's own columns in the statement that reads it.
 */
export const chatThreadWriterColumns = (reader: ChatThreadReader) => ({
  ownerUserId: chatThreads.userId,
  sharedRole: sql<ChatThreadParticipantRole | null>`(${effectiveShare(reader, chatThreadShares.role, "role")})`,
  shared: chatThreadSharedColumn(),
  coworkShared: chatThreadCoworkSharedColumn(),
});

/**
 * {@link chatThreadWriterColumns} and {@link readableChatThreadPredicate} for
 * a relational query, which names its `chat_threads` row by an alias: each
 * reads the row again by its key in a subquery of its own, where the shared
 * predicates find the table under its name.
 */
export const relationalChatThreadWriter = (reader: ChatThreadReader) => {
  const columns = chatThreadWriterColumns(reader);
  type Row = { id: SQLWrapper };
  const ofRow = <T>(row: Row, column: SQLWrapper) =>
    sql<T>`(SELECT ${column} FROM ${chatThreads} WHERE ${chatThreads.id} = ${row.id})`;
  return {
    readable: (row: Row) =>
      sql`EXISTS (SELECT 1 FROM ${chatThreads} WHERE ${chatThreads.id} = ${row.id} AND ${readableChatThreadPredicate(reader)})`,
    extras: {
      sharedRole: (row: Row) =>
        ofRow<ChatThreadParticipantRole | null>(row, columns.sharedRole),
      shared: (row: Row) => ofRow<boolean>(row, columns.shared),
      coworkShared: (row: Row) => ofRow<boolean>(row, columns.coworkShared),
    },
  };
};

/**
 * Whether any share of the `chat_threads` row in the enclosing statement is
 * `cowork`, whoever it covers; a probe of the thread's shares by
 * `chat_thread_shares_target_key`. A co-worker sees only the share naming
 * them, which is `cowork` whenever they write, so the answer is theirs too.
 */
export const chatThreadCoworkSharedColumn = () =>
  sql<boolean>`${exists(
    new QueryBuilder()
      .select({ one: sql`1` })
      .from(chatThreadShares)
      .where(
        and(
          eq(chatThreadShares.threadId, chatThreads.id),
          eq(chatThreadShares.role, CHAT_THREAD_PARTICIPANT_ROLE.cowork),
        ),
      ),
  )}`;

/**
 * Who sends into a thread: its owner, or a co-worker (a covering share's
 * strongest role is `cowork`). Either way the turn runs as the sender.
 */
type ChatThreadWriter =
  { type: "owner" } | { type: "coworker"; ownerUserId: SafeId<"user"> };

/**
 * Where a thread's turns may run: `any` target, or `cloud_only` while a
 * share lets someone co-work in it (a computer is one member's own).
 */
export const CHAT_THREAD_RUN_TARGETS = {
  any: "any",
  cloudOnly: "cloud_only",
} as const;

export type ChatThreadWriteAccess = {
  writer: ChatThreadWriter;
  contextMode: ChatThreadContextMode;
  runTargets: (typeof CHAT_THREAD_RUN_TARGETS)[keyof typeof CHAT_THREAD_RUN_TARGETS];
};

/** The refusal for running a turn of a co-worked thread on a computer. */
export const localRunUnavailableWhileCoworkingError = () =>
  new HandlerError({
    status: 409,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.localRunUnavailableWhileCoworking,
    message:
      "This chat is shared to work in together, so it runs in the cloud. Change those shares to view, or continue in your own copy, to run it on a computer.",
  });

/** The refusal a `view` reader gets for sending into a thread. */
const viewOnlyChatThreadError = () =>
  new HandlerError({
    status: 403,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly,
    message:
      "This chat is shared with you to view. Continue in your own copy, or ask its owner to let you work in it.",
  });

/**
 * Refuses a turn on a member's computer in a thread someone co-works in: a
 * computer is one member's own, with their files and sign-ins.
 */
export const refuseComputerWhileCoworking = (
  runTarget: ChatRunTarget,
  { runTargets }: ChatThreadWriteAccess,
): Result<void, HandlerError<409>> =>
  runTarget.kind !== CHAT_RUN_TARGET_KIND.cloud &&
  runTargets === CHAT_THREAD_RUN_TARGETS.cloudOnly
    ? Result.err(localRunUnavailableWhileCoworkingError())
    : Result.ok(undefined);

export type LockedChatThread = {
  /** The most the thread's organization lets a turn do. */
  approvalCeiling: ChatLocalRunApprovalCeiling;
  contextMode: ChatThreadContextMode;
  /** Where the thread runs its turns now. */
  runTarget: ChatRunTarget;
};

/**
 * What a send was planned on as it stands, for a writer who holds the thread
 * lock; `null` for a thread that is gone. A send planned in one context mode is
 * accepted only while the thread is still in it, so a first share that commits
 * between the send's read and its acceptance does not let a turn planned with
 * personal context run in a shared thread. The owner sees every share and a
 * co-worker their own, so either reads the same answer.
 */
export const lockedChatThreadOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Pick<Transaction, "select">;
}): Promise<LockedChatThread | null> => {
  const thread = (
    await tx
      .select({
        chatCloudApprovals: chatThreads.chatCloudApprovals,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
        localRunMaxApprovalMode: organizationSettings.localRunMaxApprovalMode,
        shared: chatThreadSharedColumn(),
      })
      .from(chatThreads)
      .leftJoin(
        organizationSettings,
        eq(organizationSettings.organizationId, chatThreads.organizationId),
      )
      .where(eq(chatThreads.id, threadId))
      .limit(1)
  ).at(0);
  if (thread === undefined) {
    return null;
  }
  const { localRunMaxApprovalMode } = thread;
  return {
    approvalCeiling: localRunApprovalCeilingOf(
      localRunMaxApprovalMode === null ? null : { localRunMaxApprovalMode },
    ),
    contextMode: thread.shared
      ? CHAT_THREAD_CONTEXT_MODE.shared
      : CHAT_THREAD_CONTEXT_MODE.private,
    runTarget: chatRunTargetOf(thread),
  };
};

type ReadChatThreadScopeOptions = {
  reader: ChatThreadReader;
  threadId: SafeId<"chatThread">;
  tx: Pick<Transaction, "select">;
};

/**
 * The matters a thread is about, those it has read and its context mode as
 * they stand; `null` for a thread the reader cannot read.
 */
export const readChatThreadScopeOnTx = async ({
  reader,
  threadId,
  tx,
}: ReadChatThreadScopeOptions) => {
  const row = (
    await tx
      .select({
        contextMatterIds: chatThreads.contextMatterIds,
        dataWorkspaceIds: chatThreads.dataWorkspaceIds,
        shared: chatThreadSharedColumn(),
        workspaceId: chatThreads.workspaceId,
      })
      .from(chatThreads)
      .where(
        and(eq(chatThreads.id, threadId), readableChatThreadPredicate(reader)),
      )
      .limit(1)
  ).at(0);
  if (row === undefined) {
    return null;
  }
  const { shared, ...matters } = row;
  return {
    ...matters,
    contextMode: shared
      ? CHAT_THREAD_CONTEXT_MODE.shared
      : CHAT_THREAD_CONTEXT_MODE.private,
  };
};

/**
 * Whether the reader may write a thread a readable-thread query returned, and
 * what its turns may draw on: `shared` from the moment any share exists, for
 * the owner too.
 */
export const chatThreadWriterOf = (
  row: {
    ownerUserId: string;
    sharedRole: ChatThreadParticipantRole | null;
    shared: boolean;
    coworkShared: boolean;
  },
  userId: SafeId<"user">,
): Result<ChatThreadWriteAccess, HandlerError<403>> => {
  const contextMode = row.shared
    ? CHAT_THREAD_CONTEXT_MODE.shared
    : CHAT_THREAD_CONTEXT_MODE.private;
  const runTargets = row.coworkShared
    ? CHAT_THREAD_RUN_TARGETS.cloudOnly
    : CHAT_THREAD_RUN_TARGETS.any;
  if (row.ownerUserId === userId) {
    return Result.ok({ writer: { type: "owner" }, contextMode, runTargets });
  }
  switch (row.sharedRole) {
    case CHAT_THREAD_PARTICIPANT_ROLE.cowork:
      return Result.ok({
        writer: {
          type: "coworker",
          ownerUserId: brandPersistedUserId(row.ownerUserId),
        },
        contextMode,
        runTargets,
      });
    case CHAT_THREAD_PARTICIPANT_ROLE.view:
      return Result.err(viewOnlyChatThreadError());
    case null:
      return panic("A readable chat thread is neither owned nor shared");
    default:
      row.sharedRole satisfies never;
      return panic("Unhandled chat thread participant role");
  }
};

/**
 * The database's refusal of a write that would bring a matter into a shared
 * thread someone it is shared with cannot open (`chat_threads_shared_scope_lock`,
 * the one place every widening of a thread's data scope or pins passes).
 */
const SHARED_SCOPE_LOCK_CONSTRAINT = "chat_threads_shared_scope_lock";

/**
 * The matters the scope lock named in its refusal (`DETAIL`, comma
 * separated), read from the driver error the failure wraps; empty when the
 * failure carries none.
 */
const blockedMatterIdsOf = (error: unknown): ReadonlySet<string> => {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && isRecord(current); depth += 1) {
    const detail = current["detail"];
    if (
      current["constraint"] === SHARED_SCOPE_LOCK_CONSTRAINT &&
      typeof detail === "string"
    ) {
      return new Set(detail.split(","));
    }
    current = current["cause"];
  }
  return new Set();
};

type SharedScopeRefusalOptions = {
  /** The matters the refused write would have added; the writer can open each. */
  addedMatterIds: readonly SafeId<"workspace">[];
  safeDb: SafeDb;
};

/**
 * A write's failure as the sender is told it: the shared scope lock becomes
 * the typed `scopeLocked` refusal, naming the matters the turn would have
 * brought in (the sender may open each, so their names are theirs to read);
 * any other failure passes as it came. The refusal does not name the people
 * who cannot open them: a co-worker does not see the thread's other shares.
 */
export const sharedScopeRefusalOf = async <E>(
  error: E,
  { addedMatterIds, safeDb }: SharedScopeRefusalOptions,
): Promise<E | HandlerError<409>> => {
  if (
    !isPgConstraintError(
      error,
      PG_ERROR.CHECK_VIOLATION,
      SHARED_SCOPE_LOCK_CONSTRAINT,
    )
  ) {
    return error;
  }
  // Only the matters the database named as blocking, and only those the
  // sender can still open; without the database's list, none are named.
  const blocked = blockedMatterIdsOf(error);
  const ids = [...new Set(addedMatterIds)].filter((id) => blocked.has(id));
  const matters =
    ids.length === 0
      ? Result.ok([])
      : await safeDb(
          async (tx) =>
            await tx
              .select({ id: workspaces.id, name: workspaces.name })
              .from(workspaces)
              .where(
                and(
                  inArray(workspaces.id, ids),
                  sql`${workspaces.id} IN (${authorizedWorkspaceIdSubquery()})`,
                ),
              )
              .orderBy(workspaces.name)
              .limit(ids.length),
        );
  // The refusal stands whether or not the names could be read: without
  // them it names no matter.
  const named = matters.unwrapOr([]);
  const names = named.map(({ name }) => name).join(", ");
  return new HandlerError({
    status: 409,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked,
    message: `Someone this chat is shared with cannot open ${names === "" ? "a matter this message brings in" : names}. Remove them from the chat, or continue in your own copy.`,
    matters: named,
  });
};

/** The refusal for a thread that is gone, or that the caller cannot read. */
export const chatThreadNotFoundError = () =>
  new HandlerError({
    status: 404,
    code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
    message: "Chat thread not found",
  });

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
