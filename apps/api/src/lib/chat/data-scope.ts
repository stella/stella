import { panic } from "better-result";
import type { Result } from "better-result";
import { eq } from "drizzle-orm";

import { abortableTx } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { chatThreadNotFoundError } from "@/api/lib/chat/thread-access";
import { assertChatRowBeforeMatterRows } from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";

type ExpandThreadDataScopeInput = {
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  newWorkspaceIds: readonly SafeId<"workspace">[];
  recordAuditEvent: AuditRecorder;
  threadWorkspaceId: SafeId<"workspace"> | null;
};

type ExpandThreadDataScopeResult = Result<
  SafeId<"workspace">[],
  HandlerError | SafeDbError
>;

type ExpandThreadDataScopeOnTxInput = Omit<
  ExpandThreadDataScopeInput,
  "safeDb"
> & { tx: Transaction };

/** What a rewrite of a thread's history changes in its list of matters. */
export type ThreadDataScopeRevision = {
  added: readonly SafeId<"workspace">[];
  /** Matters only the messages it removes named. */
  leaving: readonly SafeId<"workspace">[];
};

type ReviseThreadDataScopeOnTxInput = {
  recordAuditEvent: AuditRecorder;
  revision: ThreadDataScopeRevision;
  threadId: SafeId<"chatThread">;
  threadWorkspaceId: SafeId<"workspace"> | null;
  tx: Transaction;
};

/**
 * The thread's matters, from the row this transaction holds. A thread that is
 * gone, or no longer the caller's to write, aborts as not found.
 */
const lockThreadDataScopeOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<SafeId<"workspace">[]> => {
  assertChatRowBeforeMatterRows(tx, threadId);
  const lockedThread = (
    await tx
      .select({ dataWorkspaceIds: chatThreads.dataWorkspaceIds })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
      .limit(1)
      .for("update")
  ).at(0);
  if (lockedThread === undefined) {
    abortTransaction(chatThreadNotFoundError());
  }
  return lockedThread.dataWorkspaceIds;
};

/** `base` followed by every id of `additions` it lacks, in order. */
export const appendMissingWorkspaceIds = ({
  additions,
  base,
}: {
  additions: readonly SafeId<"workspace">[];
  base: readonly SafeId<"workspace">[];
}): SafeId<"workspace">[] => {
  const result = [...base];
  const ids = new Set<SafeId<"workspace">>(result);
  for (const workspaceId of additions) {
    if (ids.has(workspaceId)) {
      continue;
    }
    ids.add(workspaceId);
    result.push(workspaceId);
  }
  return result;
};

/**
 * The list of matters `held` becomes. Only a matter the revision names leaves
 * it, so one nothing accounts for stays.
 */
export const reviseThreadDataScope = (
  held: readonly SafeId<"workspace">[],
  { added, leaving }: ThreadDataScopeRevision,
): SafeId<"workspace">[] => {
  const left = new Set(leaving);
  return appendMissingWorkspaceIds({
    additions: added,
    base: held.filter((id) => !left.has(id)),
  });
};

const workspaceIdsEqual = (
  left: readonly SafeId<"workspace">[],
  right: readonly SafeId<"workspace">[],
): boolean => {
  if (left.length !== right.length) {
    return false;
  }
  const leftIds = new Set(left);
  return right.every((candidateId) => leftIds.has(candidateId));
};

const updateThreadDataScopeOnTx = async ({
  lockedDataWorkspaceIds,
  newDataWorkspaceIds,
  recordAuditEvent,
  threadId,
  threadWorkspaceId,
  tx,
}: {
  lockedDataWorkspaceIds: readonly SafeId<"workspace">[];
  newDataWorkspaceIds: readonly SafeId<"workspace">[];
  recordAuditEvent: AuditRecorder;
  threadId: SafeId<"chatThread">;
  threadWorkspaceId: SafeId<"workspace"> | null;
  tx: Transaction;
}): Promise<SafeId<"workspace">[]> => {
  if (workspaceIdsEqual(lockedDataWorkspaceIds, newDataWorkspaceIds)) {
    return [...lockedDataWorkspaceIds];
  }

  const updatedThread = (
    await tx
      .update(chatThreads)
      .set({ dataWorkspaceIds: [...newDataWorkspaceIds] })
      .where(eq(chatThreads.id, threadId))
      .returning({ dataWorkspaceIds: chatThreads.dataWorkspaceIds })
  ).at(0);
  if (updatedThread === undefined) {
    return panic("Locked chat thread disappeared while updating data scope");
  }

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: threadId,
    workspaceId: threadWorkspaceId,
    changes: {
      dataWorkspaceIds: {
        old: [...lockedDataWorkspaceIds],
        new: [...updatedThread.dataWorkspaceIds],
      },
    },
  });

  return [...updatedThread.dataWorkspaceIds];
};

// Atomically widens a chat thread's `data_workspace_ids`. The row lock makes
// concurrent writers observe and extend the same authoritative scope.
export const expandThreadDataScopeOnTx = async ({
  threadId,
  newWorkspaceIds,
  recordAuditEvent,
  threadWorkspaceId,
  tx,
}: ExpandThreadDataScopeOnTxInput): Promise<SafeId<"workspace">[]> => {
  // The caller may have loaded the thread before another transaction widened
  // it. Locking first gives the audit transition and return value one source
  // of truth: the row this transaction will actually update.
  const lockedDataWorkspaceIds = await lockThreadDataScopeOnTx({
    threadId,
    tx,
  });
  return await updateThreadDataScopeOnTx({
    lockedDataWorkspaceIds,
    newDataWorkspaceIds: appendMissingWorkspaceIds({
      additions: newWorkspaceIds,
      base: lockedDataWorkspaceIds,
    }),
    recordAuditEvent,
    threadId,
    threadWorkspaceId,
    tx,
  });
};

/**
 * Applies a rewrite's revision to the locked row, so a matter a concurrent
 * writer added stays, and the audit transition is the row's own.
 */
export const reviseThreadDataScopeOnTx = async ({
  recordAuditEvent,
  revision,
  threadId,
  threadWorkspaceId,
  tx,
}: ReviseThreadDataScopeOnTxInput): Promise<SafeId<"workspace">[]> => {
  const lockedDataWorkspaceIds = await lockThreadDataScopeOnTx({
    threadId,
    tx,
  });

  return await updateThreadDataScopeOnTx({
    lockedDataWorkspaceIds,
    newDataWorkspaceIds: reviseThreadDataScope(
      lockedDataWorkspaceIds,
      revision,
    ),
    recordAuditEvent,
    threadId,
    threadWorkspaceId,
    tx,
  });
};

export const expandThreadDataScope = async ({
  safeDb,
  threadId,
  newWorkspaceIds,
  recordAuditEvent,
  threadWorkspaceId,
}: ExpandThreadDataScopeInput): Promise<ExpandThreadDataScopeResult> =>
  await abortableTx(
    safeDb,
    async (tx) =>
      await expandThreadDataScopeOnTx({
        newWorkspaceIds,
        recordAuditEvent,
        threadId,
        threadWorkspaceId,
        tx,
      }),
  );
