import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_PARTICIPANT_ROLES,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
  type ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";

import { lifecycleIn } from "@/api/db/literal-comparison";
import { abortTransaction } from "@/api/db/safe-db";
import {
  chatQueuedMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { stopChatTurnOnTx } from "@/api/handlers/chat/chat-turn-persistence";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import type { ChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  chatThreadAccessColumns,
  chatThreadNotFoundError,
  ownerOnlyChatThreadError,
  readableChatThreadPredicate,
} from "@/api/lib/chat/thread-access";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import {
  authProviderIdSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { releaseRefusalOfPassedMessageOnTx } from "@/api/lib/db/chat-queue-gate";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

export const threadParams = v.object({
  threadId: resourceIdSchema("chatThread"),
});

// User ids are auth-provider ids, not UUIDs.
export const participantParams = v.object({
  threadId: resourceIdSchema("chatThread"),
  userId: authProviderIdSchema,
});

export const participantRoleSchema = v.picklist(CHAT_THREAD_PARTICIPANT_ROLES);

/** What happened to a share, as its audit entry records it. */
export const CHAT_THREAD_SHARE_EVENT = {
  shared: "shared",
  roleChanged: "role_changed",
  removed: "removed",
  left: "left",
} as const;

type ChatThreadShareEvent =
  (typeof CHAT_THREAD_SHARE_EVENT)[keyof typeof CHAT_THREAD_SHARE_EVENT];

export type OwnedThread = {
  workspaceId: SafeId<"workspace"> | null;
  dataWorkspaceIds: SafeId<"workspace">[];
  /** Matters the owner pinned; a reader through a share must reach them. */
  contextMatterIds: SafeId<"workspace">[];
  /** Where its turns run: a member's computer allows `view` shares only. */
  runsOn: "cloud" | "computer";
};

/** A reader needs the primary matter, every source of data still in the
 * conversation (including past sources) and every current pin. */
export const requiredShareMatterIds = (owned: OwnedThread) => [
  ...new Set(
    [
      owned.workspaceId,
      ...owned.dataWorkspaceIds,
      ...owned.contextMatterIds,
    ].filter((id) => id !== null),
  ),
];

type ThreadOwnerScope = {
  tx: Transaction;
  threadId: SafeId<"chatThread">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * The caller's own thread. A thread the caller only reads through a share
 * aborts as owner-only, so the refusal says the operation is the owner's; one
 * they cannot read at all aborts as not found. Throws, so the transaction
 * that asked commits nothing (run it through `abortableTx`).
 */
export const readOwnedThreadOnTx = async ({
  tx,
  threadId,
  organizationId,
  userId,
}: ThreadOwnerScope): Promise<OwnedThread> => {
  const reader = { organizationId, userId };
  const thread = (
    await tx
      .select({
        workspaceId: chatThreads.workspaceId,
        dataWorkspaceIds: chatThreads.dataWorkspaceIds,
        contextMatterIds: chatThreads.contextMatterIds,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
        ...chatThreadAccessColumns(reader),
      })
      .from(chatThreads)
      .where(
        and(eq(chatThreads.id, threadId), readableChatThreadPredicate(reader)),
      )
      .limit(1)
  ).at(0);
  if (thread === undefined) {
    abortTransaction(chatThreadNotFoundError());
  }
  if (thread.ownerUserId !== userId) {
    abortTransaction(ownerOnlyChatThreadError());
  }
  return {
    workspaceId: thread.workspaceId,
    dataWorkspaceIds: thread.dataWorkspaceIds,
    contextMatterIds: thread.contextMatterIds,
    runsOn: thread.chatLocalRunTarget === null ? "cloud" : "computer",
  };
};

/**
 * Aborts a share or role change that would let someone co-work in a thread
 * running on its owner's computer: such a thread is shared to `view` only.
 */
export const refuseCoworkOnComputerOnTx = (
  owned: OwnedThread,
  role: ChatThreadParticipantRole,
): void => {
  if (
    role === CHAT_THREAD_PARTICIPANT_ROLE.cowork &&
    owned.runsOn === "computer"
  ) {
    abortTransaction(
      new HandlerError({
        status: 409,
        code: CHAT_THREAD_SHARE_REFUSAL_CODE.coworkUnavailableForLocalRun,
        message:
          "This chat runs on a computer, so it can be shared to view only. Run it in the cloud to work in it together.",
      }),
    );
  }
};

/** {@link readOwnedThreadOnTx}, fenced for a change to the thread's shares. */
export const lockOwnedThreadOnTx = async (
  scope: ThreadOwnerScope,
): Promise<OwnedThread> => {
  await withAggregateLock({
    tx: scope.tx,
    aggregate: "chatThread",
    id: {
      id: scope.threadId,
      organizationId: scope.organizationId,
      userId: scope.userId,
    },
    mode: "update",
  });
  return await readOwnedThreadOnTx(scope);
};

export const notParticipantError = () =>
  new HandlerError({
    status: 404,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.notParticipant,
    message: "This chat is not shared with this person.",
  });

/** A member share of the thread naming `userId`, in the enclosing statement. */
export const memberShareOf = ({
  threadId,
  organizationId,
  userId,
}: {
  threadId: SafeId<"chatThread">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) =>
  and(
    eq(chatThreadShares.threadId, threadId),
    eq(chatThreadShares.organizationId, organizationId),
    eq(chatThreadShares.targetKind, CHAT_THREAD_SHARE_TARGET.member),
    eq(chatThreadShares.userId, userId),
  );

/** The matter share of the thread, in the enclosing statement. */
export const matterShareOf = ({
  threadId,
  organizationId,
}: {
  threadId: SafeId<"chatThread">;
  organizationId: SafeId<"organization">;
}) =>
  and(
    eq(chatThreadShares.threadId, threadId),
    eq(chatThreadShares.organizationId, organizationId),
    eq(chatThreadShares.targetKind, CHAT_THREAD_SHARE_TARGET.matter),
  );

/**
 * Whose in-flight work in a thread ends: `lost-cowork`, everyone who can no
 * longer send into it after a share changed (all but its owner, a `cowork`
 * share naming them, or its `cowork` matter share while they reach the
 * matter); `member`, one person leaving it, while they still may.
 */
type InFlightOf =
  { type: "lost-cowork" } | { type: "member"; userId: SafeId<"user"> };

/** In-flight work a share change ended, as its audit entry records it. */
export type EndedInFlight = {
  queuedMessageIds: SafeId<"chatMessage">[];
  /** The unsettled turn it ended: `stopped` now, or `stop-requested` of a running one its run settles. */
  turn:
    | { type: "none" }
    | { type: "stopped" | "stop-requested"; turnId: SafeId<"chatTurn"> };
};

const endsFor =
  (threadId: SafeId<"chatThread">, of: InFlightOf) =>
  (userIdColumn: SQLWrapper): SQL => {
    switch (of.type) {
      case "member":
        return sql`${userIdColumn} = ${of.userId}`;
      case "lost-cowork":
        // sql-perf-allow: bounded by one thread's queue (CHAT_QUEUE_LIMIT) or its one unsettled turn; each probe seeks the thread row by chat_threads_pkey and its shares by chat_thread_shares_target_key
        return sql`NOT (
          ${userIdColumn} = (SELECT ct.user_id FROM ${chatThreads} ct WHERE ct.id = ${threadId})
          OR EXISTS (
            SELECT 1 FROM ${chatThreadShares} s
            WHERE s.thread_id = ${threadId}
              AND s.role = ${CHAT_THREAD_PARTICIPANT_ROLE.cowork}
              AND (
                (s.target_kind = ${CHAT_THREAD_SHARE_TARGET.member} AND s.user_id = ${userIdColumn})
                OR (
                  s.target_kind = ${CHAT_THREAD_SHARE_TARGET.matter}
                  AND ${memberReachesMatterSql({ organizationId: sql`s.organization_id`, userId: userIdColumn }, sql`s.workspace_id`)}
                )
              )
          )
        )`;
      default:
        of satisfies never;
        return panic("Unhandled in-flight owner");
    }
  };

/**
 * End what people who can no longer send into a thread left in flight: their
 * queued messages are removed, and the running or waiting turn their message
 * started is stopped (a turn runs as its sender, who is no longer here to
 * answer it). Runs as the owner after a share changed, or as a participant
 * just before they leave; the caller holds the thread lock. A thread holds at
 * most one unsettled turn. The removed messages' chat files stay their
 * sender's.
 */
export const endInFlightCoworkOnTx = async ({
  of,
  pings,
  threadId,
  tx,
}: {
  of: InFlightOf;
  pings: ChatRunPings;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<EndedInFlight> => {
  const ends = endsFor(threadId, of);
  // audit: skip — the share change records what it ended in its own entry
  const removed = await tx
    .delete(chatQueuedMessages)
    .where(
      and(
        eq(chatQueuedMessages.threadId, threadId),
        ends(chatQueuedMessages.userId),
      ),
    )
    .returning({ id: chatQueuedMessages.id });
  const turn = (
    await tx
      .select({ id: chatTurns.id })
      .from(chatTurns)
      .where(
        and(
          eq(chatTurns.threadId, threadId),
          lifecycleIn(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
          ends(chatTurns.userId),
        ),
      )
      .limit(1)
  ).at(0);
  // The queue keeps positions 1..n, and no hold that names a removed message.
  if (removed.length > 0) {
    await tx.execute(sql`
      UPDATE ${chatQueuedMessages} q
      SET position = ordered.position
      FROM (
        SELECT id, row_number() OVER (ORDER BY position, created_at, id)::integer AS position
        FROM ${chatQueuedMessages}
        WHERE thread_id = ${threadId}
      ) ordered
      WHERE q.id = ordered.id AND q.position <> ordered.position
    `);
    await releaseRefusalOfPassedMessageOnTx({ threadId, tx });
  }
  const queuedMessageIds = removed.map(({ id }) => id);
  if (turn === undefined) {
    return { queuedMessageIds, turn: { type: "none" } };
  }
  const stop = await stopChatTurnOnTx({ pings, threadId, tx, turnId: turn.id });
  return {
    queuedMessageIds,
    turn: {
      type: stop.type === "requested" ? "stop-requested" : "stopped",
      turnId: turn.id,
    },
  };
};

/**
 * Tell everyone who still reads the thread's queue that a share change took
 * messages out of it, after the commit that took them. A stopped turn
 * announces itself (`withChatRunPings`).
 */
export const announceEndedInFlight = async ({
  ended,
  organizationId,
  threadId,
  userId,
}: {
  ended: EndedInFlight | undefined;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
}): Promise<void> => {
  if (ended === undefined || ended.queuedMessageIds.length === 0) {
    return;
  }
  await announceChatQueueChange({
    organizationId,
    roles: QUEUE_READING_ROLES,
    threadIds: [threadId],
    userId,
  });
};

/**
 * The audit entry for ending a person's in-flight work in a thread apart
 * from the share change that caused it (on the system connection, when they
 * can no longer read the thread).
 */
export const coworkEndedAuditEvent = ({
  ended,
  threadId,
  userId,
}: {
  ended: EndedInFlight;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
}) =>
  ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: threadId,
    workspaceId: null,
    metadata: {
      coworkEndedFor: userId,
      endedQueuedMessageIds: ended.queuedMessageIds,
      endedTurn: ended.turn,
    },
  }) satisfies AuditEvent;

/**
 * Aborts the first share of a thread while one of its turns is unsettled:
 * that turn was given the owner's personal context (memory, past chats,
 * connectors) for a private thread, and its answer would land in a shared
 * one. A thread already shared runs every turn without it. The caller holds
 * the thread lock, under which turns are accepted.
 */
export const refuseFirstShareWhileTurnRunsOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const [busy] = await tx
    .select({
      running: sql<boolean>`EXISTS (
        SELECT 1 FROM ${chatTurns}
        WHERE ${chatTurns.threadId} = ${threadId}
          AND ${lifecycleIn(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES)}
      ) AND NOT EXISTS (
        SELECT 1 FROM ${chatThreadShares}
        WHERE ${chatThreadShares.threadId} = ${threadId}
      )`,
    })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId));
  if (busy?.running === true) {
    abortTransaction(
      new HandlerError({
        status: 409,
        code: CHAT_THREAD_SHARE_REFUSAL_CODE.turnRunning,
        message:
          "An answer is still running in this chat. Share it once the answer ends.",
      }),
    );
  }
};

/**
 * The audit entry for stopping a turn someone else's message started (a
 * co-worker's, or the owner's), naming the turn and its sender; the entry's
 * actor is whoever stopped it. Stopping one's own turn records nothing here.
 */
export const othersTurnStopAuditEvent = ({
  senderUserId,
  stoppedBy,
  threadId,
  turnId,
  workspaceId,
}: {
  senderUserId: SafeId<"user">;
  stoppedBy: SafeId<"user">;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  workspaceId: SafeId<"workspace"> | null;
}): AuditEvent | null =>
  senderUserId === stoppedBy
    ? null
    : {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
        resourceId: threadId,
        workspaceId,
        metadata: { turnStop: { turnId, senderUserId } },
      };

/** Whom a share covers, as its audit entry names it. */
type ShareAuditTarget =
  | { type: typeof CHAT_THREAD_SHARE_TARGET.member; userId: SafeId<"user"> }
  | { type: typeof CHAT_THREAD_SHARE_TARGET.matter };

type ShareAuditEventOptions = {
  threadId: SafeId<"chatThread">;
  workspaceId: SafeId<"workspace"> | null;
  target: ShareAuditTarget;
  event: ChatThreadShareEvent;
  role: {
    old: ChatThreadParticipantRole | null;
    new: ChatThreadParticipantRole | null;
  };
  /** What the change ended of the people it took co-working from. */
  ended?: EndedInFlight | undefined;
};

/** The audit entry for one change to a thread's shares, on the thread. */
export const shareAuditEvent = ({
  threadId,
  workspaceId,
  target,
  event,
  role,
  ended,
}: ShareAuditEventOptions) =>
  ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: threadId,
    workspaceId,
    changes: { participantRole: role },
    metadata: {
      shareEvent: event,
      shareTarget: target.type,
      ...(target.type === CHAT_THREAD_SHARE_TARGET.member
        ? { participantUserId: target.userId }
        : {}),
      ...(ended === undefined ||
      (ended.queuedMessageIds.length === 0 && ended.turn.type === "none")
        ? {}
        : {
            endedQueuedMessageIds: ended.queuedMessageIds,
            endedTurn: ended.turn,
          }),
    },
  }) satisfies AuditEvent;
