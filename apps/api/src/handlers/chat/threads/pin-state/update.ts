import { panic, Result } from "better-result";
import { and, isNotNull, isNull, sql } from "drizzle-orm";
import * as v from "valibot";

import { chatThreadsChangedRealtimeEvent } from "@stll/api-contract";
import { CHAT_THREAD_PIN_STATE } from "@stll/api-contract/chat-thread-state";
import type { ChatThreadPinState } from "@stll/api-contract/chat-thread-state";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import {
  missingWhenThreadGone,
  readerThreadNotFoundError,
  readerThreadPredicate,
  sharedReaderThreadPredicate,
  writeReaderState,
  writeSharedReaderState,
} from "@/api/handlers/chat/threads/reader-state";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { broadcastToUser } from "@/api/lib/sse";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Pin one of your own chat threads, or one shared with you, to the top " +
    "of your chat list, or unpin it; a shared thread keeps your own pin, " +
    "never its owner's. Idempotent: pinning a pinned thread, or unpinning an " +
    "unpinned one, changes nothing, keeps its place among your pinned " +
    "chats and notifies none of your devices. A thread that does not exist " +
    "in the requested scope is a 404: this never creates one.",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "chat_thread_ui",
    consumesServices: false,
  },
  access: "write",
  realtime: noResourceSetUpdates(
    "Per-reader state: the reader's own devices learn of it from the chat-threads.changed user event this handler sends.",
  ),
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({ workspaceId: v.optional(resourceIdSchema("workspace")) }),
  body: v.object({
    pinState: v.picklist(Object.values(CHAT_THREAD_PIN_STATE)),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Transitions the caller's pin of one chat thread (on their own thread, or their own row for a thread shared with them) conditionally on that state and records its audit row; no other row reads or depends on it.",
  },
} satisfies HandlerConfig;

/**
 * The write a pin state makes, and the state it replaces. The transition is
 * conditional on the replaced state, so a write that changes nothing
 * matches no row and records nothing.
 */
const pinTransitionTo = (pinState: ChatThreadPinState) => {
  switch (pinState) {
    case CHAT_THREAD_PIN_STATE.pinned:
      return {
        pinnedAt: sql<Date>`now()`,
        previous: CHAT_THREAD_PIN_STATE.unpinned,
        replaces: isNull(chatThreads.pinnedAt),
      };
    case CHAT_THREAD_PIN_STATE.unpinned:
      return {
        pinnedAt: null,
        previous: CHAT_THREAD_PIN_STATE.pinned,
        replaces: isNotNull(chatThreads.pinnedAt),
      };
    default:
      pinState satisfies never;
      return panic(`Unhandled chat thread pin state: ${String(pinState)}`);
  }
};

const updateChatThreadPinState = createSafeRootHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    body: { pinState },
    query: { workspaceId },
    params,
    safeDb,
    session,
    user,
    recordAuditEvent,
  }) {
    // Per-reader list state, not a matter write: an archived matter's chats
    // still list, so they can be pinned too.
    const scope = yield* resolveChatScope({
      admitted: "active-or-archived",
      getWorkspaceAccess,
      workspaceId,
    });
    const thread = readerThreadPredicate({
      organizationId: session.activeOrganizationId,
      scope,
      threadId: params.threadId,
      userId: user.id,
    });
    const transition = pinTransitionTo(pinState);

    const pinAuditEvent = {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: params.threadId,
      workspaceId: scope.scope === "workspace" ? scope.workspaceId : null,
      changes: {
        pinState: { old: transition.previous, new: pinState },
      },
    } satisfies AuditEvent;
    const written = yield* Result.await(
      safeDb(async (tx) => {
        const owned = await writeReaderState({
          thread,
          transition: async () => {
            const changed = await tx
              .update(chatThreads)
              .set({
                pinnedAt: transition.pinnedAt,
                // Pinning a chat does not make it recently active.
                updatedAt: sql`${chatThreads.updatedAt}`,
              })
              .where(and(thread, transition.replaces))
              .returning({ id: chatThreads.id });
            if (changed.length > 0) {
              await recordAuditEvent(tx, pinAuditEvent);
            }
            return changed;
          },
          tx,
        });
        if (owned !== "missing") {
          return owned;
        }
        // Not the caller's own: a thread shared with them keeps their own
        // pin, beside the owner's.
        const shared = await writeSharedReaderState({
          tx,
          organizationId: session.activeOrganizationId,
          threadId: params.threadId,
          userId: user.id,
          thread: sharedReaderThreadPredicate({
            organizationId: session.activeOrganizationId,
            scope,
            threadId: params.threadId,
            userId: user.id,
          }),
          transition: { state: "pinState", to: pinState },
        });
        if (shared === "changed") {
          await recordAuditEvent(tx, pinAuditEvent);
        }
        return shared;
      }, defaultDatabaseRetry).then(missingWhenThreadGone),
    );

    if (written === "missing") {
      return Result.err(readerThreadNotFoundError());
    }

    if (written === "changed") {
      // After the commit, so the reader's other devices re-read the new state.
      broadcastToUser(
        user.id,
        session.activeOrganizationId,
        chatThreadsChangedRealtimeEvent(),
      );
    }

    return Result.ok({ pinState });
  },
);

export default updateChatThreadPinState;
