import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { threadRunTargetToStore } from "@stll/api-contract/chat-run-target";

import { chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  chatRunTargetOf,
  storedChatRunTarget,
} from "@/api/lib/chat/run-target";
import { lockChatThreadSettings } from "@/api/lib/db/aggregate-lock";

/** The matters a send leaves its thread drawing from. */
export type SendMatters =
  /** The thread was created with the send's own. */
  | { type: "created" }
  /** The send names them, each once. */
  | { type: "named"; matterIds: readonly SafeId<"workspace">[] }
  /** The send names none: the thread keeps those its sender can still open. */
  | { type: "stored"; accessibleIds: readonly SafeId<"workspace">[] };

/** What a send says of where its thread runs (`threadRunTargetToStore`). */
type SendRunTarget = Omit<
  Parameters<typeof threadRunTargetToStore>[0],
  "thread"
>;

export type SendThreadSettings = {
  matters: SendMatters;
  runTarget: SendRunTarget;
};

type SendMattersOfOptions = {
  accessibleIds: readonly SafeId<"workspace">[];
  /** The matters the send names; undefined when it names none. */
  named: readonly SafeId<"workspace">[] | undefined;
  /** Whether the thread was stored before this send. */
  threadExists: boolean;
};

export const sendMattersOf = ({
  accessibleIds,
  named,
  threadExists,
}: SendMattersOfOptions): SendMatters => {
  if (!threadExists) {
    return { type: "created" };
  }
  return named === undefined
    ? { type: "stored", accessibleIds }
    : { type: "named", matterIds: [...new Set(named)] };
};

type LockedSettings = NonNullable<
  Awaited<ReturnType<typeof lockChatThreadSettings>>
>;

const matterChangeOf = (
  { contextMatterIds: stored }: LockedSettings,
  matters: SendMatters,
): SafeId<"workspace">[] | null => {
  switch (matters.type) {
    case "created":
      return null;
    case "named":
      return sameMatters(stored, matters.matterIds)
        ? null
        : [...matters.matterIds];
    case "stored": {
      const accessible = new Set(matters.accessibleIds);
      const kept = stored.filter((id) => accessible.has(id));
      return kept.length === stored.length ? null : kept;
    }
    default:
      matters satisfies never;
      return panic("Unhandled send matters");
  }
};

type ApplySendThreadSettingsOptions = {
  recordAuditEvent: AuditRecorder;
  settings: SendThreadSettings;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Stores what a send changes of its thread's settings, on the transaction that
 * accepts it: a refused send must leave them as they were. A co-worker's send
 * may change the matters; where the thread runs is its owner's. In a shared
 * thread the database refuses a matter that someone it is shared with cannot
 * open (`sharedScopeRefusalOf`).
 */
export const applySendThreadSettingsOnTx = async ({
  recordAuditEvent,
  settings,
  threadId,
  tx,
  userId,
  workspaceId,
}: ApplySendThreadSettingsOptions): Promise<void> => {
  const locked =
    (await lockChatThreadSettings(tx, eq(chatThreads.id, threadId))) ??
    panic("An accepted send's chat thread is gone");
  const matterIds = matterChangeOf(locked, settings.matters);
  const runTarget =
    locked.userId === userId
      ? threadRunTargetToStore({
          ...settings.runTarget,
          thread: chatRunTargetOf(locked),
        })
      : null;
  if (matterIds === null && runTarget === null) {
    return;
  }
  const runsOn = runTarget === null ? null : storedChatRunTarget(runTarget);
  const [saved] = await tx
    .update(chatThreads)
    .set({
      ...(matterIds === null ? {} : { contextMatterIds: matterIds }),
      ...runsOn,
    })
    .where(eq(chatThreads.id, threadId))
    .returning({ id: chatThreads.id });
  if (!saved) {
    return panic("Locked chat thread was not updated");
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: saved.id,
    workspaceId,
    changes: {
      ...(matterIds === null
        ? {}
        : {
            contextMatterIds: { old: locked.contextMatterIds, new: matterIds },
          }),
      ...(runsOn === null
        ? {}
        : {
            chatLocalRunTarget: {
              old: locked.chatLocalRunTarget,
              new: runsOn.chatLocalRunTarget,
            },
            chatCloudApprovals: {
              old: locked.chatCloudApprovals,
              new: runsOn.chatCloudApprovals,
            },
          }),
    },
  });
};

const sameMatters = (
  left: readonly SafeId<"workspace">[],
  right: readonly SafeId<"workspace">[],
): boolean => {
  const ids = new Set<string>(left);
  return left.length === right.length && right.every((id) => ids.has(id));
};
