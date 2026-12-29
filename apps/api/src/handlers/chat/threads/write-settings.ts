import { panic } from "better-result";

import {
  CHAT_THREAD_EXPECTATION,
  CHAT_THREAD_PLACEHOLDER_TITLE,
} from "@stll/api-contract/chat-thread-state";
import type { ChatThreadExpectation } from "@stll/api-contract/chat-thread-state";

import { CHAT_TITLE_SOURCE, chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { storedChatRunTarget } from "@/api/lib/chat/run-target";
import { lockChatThreadSettings } from "@/api/lib/db/aggregate-lock";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";

import { readerThreadPredicate } from "./reader-state";

type StoredRunTargetColumns = ReturnType<typeof storedChatRunTarget>;

/** The audit change of a run target the request set; none when it left it. */
const runTargetChange = (
  stored: StoredRunTargetColumns,
  next: StoredRunTargetColumns | undefined,
) =>
  next === undefined
    ? {}
    : {
        chatLocalRunTarget: {
          old: stored.chatLocalRunTarget,
          new: next.chatLocalRunTarget,
        },
        chatCloudApprovals: {
          old: stored.chatCloudApprovals,
          new: next.chatCloudApprovals,
        },
      };

type LockedSettings = NonNullable<
  Awaited<ReturnType<typeof lockChatThreadSettings>>
>;
/** What the writer holds of the thread a setting may store; `stored` never
 *  inserts one. A rename only ever writes to a stored thread. */
type StoringChange = { expectedThread: ChatThreadExpectation | undefined };
type Change =
  | { type: "rename"; title: string }
  | (StoringChange & { type: "webSearch"; webSearchEnabled: boolean })
  | (StoringChange & {
      type: "model";
      settings: Pick<LockedSettings, "chatModel" | "chatReasoningEffort"> & {
        runTarget: StoredRunTargetColumns | undefined;
      };
    });

const settingValues = (change: Change) => {
  switch (change.type) {
    case "rename":
      return { title: change.title, titleSource: CHAT_TITLE_SOURCE.USER };
    case "webSearch":
      return { webSearchEnabled: change.webSearchEnabled };
    case "model":
      return {
        chatModel: change.settings.chatModel,
        chatReasoningEffort: change.settings.chatReasoningEffort,
        ...change.settings.runTarget,
      };
    default:
      change satisfies never;
      return panic("Unknown chat setting");
  }
};

const changedSettings = (previous: LockedSettings, change: Change) => {
  switch (change.type) {
    case "rename":
      return {
        titleChanged: { old: false, new: true },
        titleSource: { old: previous.titleSource, new: CHAT_TITLE_SOURCE.USER },
      };
    case "webSearch":
      return {
        webSearchEnabled: {
          old: previous.webSearchEnabled,
          new: change.webSearchEnabled,
        },
      };
    case "model":
      return {
        chatModel: { old: previous.chatModel, new: change.settings.chatModel },
        chatReasoningEffort: {
          old: previous.chatReasoningEffort,
          new: change.settings.chatReasoningEffort,
        },
        ...runTargetChange(previous, change.settings.runTarget),
      };
    default:
      change satisfies never;
      return panic("Unknown chat setting");
  }
};

export const writeThreadSettings = async (
  tx: Transaction,
  target: Parameters<typeof readerThreadPredicate>[0] & {
    recordAuditEvent: AuditRecorder;
  },
  change: Change,
) => {
  const { recordAuditEvent, scope, threadId, organizationId, userId } = target;
  const workspaceId = scope.scope === "workspace" ? scope.workspaceId : null;
  const predicate = readerThreadPredicate(target);
  let previous = await lockChatThreadSettings(tx, predicate);
  if (
    !previous &&
    change.type !== "rename" &&
    change.expectedThread !== CHAT_THREAD_EXPECTATION.stored
  ) {
    const [created] = await tx
      .insert(chatThreads)
      .values({
        id: threadId,
        organizationId,
        userId,
        workspaceId,
        dataWorkspaceIds: workspaceId ? [workspaceId] : [],
        contextMatterIds: [],
        ...settingValues(change),
        title: CHAT_THREAD_PLACEHOLDER_TITLE,
      })
      .onConflictDoNothing()
      .returning({ id: chatThreads.id });
    if (created) {
      const initial =
        change.type === "webSearch"
          ? { webSearchEnabled: change.webSearchEnabled }
          : {
              chatModel: change.settings.chatModel,
              chatReasoningEffort: change.settings.chatReasoningEffort,
              chatLocalRunTarget:
                change.settings.runTarget?.chatLocalRunTarget ?? null,
              chatCloudApprovals:
                change.settings.runTarget?.chatCloudApprovals ?? null,
            };
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
        resourceId: created.id,
        workspaceId,
        changes: { created: { old: null, new: initial } },
      });
      return true;
    }
    // A concurrent first write may have claimed this ID in a different scope.
    previous = await lockChatThreadSettings(tx, predicate);
  }
  if (!previous) {
    return false;
  }
  const [saved] = await tx
    .update(chatThreads)
    .set(settingValues(change))
    .where(predicate)
    .returning({ id: chatThreads.id });
  if (!saved) {
    return panic("Locked chat thread was not updated");
  }
  if (change.type === "rename") {
    await enqueueChatThreadSearchRepairs(tx, [saved.id]);
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: saved.id,
    workspaceId,
    changes: changedSettings(previous, change),
  });
  return true;
};
