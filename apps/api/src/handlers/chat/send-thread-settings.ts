import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { threadRunTargetToStore } from "@stll/api-contract/chat-run-target";

import { chatMessages, chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  resolveSendThreadFields,
  type SendThreadFields,
  sendThreadFieldsAuditChanges,
  sendThreadFieldsChanged,
  type SendThreadFieldsRequest,
} from "@/api/handlers/chat/send-thread-fields";
import { shouldRefreshEmptyThreadTitle } from "@/api/lib/ai-generation/thread-title";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  chatRunTargetOf,
  storedChatRunTarget,
} from "@/api/lib/chat/run-target";
import { lockChatThreadSettings } from "@/api/lib/db/aggregate-lock";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";

/** The matters a send leaves its thread drawing from. */
export type SendMatters =
  /** The thread was created with the send's own. */
  | { type: "created" }
  /** The send names them, each once: its schema drops a repeat. */
  | { type: "named"; matterIds: readonly SafeId<"workspace">[] }
  /** The send names none: the thread keeps those its sender can still open. */
  | { type: "stored"; accessibleIds: readonly SafeId<"workspace">[] };

/** What a send says of where its thread runs (`threadRunTargetToStore`). */
type SendRunTarget = Omit<
  Parameters<typeof threadRunTargetToStore>[0],
  "thread"
>;

/**
 * What a send decides of a thread stored before its first message: the fields
 * that message decides and, while the title is the placeholder, the title.
 */
export type EmptyThreadAdoption = {
  /** Without the matters: `SendMatters` says them for every send. */
  request: Omit<SendThreadFieldsRequest, "contextMatterIds">;
  title: string;
};

export type SendThreadSettings = {
  /** Null for a thread this send created or does not start. */
  adoption: EmptyThreadAdoption | null;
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
    : { type: "named", matterIds: named };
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

type OpenAdoptionOnTxOptions = {
  adoption: EmptyThreadAdoption | null;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
};

/** The adoption while the locked thread holds no message; once it holds one,
 *  the send that wrote it decided. */
const openAdoptionOnTx = async ({
  adoption,
  threadId,
  tx,
}: OpenAdoptionOnTxOptions): Promise<EmptyThreadAdoption | null> => {
  if (adoption === null) {
    return null;
  }
  const messages = await tx
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId))
    .limit(1);
  return messages.length === 0 ? adoption : null;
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
 * Stores what a send changes of its thread, on the transaction that accepts it:
 * a refused send must leave the thread as it was. Every value is decided on the
 * locked row, and a send that starts the thread calls this before its message
 * is stored. A co-worker's send may change the matters; where the thread runs
 * is its owner's. In a shared thread the database refuses a matter that someone
 * it is shared with cannot open (`sharedScopeRefusalOf`).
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
  const adoption = await openAdoptionOnTx({
    adoption: settings.adoption,
    threadId,
    tx,
  });
  const stored: SendThreadFields = {
    activeSkill: locked.activeSkill,
    contextMatterIds: locked.contextMatterIds,
    dataWorkspaceIds: locked.dataWorkspaceIds,
    subjectDecisionId: locked.subjectDecisionId,
  };
  const matterIds = matterChangeOf(locked, settings.matters);
  const next: SendThreadFields = {
    ...(adoption === null
      ? stored
      : resolveSendThreadFields({
          request: { ...adoption.request, contextMatterIds: undefined },
          stored: { fields: stored, hasMessages: false },
        })),
    contextMatterIds: matterIds ?? stored.contextMatterIds,
  };
  const title =
    adoption !== null &&
    shouldRefreshEmptyThreadTitle({ messageCount: 0, title: locked.title })
      ? adoption.title
      : null;
  const runTarget =
    locked.userId === userId
      ? threadRunTargetToStore({
          ...settings.runTarget,
          thread: chatRunTargetOf(locked),
        })
      : null;
  if (
    !sendThreadFieldsChanged(stored, next) &&
    title === null &&
    runTarget === null
  ) {
    return;
  }
  const runsOn = runTarget === null ? null : storedChatRunTarget(runTarget);
  const [saved] = await tx
    .update(chatThreads)
    .set({
      ...(adoption === null ? {} : next),
      ...(matterIds === null ? {} : { contextMatterIds: matterIds }),
      ...(title === null ? {} : { title }),
      ...runsOn,
    })
    .where(eq(chatThreads.id, threadId))
    .returning({ id: chatThreads.id });
  if (!saved) {
    return panic("Locked chat thread was not updated");
  }
  // The title is the one of these the chat's search document holds.
  if (title !== null) {
    await enqueueChatThreadSearchRepairs(tx, [threadId]);
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: saved.id,
    workspaceId,
    changes: {
      ...(title === null ? {} : { titleChanged: { old: false, new: true } }),
      ...sendThreadFieldsAuditChanges(stored, next),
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
