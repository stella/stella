import { panic, Result } from "better-result";
import { and, not, sql } from "drizzle-orm";
import * as v from "valibot";

import { chatThreadsChangedRealtimeEvent } from "@stll/api-contract";
import { CHAT_THREAD_READ_STATE } from "@stll/api-contract/chat-thread-state";
import type { ChatThreadReadState } from "@stll/api-contract/chat-thread-state";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import {
  missingWhenThreadGone,
  readerThreadNotFoundError,
  readerThreadPredicate,
  sharedReaderThreadPredicate,
  UNREAD,
  writeReaderState,
  writeSharedReaderState,
} from "@/api/handlers/chat/threads/reader-state";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { broadcastToUser } from "@/api/lib/sse";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Mark one of your own chat threads, or one shared with you, read or " +
    "unread; a shared thread keeps your own marker, never its owner's. read records that " +
    "you have seen its latest answer, so it reads unread again only once a " +
    "newer answer finishes; unread keeps it unread until it is marked read. " +
    "Idempotent: marking a thread the way it already reads changes nothing " +
    "and notifies none of your devices. A thread that does not exist in the " +
    "requested scope is a 404: this never creates one.",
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
    readState: v.picklist(Object.values(CHAT_THREAD_READ_STATE)),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Transitions the caller's read state of one chat thread (on their own thread, or their own row for a thread shared with them) conditionally on that state; no other row reads or depends on it.",
  },
} satisfies HandlerConfig;

/**
 * The write a read state makes, and the state it replaces. Read takes the
 * database clock, the one turn settlement stamps `settled_at` with, so an
 * answer that settled before this write never reads unread; unread clears the
 * marker. Each applies only where the thread reads the other way under the
 * list's own rule, so a request that changes nothing matches no row.
 */
const readTransitionTo = (readState: ChatThreadReadState) => {
  switch (readState) {
    case CHAT_THREAD_READ_STATE.read:
      return { lastReadAt: sql<Date>`now()`, replaces: UNREAD };
    case CHAT_THREAD_READ_STATE.unread:
      return { lastReadAt: null, replaces: not(UNREAD) };
    default:
      readState satisfies never;
      return panic(`Unhandled chat thread read state: ${String(readState)}`);
  }
};

const updateChatThreadReadState = createSafeRootHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    body: { readState },
    query: { workspaceId },
    params,
    safeDb,
    session,
    user,
  }) {
    // Per-reader view state, not a matter write: an archived matter's chats
    // still open, so they can be marked too.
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
    const transition = readTransitionTo(readState);

    const written = yield* Result.await(
      safeDb(async (tx) => {
        const owned = await writeReaderState({
          thread,
          transition: async () =>
            // audit: skip - per-reader read marker written on every open; no content, scope or access changes
            await tx
              .update(chatThreads)
              .set({
                lastReadAt: transition.lastReadAt,
                // Reading a chat does not make it recently active.
                updatedAt: sql`${chatThreads.updatedAt}`,
              })
              .where(and(thread, transition.replaces))
              .returning({ id: chatThreads.id }),
          tx,
        });
        // Not the caller's own: a thread shared with them keeps their own
        // marker, beside the owner's.
        return owned === "missing"
          ? await writeSharedReaderState({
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
              transition: { state: "readState", to: readState },
            })
          : owned;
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

    return Result.ok({ readState });
  },
);

export default updateChatThreadReadState;
