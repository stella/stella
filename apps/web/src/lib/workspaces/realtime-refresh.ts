import { hashKey, notifyManager } from "@tanstack/react-query";
import type {
  Mutation,
  Query,
  QueryCacheNotifyEvent,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";

import { isObservedSessionQueryOwner } from "@/lib/account/auth-query-owner";
import { getAnalytics } from "@/lib/analytics/provider";
import { sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import {
  canInvalidateResourceQuery,
  canRefreshResourceQuery,
  isIdentityOwnedResourceQuery,
  isResourceQueryAwaitingAuthority,
} from "@/lib/workspaces/resource-query-identity";
import type { ResourceRefreshContext } from "@/lib/workspaces/resource-query-identity";

export type RealtimeRefreshScheduler = {
  refresh: (
    queryKey: QueryKey,
    prepare?: () => void,
    context?: ResourceRefreshContext,
  ) => void;
  invalidateImmediately: (
    queryKey: QueryKey,
    context?: ResourceRefreshContext,
  ) => Promise<void>;
};

/**
 * A burst of live events (an import, an extraction) reads a query again at
 * most this often. The first event refreshes at once and the last always does.
 */
export const LIVE_REFRESH_INTERVAL_MS = 1000;

type RefreshClock = {
  now: () => number;
  /** Returns how to cancel the callback. */
  schedule: (callback: () => void, delayMs: number) => () => void;
};

const browserClock: RefreshClock = {
  now: () => performance.now(),
  schedule: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    return () => {
      clearTimeout(timer);
    };
  },
};

/** A refresh that waits for its query to settle, its owner or its interval. */
type WaitingRefresh = {
  prepare: (() => void) | undefined;
  context: ResourceRefreshContext;
  /** A whole read that began after the event is under way. */
  covered: boolean;
  cancelTimer: (() => void) | undefined;
};

/** A cache event, with its query typed as the cache itself hands queries out. */
type QueryEvent = QueryCacheNotifyEvent & { query: Query };

type RefreshTarget = { queryKey: QueryKey; context: ResourceRefreshContext };

/**
 * A query that belongs to a person or an organization is refreshed only by
 * its own identity, for the owner who asked (`canInvalidateResourceQuery`).
 * A key alone names it without that identity, so every such query the key
 * covers becomes a refresh of its own; the key keeps the rest.
 */
const placeRefreshes = (
  queryClient: QueryClient,
  target: RefreshTarget,
  reportMissingOwner: () => void,
): RefreshTarget[] => {
  const { queryKey, context } = target;
  if (context.query !== undefined) {
    return [target];
  }
  const owned = queryClient
    .getQueryCache()
    .findAll({ queryKey, exact: context.match === "exact" })
    .filter(isIdentityOwnedResourceQuery);
  if (owned.length > 0 && context.owner === undefined) {
    reportMissingOwner();
  }
  return [
    target,
    ...owned.map((query) => ({
      queryKey: query.queryKey,
      context: { owner: context.owner, match: "exact" as const, query },
    })),
  ];
};

/** One report for a scheduler: a caller without an owner repeats at every event. */
const createMissingOwnerReport = () => {
  let reported = false;
  return () => {
    if (reported) {
      return;
    }
    reported = true;
    getAnalytics().captureError(
      new Error("A live refresh named owned queries without their owner"),
      {
        fingerprintKey: "realtime-refresh:owner-missing",
        scope: { type: "handler", handlerId: "realtime-refresh" },
      },
    );
  };
};

/** Whether the event is a value put into the cache by hand. */
const isManualWrite = (event: QueryCacheNotifyEvent) =>
  event.type === "updated" &&
  event.action.type === "success" &&
  event.action.manual === true;

/**
 * Whether the save is in its `onMutate`, where it shows its outcome before
 * the server answers. Its context is what that step returns.
 */
const isShowingAhead = ({ options, state }: Mutation) =>
  state.status === "pending" &&
  options.onMutate !== undefined &&
  state.context === undefined;

/**
 * Refreshes each query once at a time and at most once an interval, however
 * many events name it and by whichever key.
 */
export const createRealtimeRefreshScheduler = (
  queryClient: QueryClient,
  clock: RefreshClock = browserClock,
): RealtimeRefreshScheduler => {
  const queryCache = queryClient.getQueryCache();
  const mutationCache = queryClient.getMutationCache();
  const waiting = new Map<Query, WaitingRefresh>();
  const startedAt = new WeakMap<Query, number>();
  /** The saves under way that show their outcome in a query already. */
  const shownAhead = new WeakMap<Query, Set<Mutation>>();

  const drop = (query: Query) => {
    waiting.get(query)?.cancelTimer?.();
    waiting.delete(query);
  };
  const isOwned = ({ owner }: ResourceRefreshContext) =>
    owner === undefined || isObservedSessionQueryOwner(queryClient, owner);
  const reportMissingOwner = createMissingOwnerReport();
  /** Whether the query shows a save the server has not answered yet. */
  const isShownAhead = (query: Query) =>
    [...(shownAhead.get(query) ?? [])].some(
      ({ state }) => state.status === "pending",
    );
  /** Every query the refresh reaches, with the context it is refreshed in. */
  const matching = (queryKey: QueryKey, context: ResourceRefreshContext) =>
    isOwned(context)
      ? placeRefreshes(
          queryClient,
          { queryKey, context },
          reportMissingOwner,
        ).flatMap((target) =>
          queryCache
            .findAll({
              queryKey: target.queryKey,
              exact: target.context.match === "exact",
            })
            .filter((query) =>
              canInvalidateResourceQuery(queryClient, query, target.context),
            )
            .map((query) => ({ query, context: target.context })),
        )
      : [];
  const read = async (query: Query, cancelRefetch: boolean) => {
    await queryClient.refetchQueries(
      {
        queryKey: query.queryKey,
        exact: true,
        type: "active",
        predicate: (candidate) => candidate === query,
      },
      { cancelRefetch },
    );
  };
  /** Starts a waiting refresh unless something still holds it back. */
  const advance = (query: Query, refresh: WaitingRefresh) => {
    const { context, prepare } = refresh;
    if (!isOwned(context)) {
      drop(query);
      return;
    }
    if (isResourceQueryAwaitingAuthority(queryClient, query, context)) {
      query.invalidate();
      return;
    }
    if (query.state.fetchStatus === "fetching") {
      return;
    }
    if (isShownAhead(query)) {
      // The server would still answer with the value from before the save.
      query.invalidate();
      return;
    }
    const started = query.isActive() ? startedAt.get(query) : undefined;
    const rest =
      started === undefined
        ? 0
        : Math.ceil(started + LIVE_REFRESH_INTERVAL_MS - clock.now());
    if (rest > 0) {
      refresh.cancelTimer ??= clock.schedule(() => {
        refresh.cancelTimer = undefined;
        advance(query, refresh);
      }, rest);
      // Stale meanwhile, so a page opened now does not take it for current.
      query.invalidate();
      return;
    }
    drop(query);
    if (!canRefreshResourceQuery(queryClient, query, context)) {
      query.invalidate();
      return;
    }
    startedAt.set(query, clock.now());
    prepare?.();
    query.invalidate();
    detached(read(query, false), "realtime-refresh.refresh");
  };
  const wait = (
    query: Query,
    { prepare, context }: Pick<WaitingRefresh, "prepare" | "context">,
  ) => {
    const previous = waiting.get(query);
    previous?.cancelTimer?.();
    const refresh = {
      prepare: prepare ?? previous?.prepare,
      context,
      covered: false,
      cancelTimer: undefined,
    };
    // Kept before it advances: marking the query notifies synchronously.
    waiting.set(query, refresh);
    advance(query, refresh);
  };
  const follow = (refresh: WaitingRefresh, event: QueryEvent) => {
    const { query } = event;
    if (event.type === "removed") {
      drop(query);
      return;
    }
    if (event.type === "updated" && event.action.type === "fetch") {
      // Reading one more page leaves the others as they were.
      const { meta } = event.action;
      if (!meta?.fetchMore) {
        refresh.covered = true;
        refresh.cancelTimer?.();
        refresh.cancelTimer = undefined;
        startedAt.set(query, clock.now());
      }
      return;
    }
    if (
      refresh.covered &&
      event.type === "updated" &&
      event.action.type === "success" &&
      event.action.manual !== true
    ) {
      drop(query);
      return;
    }
    advance(query, refresh);
  };
  // A waiting refresh waits for its own query or for the session that owns
  // it; no other cache event can release it.
  const sessionHash = hashKey(sessionOptions.queryKey);
  queryCache.subscribe((event: QueryEvent) => {
    if (isManualWrite(event)) {
      const saves = mutationCache.getAll().filter(isShowingAhead);
      if (saves.length > 0) {
        shownAhead.set(
          event.query,
          new Set([...(shownAhead.get(event.query) ?? []), ...saves]),
        );
      }
    }
    const own = waiting.get(event.query);
    if (own !== undefined) {
      follow(own, event);
    }
    if (event.query.queryHash === sessionHash) {
      for (const [query, refresh] of waiting) {
        advance(query, refresh);
      }
    }
  });
  mutationCache.subscribe(({ mutation }) => {
    if (mutation === undefined || mutation.state.status === "pending") {
      return;
    }
    for (const [query, refresh] of waiting) {
      if (shownAhead.get(query)?.has(mutation) === true) {
        advance(query, refresh);
      }
    }
  });
  return {
    refresh: (queryKey, prepare, context = {}) => {
      notifyManager.batch(() => {
        for (const target of matching(queryKey, { ...context })) {
          wait(target.query, { prepare, context: target.context });
        }
      });
    },
    invalidateImmediately: async (queryKey, context = {}) => {
      const reads = notifyManager.batch(() =>
        matching(queryKey, { ...context }).map(async (target) => {
          const { query } = target;
          drop(query);
          if (
            isResourceQueryAwaitingAuthority(queryClient, query, target.context)
          ) {
            wait(query, { prepare: undefined, context: target.context });
            return;
          }
          query.invalidate();
          if (canRefreshResourceQuery(queryClient, query, target.context)) {
            startedAt.set(query, clock.now());
            await read(query, true);
          }
        }),
      );
      await Promise.all(reads);
    },
  };
};

const schedulers = new WeakMap<QueryClient, RealtimeRefreshScheduler>();
export const getRealtimeRefreshScheduler = (queryClient: QueryClient) => {
  const existing = schedulers.get(queryClient);
  if (existing) {
    return existing;
  }
  const scheduler = createRealtimeRefreshScheduler(queryClient);
  schedulers.set(queryClient, scheduler);
  return scheduler;
};
