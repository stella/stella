import { queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import { QUEUED_MESSAGE_FILES_ON_REMOVE } from "@stll/api-contract/chat-queue";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { composerDraftOfParts } from "@/features/chat/chat-queue.logic";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * The messages a member queued in a chat, kept by the server: it sends the
 * first one as the member once the chat's turn has ended and nothing holds
 * the queue. Read again when the user stream says a queue changed
 * (`USER_EVENT_READ.CHAT_QUEUES`), from this tab, another one or the
 * server's own sender, and on every turn's start or end.
 */

type ChatQueueThread = {
  activeOrganizationId: string;
  userId: string;
  threadId: string;
};

const queueRoutes = (threadId: string) =>
  api.chat.threads({ threadId: toSafeId<"chatThread">(threadId) }).queue;

const queuedMessageRoutes = (threadId: string, messageId: string) =>
  queueRoutes(threadId)({ messageId: toSafeId<"chatMessage">(messageId) });

const fetchChatQueue = async (threadId: string, signal: AbortSignal) =>
  await queueRoutes(threadId).get({ fetch: { signal } });

export type ChatQueue = NonNullable<
  Awaited<ReturnType<typeof fetchChatQueue>>["data"]
>;
export type ChatQueueItem = ChatQueue["items"][number];
type ChatQueueHold = NonNullable<ChatQueue["hold"]>;

/** A thread the server does not store yet (a new chat before its first
 *  message is accepted) has nothing queued. */
const NO_QUEUE: ChatQueue = { items: [], hold: null };

const readChatQueue = async (
  threadId: string,
  signal: AbortSignal,
): Promise<ChatQueue> => {
  const response = await fetchChatQueue(threadId, signal);
  if (
    response.error !== null &&
    toAPIError(response.error).code === CHAT_THREAD_NOT_FOUND_ERROR_CODE
  ) {
    return NO_QUEUE;
  }
  return unwrapApiResponse(response);
};

export const chatQueueOptions = ({
  activeOrganizationId,
  userId,
  threadId,
}: ChatQueueThread) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.queue(activeOrganizationId, userId, threadId),
      queryFn: async ({ signal }): Promise<ChatQueue> =>
        await readChatQueue(threadId, signal),
    }),
    // Read again on the user stream's `CHAT_QUEUES` and after this page's own
    // queue writes; no resource event names a queue.
    { type: "independent" },
  );

export type QueuedChatSend = Parameters<
  ReturnType<typeof queueRoutes>["post"]
>[0]["send"];

/** Queue `send` at the end of the thread's queue, under its message id. */
export const enqueueChatMessage = async (
  threadId: string,
  send: QueuedChatSend,
) =>
  await invokeAppOnlyWrite("chat.queue.create", async () =>
    unwrapApiResponse(await queueRoutes(threadId).post({ send })),
  );

/**
 * Queue `send` and show it in the cached queue at once, then read the queue
 * again behind it, answering the item as this write stored it. Whatever later hands the message to a running
 * turn steers exactly this id and revision, never a read of the cached
 * queue: that cache may not be loaded yet (the message would never be
 * handed over), or a realtime read may already hold a revision edited since
 * in another tab (the turn would be handed the text written here under the
 * edited revision, and the edit would leave the queue unsent).
 */
export const enqueueAndCacheChatMessage = async ({
  enqueue,
  queryClient,
  thread,
}: {
  /** The queue write, `enqueueChatMessage` of this thread's send. */
  enqueue: () => Promise<{ item: ChatQueueItem }>;
  queryClient: QueryClient;
  thread: ChatQueueThread;
}): Promise<ChatQueueItem> => {
  const { item } = await enqueue();
  updateCachedChatQueue({
    queryClient,
    thread,
    update: (current) =>
      current.items.some(({ id }) => id === item.id)
        ? current
        : { hold: current.hold, items: [...current.items, item] },
  });
  // The append shows the message at once, but the write's answer can land
  // after the server already sent it and this page read the queue for that:
  // a read started after the append reconciles the cache with the server,
  // so a sent message never stays queued until some later read.
  detached(
    queryClient.invalidateQueries({
      queryKey: chatQueueOptions(thread).queryKey,
      exact: true,
    }),
    "chat-queue.read-after-enqueue",
  );
  return item;
};

/** A queued message whole, as it was queued (the queue's read shows only
 *  its beginning). */
export const readQueuedChatMessage = async (
  threadId: string,
  messageId: string,
) => unwrapApiResponse(await queuedMessageRoutes(threadId, messageId).get());

export type QueueRemoval =
  | { type: "discard"; revision: number }
  | {
      type: "edit";
      source: Awaited<ReturnType<typeof readQueuedChatMessage>>;
      accept: (draft: ReturnType<typeof composerDraftOfParts>) => boolean;
    };

// Editing transfers ownership. The transport cannot release the server copy
// until the destination has accepted the contents of this exact revision.
export const removeQueuedChatMessage = async ({
  removal,
  messageId,
  threadId,
}: {
  removal: QueueRemoval;
  messageId: string;
  threadId: string;
}) => {
  if (
    removal.type === "edit" &&
    !removal.accept(composerDraftOfParts(removal.source.message.parts))
  ) {
    return "unavailable" as const;
  }
  const query =
    removal.type === "edit"
      ? {
          files: QUEUED_MESSAGE_FILES_ON_REMOVE.keep,
          revision: removal.source.revision,
        }
      : {
          files: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
          revision: removal.revision,
        };
  await invokeAppOnlyWrite("chat.queue.delete", async () =>
    unwrapApiResponse(
      await queuedMessageRoutes(threadId, messageId).delete(undefined, {
        query,
      }),
    ),
  );
  return "removed" as const;
};

/** Move a queued message before `beforeId`, or to the end with `null`. */
export const moveQueuedChatMessage = async ({
  beforeId,
  messageId,
  threadId,
}: {
  beforeId: string | null;
  messageId: string;
  threadId: string;
}) =>
  await invokeAppOnlyWrite("chat.queue.move", async () =>
    unwrapApiResponse(
      await queuedMessageRoutes(threadId, messageId).move.post({
        beforeId: beforeId === null ? null : toSafeId<"chatMessage">(beforeId),
      }),
    ),
  );

/**
 * Send a queued message next, now: it moves first and the queue is released;
 * a turn that runs is stopped, and one that waits on the member is ended.
 */
export const sendQueuedChatMessageNow = async (
  threadId: string,
  messageId: string,
) =>
  await invokeAppOnlyWrite("chat.queue.send-now", async () =>
    unwrapApiResponse(
      await queuedMessageRoutes(threadId, messageId)["send-now"].post(),
    ),
  );

/** Pause the thread's queue: nothing queued is sent until it is resumed. */
export const pauseChatQueue = async (threadId: string) =>
  await invokeAppOnlyWrite("chat.queue.hold.set", async () =>
    unwrapApiResponse(await queueRoutes(threadId).hold.put()),
  );

/** Release whatever holds the thread's queue. */
export const resumeChatQueue = async (threadId: string) =>
  await invokeAppOnlyWrite("chat.queue.hold.delete", async () =>
    unwrapApiResponse(await queueRoutes(threadId).hold.delete()),
  );

/**
 * Show a queue change at once: the server's answer, or the user stream's
 * re-read, then corrects it.
 */
export const updateCachedChatQueue = ({
  queryClient,
  thread,
  update,
}: {
  queryClient: QueryClient;
  thread: ChatQueueThread;
  update: (queue: ChatQueue) => ChatQueue;
}): void => {
  queryClient.setQueryData(chatQueueOptions(thread).queryKey, (queue) =>
    queue === undefined ? queue : update(queue),
  );
};

/** What a member can do with the chat's queue and each queued message. */
type ChatQueueActions = {
  /** Take a message back into the composer to write it again. */
  edit: (id: string) => void;
  move: (id: string, direction: "down" | "up") => void;
  pause: () => void;
  remove: (id: string) => void;
  /** Send `id` now over a turn that waits on the member, ending what it
   *  waits on; only after the member confirmed it. */
  replaceWith: (id: string) => void;
  resume: () => void;
  /** Send `id` now; `confirm` when that ends what a turn waits on, which
   *  the member confirms first (`replaceWith`). */
  sendNow: (id: string) => "confirm" | "done";
};

/** The chat's queue as a transcript shows it, with what can be done to it. */
export type ChatQueueView = {
  actions: ChatQueueActions;
  hold: ChatQueueHold | null;
  items: readonly ChatQueueItem[];
};
