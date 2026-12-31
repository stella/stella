import { useRef } from "react";

import type { QueryKey } from "@tanstack/react-query";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import {
  parseOrganizationRealtimeEvent,
  parseUserRealtimeEvent,
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
  USER_EVENT_READ,
  USER_EVENT_READS,
} from "@stll/api-contract";
import type { UserEventRead, UserRealtimeEvent } from "@stll/api-contract";
import { readerAccessOf } from "@stll/api-contract/chat-thread-seat";
import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { activeChatRunsOptions } from "@/features/chat/active-runs";
import { chatKeys } from "@/features/chat/chat-query-contract";
import { evictChatThreadServerQueries } from "@/features/chat/chat-runtime-registry";
import { readCachedChatThread } from "@/features/chat/queries";
import {
  lawSuggestionComputerOptions,
  lawSuggestionComputerRefresh,
} from "@/features/law-suggestions/law-suggestion-computer-query";
import {
  captureSessionQueryOwner,
  isObservedSessionQueryOwner,
} from "@/lib/account/auth-query-owner";
import { isStoredSessionGone } from "@/lib/account/session-fetch";
import { useObservedSessionQueryOwner } from "@/lib/account/use-observed-session-query-owner";
import { apiUrl } from "@/lib/api-url";
import { sessionOptions } from "@/lib/auth-query-options";
import type { ChatThreadId } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import {
  takeBackSessionEnded,
  tellSessionEnded,
} from "@/lib/errors/session-expired";
import {
  firstNotificationsPageRefresh,
  taskMuteStatesRefresh,
} from "@/lib/notifications/notification-queries";
import { organizationEventQueryKeys } from "@/lib/organization/realtime.logic";
import { organizationResourceQueryActions } from "@/lib/workspace-realtime";
import { getRealtimeRefreshScheduler } from "@/lib/workspaces/realtime-refresh";
import type {
  ResourceQueryOwner,
  ResourceRefreshContext,
} from "@/lib/workspaces/resource-query-identity";

/** A query the user stream refreshes, and what to trim before it does. */
type UserEventRefresh = {
  queryKey: QueryKey;
  prepare?: () => void;
} & ResourceRefreshContext;

/** Why a query is refreshed: its event came, or some may have been missed. */
type RefreshCause = "event" | "reopen";

const USER_SSE_EVENT_SOURCE_INIT = {
  withCredentials: true,
} satisfies EventSourceInit;

/**
 * The browser gives up reconnecting (readyState CLOSED) on a non-2xx response,
 * a wrong content type, or a network change. Re-establish with capped
 * exponential backoff, mirroring the workspace stream.
 */
const SSE_RECONNECT_BASE_DELAY_MS = 1000;
const SSE_RECONNECT_MAX_DELAY_MS = 30_000;

const reconnectDelayMs = (failures: number): number =>
  backoffDelay(Math.max(0, failures - 1), {
    baseMs: SSE_RECONNECT_BASE_DELAY_MS,
    maxMs: SSE_RECONNECT_MAX_DELAY_MS,
  });

/**
 * A server restart closes every page's stream at once. The pages ask for their
 * session spread over this time, and one whose stream is back does not ask.
 */
const SESSION_CHECK_SPREAD_MS = 5000;

/**
 * The browser hides why it was refused, so the page asks once itself. In an
 * outage every open page asks in vain: that is expected and not reported.
 */
const tellIfSessionEnded = async (
  isStreamDown: () => boolean,
): Promise<void> => {
  const gone = await Result.tryPromise(isStoredSessionGone);
  if (gone.unwrapOr(false) && isStreamDown()) {
    tellSessionEnded();
  }
};

/**
 * Subscribe to the signed-in user's own event stream, for one organization.
 *
 * Separate from the workspace stream on purpose: this one follows the person,
 * not the matter they happen to have open, so the bell keeps working on
 * routes that have no workspace at all. Events are content-free — they say
 * "your notifications changed", and the handler re-reads through the ordinary
 * authorized endpoint.
 *
 * `organizationId` never travels in the URL: the server reads the firm from
 * the session, which is the only source allowed to name it. It is this hook's
 * key instead — the server binds a connection to the active firm when it
 * opens, so a stream opened before an in-app switch would keep delivering the
 * firm the reader left. Tearing down and reopening on the change is what makes
 * the badge follow the switch, the same way the workspace stream reopens on
 * `workspaceId`.
 *
 * Reconnects are deliberately quiet here: an outage costs a delayed badge, not
 * lost data, and the workspace stream already reports connection failures for
 * the same session. Mount it once (`useUserEventRefreshes`): every call opens
 * its own connection.
 */
const useUserEventsSSE = (
  { organizationId, userId }: { organizationId: string; userId: string },
  {
    onEvent,
    onResync,
  }: {
    onEvent: (
      event: UserRealtimeEvent,
      owner: ResourceQueryOwner,
    ) => UserEventRefresh[];
    /**
     * Everything the stream keeps fresh. Events sent while the stream was
     * down are lost, so every reopen after the first re-reads all of it.
     */
    onResync: (owner: ResourceQueryOwner) => UserEventRefresh[];
  },
): void => {
  const queryClient = useQueryClient();
  const realtimeRefresh = getRealtimeRefreshScheduler(queryClient);
  const observedOwner = useObservedSessionQueryOwner(queryClient);
  const connectionGap = useRef({ userId, organizationId, pending: false });
  const handleEvent = useLatestCallback(onEvent);
  const handleResync = useLatestCallback(onResync);

  useExternalSyncEffect(() => {
    const captureOwner = () => {
      const captured = captureSessionQueryOwner(queryClient);
      return captured?.userId === userId &&
        captured.organizationId === organizationId
        ? captured
        : undefined;
    };
    const initialOwner = captureOwner();
    if (
      connectionGap.current.userId !== userId ||
      connectionGap.current.organizationId !== organizationId
    ) {
      connectionGap.current = { userId, organizationId, pending: false };
    }
    const gap = connectionGap.current;
    if (initialOwner === undefined) {
      gap.pending = true;
    }
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let sessionCheckTimer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveFailures = 0;
    let disposed = false;
    let hasOpened = false;
    let unsubscribeWaiter: (() => void) | undefined;

    const connect = (owner: ResourceQueryOwner) => {
      if (disposed) {
        return;
      }
      const stream = new EventSource(
        apiUrl("/notifications/events"),
        USER_SSE_EVENT_SOURCE_INIT,
      );
      source = stream;

      stream.addEventListener("open", () => {
        if (
          disposed ||
          source !== stream ||
          !isObservedSessionQueryOwner(queryClient, owner)
        ) {
          return;
        }
        consecutiveFailures = 0;
        clearTimeout(sessionCheckTimer);
        takeBackSessionEnded();
        // The browser's own retries and ours both land here; either way the
        // gap may have swallowed events. The first open re-reads nothing: the
        // queries were just fetched, and a second read would only double them.
        if (hasOpened || gap.pending) {
          for (const { queryKey, prepare, ...context } of handleResync(owner)) {
            realtimeRefresh.refresh(queryKey, prepare, { ...context, owner });
          }
          gap.pending = false;
        }
        hasOpened = true;
      });
      stream.addEventListener("message", (event: MessageEvent) => {
        if (disposed || source !== stream) {
          return;
        }
        const payload = jsonOrNull(String(event.data));
        const parsed = parseUserRealtimeEvent(payload);
        if (parsed) {
          for (const { queryKey, prepare, ...context } of handleEvent(
            parsed,
            owner,
          )) {
            realtimeRefresh.refresh(queryKey, prepare, { ...context, owner });
          }
          return;
        }
        // The organization's own fan-out rides this stream too, so lists
        // shared by the whole firm refresh on pages with no matter open.
        const organizationEvent = parseOrganizationRealtimeEvent(payload);
        if (organizationEvent) {
          for (const queryKey of organizationEventQueryKeys(
            organizationEvent,
            organizationId,
          )) {
            realtimeRefresh.refresh(queryKey, undefined, { owner });
          }
          for (const {
            queryKey,
            ...context
          } of organizationResourceQueryActions({
            queryClient,
            organizationId,
            resources: [organizationEvent.resourceType],
            owner,
          })) {
            realtimeRefresh.refresh(queryKey, undefined, context);
          }
        }
      });
      stream.addEventListener("error", () => {
        if (disposed || source !== stream) {
          return;
        }
        // CONNECTING means the browser is retrying on its own.
        if (stream.readyState !== EventSource.CLOSED) {
          return;
        }
        stream.close();
        consecutiveFailures += 1;
        if (hasOpened && consecutiveFailures === 1) {
          sessionCheckTimer = setTimeout(
            () =>
              detached(
                tellIfSessionEnded(() => !disposed && consecutiveFailures > 0),
                "user-events.session-ended",
              ),
            Math.random() * SESSION_CHECK_SPREAD_MS,
          );
        }
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect(owner);
        }, reconnectDelayMs(consecutiveFailures));
      });
    };

    if (initialOwner !== undefined) {
      connect(initialOwner);
    } else {
      unsubscribeWaiter = queryClient.getQueryCache().subscribe((event) => {
        if (
          disposed ||
          event.query.queryHash !== hashKey(sessionOptions.queryKey)
        ) {
          return;
        }
        const owner = captureOwner();
        if (owner !== undefined) {
          unsubscribeWaiter?.();
          connect(owner);
        }
      });
    }

    return () => {
      disposed = true;
      clearTimeout(sessionCheckTimer);
      unsubscribeWaiter?.();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [
    handleEvent,
    handleResync,
    organizationId,
    userId,
    observedOwner,
    realtimeRefresh,
    queryClient,
  ]);
};

/**
 * The one user stream of a signed-in tab, mounted by the app shell so it is
 * open on every page whatever the tab shows or which features are on. It
 * carries the person's own events and the organization's content-free
 * fan-out, which `useUserEventsSSE` turns into refreshes of the firm-wide
 * lists. Each event kind names the queries it makes stale; they refresh only
 * where something observes them. Mount it once: every call opens its own
 * connection.
 */
export const useUserEventRefreshes = ({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}): void => {
  const queryClient = useQueryClient();

  // A mute, set on any device, shows in the bell and on the open task.
  const notifications = (): UserEventRefresh[] => [
    firstNotificationsPageRefresh({ organizationId, queryClient, userId }),
    taskMuteStatesRefresh({ organizationId, userId }),
  ];
  const activeChatRuns = (): UserEventRefresh => ({
    queryKey: activeChatRunsOptions({
      activeOrganizationId: organizationId,
      userId,
    }).queryKey,
  });
  // Rows carry the reader's read and pin states.
  const chatThreadLists = (): UserEventRefresh => ({
    queryKey: chatKeys.groupedThreadLists(organizationId, userId),
  });

  // Shared chats the reader has cached: an active (open) thread that still
  // exists re-reads so a revoked share leaves the screen and device cache
  // immediately; an already-ended thread is not refetched again; an inactive
  // shared thread drops all server-fetched cache entries for that thread so
  // reopening re-reads the server, without treating it as ended (drafts,
  // attachments, and consult state stay intact until the server confirms
  // sharing ended).
  const sharedChatThreads = (): UserEventRefresh[] => {
    const activeSharedRefreshes: UserEventRefresh[] = [];
    const activeThreadIds = new Set<ChatThreadId>();
    const inactiveThreadIds = new Set<ChatThreadId>();
    const queryCache = queryClient.getQueryCache();
    for (const query of queryCache.findAll({
      queryKey: chatKeys.threads(organizationId),
    })) {
      const entry = readCachedChatThread(query, organizationId);
      if (entry === null || readerAccessOf(entry.data.access) === null) {
        continue;
      }
      if (!entry.data.threadExists) {
        continue;
      }
      if (query.getObserversCount() > 0) {
        activeSharedRefreshes.push({ queryKey: query.queryKey });
        activeThreadIds.add(entry.threadRef.threadId);
      } else {
        inactiveThreadIds.add(entry.threadRef.threadId);
      }
    }
    for (const threadId of inactiveThreadIds) {
      if (activeThreadIds.has(threadId)) {
        continue;
      }
      evictChatThreadServerQueries({
        activeOrganizationId: organizationId,
        keepObservedEndedMainQuery: false,
        queryClient,
        threadId,
      });
    }
    return activeSharedRefreshes;
  };

  // Each open chat that ran on a computer reads its own count again.
  const backgroundTasks = (): UserEventRefresh => ({
    queryKey: chatKeys.backgroundTaskCounts(organizationId, userId),
  });

  // Each open chat reads what people said beside it again.
  const chatComments = (): UserEventRefresh => ({
    queryKey: chatKeys.commentLists(organizationId, userId),
  });

  // Each open chat reads its own queue again.
  const chatQueues = (): UserEventRefresh => ({
    queryKey: chatKeys.queues(organizationId, userId),
  });

  // Its own event reads the state on every page. A reopened stream only reads
  // it again where the page follows a suggestion: AI availability, read again
  // then too, says whether another began.
  const lawSuggestionComputer = (cause: RefreshCause): UserEventRefresh =>
    cause === "event"
      ? lawSuggestionComputerRefresh({ organizationId, queryClient, userId })
      : {
          queryKey: lawSuggestionComputerOptions({ organizationId, userId })
            .queryKey,
        };

  // The timers reader declares its resource, so the refresh names the query.
  const timers = (owner: ResourceQueryOwner): UserEventRefresh[] =>
    organizationResourceQueryActions({
      queryClient,
      organizationId,
      resources: [RESOURCE_TYPE.TIME_TIMER],
      owner,
    });

  const refreshes = {
    [USER_EVENT_READ.ACTIVE_CHAT_RUNS]: () => [activeChatRuns()],
    [USER_EVENT_READ.CHAT_BACKGROUND_TASKS]: () => [backgroundTasks()],
    [USER_EVENT_READ.CHAT_COMMENTS]: () => [chatComments()],
    [USER_EVENT_READ.CHAT_QUEUES]: () => [chatQueues()],
    [USER_EVENT_READ.CHAT_THREADS]: () => [
      chatThreadLists(),
      ...sharedChatThreads(),
    ],
    [USER_EVENT_READ.LAW_SUGGESTION_COMPUTER]: (_owner, cause) => [
      lawSuggestionComputer(cause),
    ],
    [USER_EVENT_READ.NOTIFICATIONS]: notifications,
    [USER_EVENT_READ.TIMERS]: timers,
  } satisfies Record<
    UserEventRead,
    (owner: ResourceQueryOwner, cause: RefreshCause) => UserEventRefresh[]
  >;

  useUserEventsSSE(
    { organizationId, userId },
    {
      onEvent: ({ type }, owner) =>
        USER_EVENT_READS[type].flatMap((read) =>
          refreshes[read](owner, "event"),
        ),
      onResync: (owner) => [
        ...Object.values(refreshes).flatMap((refresh) =>
          refresh(owner, "reopen"),
        ),
        ...organizationResourceQueryActions({
          queryClient,
          organizationId,
          resources: Object.values(RESOURCE_TYPE),
          owner,
        }),
        ...organizationEventQueryKeys(
          resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.CONTACT),
          organizationId,
        ).map((queryKey) => ({ queryKey })),
      ],
    },
  );
};

const jsonOrNull = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};
