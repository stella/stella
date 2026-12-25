import { hashKey, matchQuery } from "@tanstack/react-query";
import type {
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
  resourceRefreshIdentity,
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

type PendingRefresh = {
  queryKey: QueryKey;
  prepare: (() => void) | undefined;
  context: ResourceRefreshContext;
};

/**
 * A burst of live events (an import, an extraction) reads a query again at
 * most this often. The first event refreshes at once and the last always does.
 */
export const LIVE_REFRESH_INTERVAL_MS = 1000;

type RefreshClock = {
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => void;
};

const browserClock: RefreshClock = {
  now: () => performance.now(),
  schedule: (callback, delayMs) => {
    setTimeout(callback, delayMs);
  },
};

type RefreshTarget = Pick<PendingRefresh, "queryKey" | "context">;

/** When each key was last refreshed, and which of them a timer waits for. */
const createRefreshIntervals = (clock: RefreshClock) => {
  const startedAt = new WeakMap<object, Map<string, number>>();
  const waking = new WeakMap<object, Set<string>>();
  return {
    start: ({ queryKey, context }: RefreshTarget) => {
      const identity = resourceRefreshIdentity(context);
      const started = startedAt.get(identity) ?? new Map<string, number>();
      startedAt.set(identity, started.set(hashKey(queryKey), clock.now()));
    },
    /** Whether the key's interval still runs; `wake` follows once it is over. */
    holds: (
      { queryKey, context }: RefreshTarget,
      wake: (identity: object, key: string) => void,
    ) => {
      const identity = resourceRefreshIdentity(context);
      const key = hashKey(queryKey);
      const started = startedAt.get(identity)?.get(key);
      if (started === undefined) {
        return false;
      }
      const left = started + LIVE_REFRESH_INTERVAL_MS - clock.now();
      if (left <= 0) {
        return false;
      }
      const keys = waking.get(identity) ?? new Set<string>();
      if (!keys.has(key)) {
        waking.set(identity, keys.add(key));
        clock.schedule(() => {
          keys.delete(key);
          wake(identity, key);
        }, left);
      }
      return true;
    },
  };
};

/**
 * A query that belongs to a person or an organization is refreshed only by
 * its own identity, for the owner who asked (`canInvalidateResourceQuery`).
 * A key alone names it without that identity, so every such query the key
 * covers becomes a refresh of its own; the key keeps the rest.
 */
const placeRefreshes = (
  queryClient: QueryClient,
  refresh: PendingRefresh,
  reportMissingOwner: () => void,
): PendingRefresh[] => {
  const { queryKey, prepare, context } = refresh;
  if (context.query !== undefined) {
    return [refresh];
  }
  const owned = queryClient
    .getQueryCache()
    .findAll({ queryKey, exact: context.match === "exact" })
    .filter(isIdentityOwnedResourceQuery);
  if (owned.length > 0 && context.owner === undefined) {
    reportMissingOwner();
  }
  return [
    refresh,
    ...owned.map((query) => ({
      queryKey: query.queryKey,
      prepare,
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

/** Single-flight refreshes retain the subscription and Query that queued them. */
export const createRealtimeRefreshScheduler = (
  queryClient: QueryClient,
  clock: RefreshClock = browserClock,
): RealtimeRefreshScheduler => {
  const pending = new Map<object, Map<string, PendingRefresh>>();
  const intervals = createRefreshIntervals(clock);
  const queryCache = queryClient.getQueryCache();
  const isCurrent = ({ context }: PendingRefresh) =>
    (context.owner === undefined ||
      isObservedSessionQueryOwner(queryClient, context.owner)) &&
    (context.query === undefined ||
      queryCache.get(context.query.queryHash) === context.query);
  const isFetching = ({ queryKey, context }: PendingRefresh) => {
    if (context.match === "exact" && context.query !== undefined) {
      const exactQuery = queryCache.get(context.query.queryHash);
      return (
        exactQuery !== undefined &&
        canRefreshResourceQuery(queryClient, exactQuery, context) &&
        exactQuery.state.fetchStatus === "fetching"
      );
    }
    return queryCache
      .findAll({ queryKey, exact: context.match === "exact" })
      .some(
        (query) =>
          canRefreshResourceQuery(queryClient, query, context) &&
          query.state.fetchStatus === "fetching",
      );
  };
  const retain = (refresh: PendingRefresh) => {
    const identity = resourceRefreshIdentity(refresh.context);
    const entries = pending.get(identity) ?? new Map<string, PendingRefresh>();
    entries.set(hashKey(refresh.queryKey), refresh);
    pending.set(identity, entries);
  };
  const awaitsAuthority = ({ queryKey, context }: PendingRefresh) => {
    if (context.match === "exact" && context.query !== undefined) {
      const exactQuery = queryCache.get(context.query.queryHash);
      return (
        exactQuery !== undefined &&
        isResourceQueryAwaitingAuthority(queryClient, exactQuery, context)
      );
    }
    return queryCache
      .findAll({ queryKey, exact: context.match === "exact" })
      .some((query) =>
        isResourceQueryAwaitingAuthority(queryClient, query, context),
      );
  };
  const markStale = async ({ queryKey, context }: PendingRefresh) => {
    await queryClient.invalidateQueries({
      queryKey,
      exact: context.match === "exact",
      predicate: (query) =>
        canInvalidateResourceQuery(queryClient, query, context),
      refetchType: "none",
    });
  };
  const invalidate = async (
    refresh: PendingRefresh,
    cancelRefetch: boolean,
  ) => {
    const { queryKey, context } = refresh;
    if (!isCurrent({ queryKey, context, prepare: undefined })) {
      return;
    }
    if (
      context.query === undefined ||
      !isIdentityOwnedResourceQuery(context.query)
    ) {
      // Keep the established synchronous idle-start behavior for legacy readers.
      await queryClient.invalidateQueries(
        {
          queryKey,
          exact: context.match === "exact",
          predicate: (query) =>
            canRefreshResourceQuery(queryClient, query, context),
        },
        { cancelRefetch },
      );
      return;
    }
    await markStale(refresh);
    if (!isCurrent(refresh)) {
      return;
    }
    // Session authority may have changed during the awaited stale marking.
    if (awaitsAuthority(refresh)) {
      retain(refresh);
      return;
    }
    await queryClient.refetchQueries(
      {
        queryKey,
        exact: context.match === "exact",
        type: "active",
        predicate: (query) =>
          canRefreshResourceQuery(queryClient, query, context),
      },
      { cancelRefetch },
    );
  };
  const startRefresh = (refresh: PendingRefresh) => {
    if (!isCurrent(refresh)) {
      return;
    }
    intervals.start(refresh);
    if (
      queryCache
        .findAll({
          queryKey: refresh.queryKey,
          exact: refresh.context.match === "exact",
        })
        .some((query) =>
          canRefreshResourceQuery(queryClient, query, refresh.context),
        )
    ) {
      refresh.prepare?.();
    }
    detached(invalidate(refresh, false), "realtime-refresh.invalidate");
  };
  const releasePending = (identity: object, key: string) => {
    const refresh = pending.get(identity)?.get(key);
    if (refresh !== undefined) {
      release(refresh);
    }
  };
  /** Starts a retained refresh unless something still holds it back. */
  const release = (refresh: PendingRefresh) => {
    const current = isCurrent(refresh);
    if (current && (awaitsAuthority(refresh) || isFetching(refresh))) {
      return;
    }
    if (current && intervals.holds(refresh, releasePending)) {
      return;
    }
    const identity = resourceRefreshIdentity(refresh.context);
    const entries = pending.get(identity);
    entries?.delete(hashKey(refresh.queryKey));
    if (entries?.size === 0) {
      pending.delete(identity);
    }
    if (current) {
      startRefresh(refresh);
    }
  };
  // A retained refresh waits for its own queries to settle or for the session
  // that owns them to be confirmed; no other cache event can release it.
  const sessionHash = hashKey(sessionOptions.queryKey);
  const mayRelease = (
    { queryKey, context }: PendingRefresh,
    { query }: QueryCacheNotifyEvent,
  ) =>
    query.queryHash === sessionHash ||
    query === context.query ||
    matchQuery({ queryKey, exact: context.match === "exact" }, query);
  queryCache.subscribe((event) => {
    for (const entries of pending.values()) {
      for (const refresh of entries.values()) {
        if (mayRelease(refresh, event)) {
          release(refresh);
        }
      }
    }
  });
  const reportMissingOwner = createMissingOwnerReport();
  const request = (refresh: PendingRefresh) => {
    if (!isCurrent(refresh)) {
      return;
    }
    if (awaitsAuthority(refresh)) {
      // Retain before invalidate emits synchronous cache notifications.
      retain(refresh);
      detached(markStale(refresh), "realtime-refresh.mark-stale");
      return;
    }
    if (isFetching(refresh)) {
      retain(refresh);
      return;
    }
    if (intervals.holds(refresh, releasePending)) {
      // Stale at once, so a screen opened meanwhile does not show it.
      retain(refresh);
      detached(markStale(refresh), "realtime-refresh.mark-stale");
      return;
    }
    startRefresh(refresh);
  };
  return {
    refresh: (queryKey, prepare, context = {}) => {
      for (const refresh of placeRefreshes(
        queryClient,
        { queryKey, prepare, context: { ...context } },
        reportMissingOwner,
      )) {
        request(refresh);
      }
    },
    invalidateImmediately: async (queryKey, context = {}) => {
      await Promise.all(
        placeRefreshes(
          queryClient,
          { queryKey, context: { ...context }, prepare: undefined },
          reportMissingOwner,
        ).map(async (refresh) => await invalidate(refresh, true)),
      );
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
