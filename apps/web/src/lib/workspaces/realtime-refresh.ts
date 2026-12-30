import { hashKey, matchQuery, notifyManager } from "@tanstack/react-query";
import type {
  Mutation,
  MutationCache,
  MutationCacheNotifyEvent,
  Query,
  QueryCacheNotifyEvent,
  QueryClient,
  QueryFilters,
  QueryKey,
} from "@tanstack/react-query";

import {
  captureSessionQueryOwner,
  isObservedSessionQueryOwner,
} from "@/lib/account/auth-query-owner";
import { isPageHeld } from "@/lib/account/page-document";
import { getAnalytics } from "@/lib/analytics/provider";
import { sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import { LIVE_REFRESH_INTERVAL_MS } from "@/lib/workspaces/live-refresh-interval";
import {
  canInvalidateResourceQuery,
  canRefreshResourceQuery,
  isIdentityOwnedResourceQuery,
  isResourceQueryAwaitingAuthority,
} from "@/lib/workspaces/resource-query-identity";
import type {
  ResourceQueryOwner,
  ResourceRefreshContext,
} from "@/lib/workspaces/resource-query-identity";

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
 * How long a refresh waits for the saves its query shows ahead: as long as a
 * request may take. A save without an answer by then no longer hides what the
 * server has. If that save is refused later, its own step back shows for a
 * moment, until the read that follows it answers.
 */
export const SHOWN_AHEAD_LIMIT_MS = 30_000;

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
  /** When it stops waiting for the saves its query shows ahead. */
  heldUntil: number | undefined;
};

/** A cache event, with its query typed as the cache itself hands queries out. */
type QueryEvent = QueryCacheNotifyEvent & { query: Query };
type MutationEvent = MutationCacheNotifyEvent & { mutation?: Mutation };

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

/** A save under way, as it was when it was sent. */
type SentSave = {
  /**
   * The queries it shows its outcome in. A pending save takes the options of
   * its component's next render, which may be about another list.
   */
  targets: readonly QueryFilters[];
  owner: ResourceQueryOwner;
  /**
   * The reads that were under way when the server answered, so they may lack
   * what this save stored; undefined until it answers. The steps of the
   * component that saved are still to come then.
   */
  readsAtAnswer: ReadonlyMap<Query, Promise<unknown>> | undefined;
  /** The queries that were read without waiting for it any longer. */
  passed: WeakSet<Query>;
  /**
   * The queries whose value may lack what this save stored: it was read by a
   * request that began before the answer, or a page read put back the pages
   * from before the save.
   */
  readEarly: WeakSet<Query>;
};

/**
 * What a query shows once a save that names it ended.
 * - `confirmed`: what the server has.
 * - `being-read`: something the server may not have, until the read under way
 *   answers.
 * - `unconfirmed`: something the server may not have, and no read under way
 *   will tell.
 */
type ShownAfterSave = "confirmed" | "being-read" | "unconfirmed";

type EndedSave = { owner: ResourceQueryOwner; shown: ShownAfterSave };

type AnswerFollower = (save: object) => void;

const answerFollowers = new WeakMap<MutationCache, Set<AnswerFollower>>();

/**
 * Calls back when the server answered a save, before any step of the component
 * that saved: the cache's own callbacks run first. They are replaced once for
 * a cache, however many follow it.
 */
const followAnswers = (
  mutationCache: MutationCache,
  follower: AnswerFollower,
) => {
  const known = answerFollowers.get(mutationCache);
  if (known !== undefined) {
    known.add(follower);
    return;
  }
  const followers = new Set([follower]);
  answerFollowers.set(mutationCache, followers);
  const tell = (save: object) => {
    for (const follow of followers) {
      follow(save);
    }
  };
  const { config } = mutationCache;
  mutationCache.config = {
    ...config,
    onSuccess: (...answer) => {
      tell(answer[3]);
      return config.onSuccess?.(...answer);
    },
    onError: (...answer) => {
      tell(answer[3]);
      return config.onError?.(...answer);
    },
  };
};

/** Its last read asked for one more page, which leaves the others as is. */
const isPageRead = ({ state }: Query) =>
  state.fetchMeta?.fetchMore !== undefined;

/**
 * Knows which queries show a save the server has not answered yet, and tells
 * of each when the save ends: answered, or taken out of the cache.
 */
const followSaves = (
  queryClient: QueryClient,
  onEnded: (query: Query, save: EndedSave) => void,
) => {
  const mutationCache = queryClient.getMutationCache();
  const queryCache = queryClient.getQueryCache();
  const sent = new WeakMap<object, SentSave>();
  /** The queries whose value was last written here, not read. */
  const writtenHere = new WeakSet<Query>();
  /**
   * The queries written here while they read one more page. That read adds its
   * page to the ones it began with, which undoes the write.
   */
  const writtenUnderPage = new WeakSet<Query>();
  const showsIn = ({ targets }: SentSave, query: Query) =>
    targets.some((filters) => matchQuery(filters, query));
  const note = (save: Mutation) => {
    const targets = save.options.meta?.showsAhead;
    if (targets !== undefined && targets.length > 0) {
      sent.set(save, {
        targets,
        owner: captureSessionQueryOwner(queryClient),
        readsAtAnswer: undefined,
        passed: new WeakSet(),
        readEarly: new WeakSet(),
      });
    }
  };
  /** The saves under way that name the query. */
  const underWay = (query: Query) =>
    mutationCache.getAll().flatMap((save) => {
      const known =
        save.state.status === "pending" ? sent.get(save) : undefined;
      return known !== undefined && showsIn(known, query) ? [known] : [];
    });
  /** The saves under way that the query still waits for. */
  const shownIn = (query: Query) =>
    underWay(query).filter(({ passed }) => !passed.has(query));
  followAnswers(mutationCache, (save) => {
    const known = sent.get(save);
    if (known === undefined) {
      return;
    }
    const reads = new Map<Query, Promise<unknown>>();
    for (const query of queryCache.getAll()) {
      if (query.promise !== undefined && showsIn(known, query)) {
        reads.set(query, query.promise);
      }
    }
    known.readsAtAnswer = reads;
  });
  /** The read under way, or landing now, began after the server answered. */
  const isReadAfter = ({ readsAtAnswer }: SentSave, query: Query) =>
    readsAtAnswer !== undefined && readsAtAnswer.get(query) !== query.promise;
  const end = (save: Mutation) => {
    const known = sent.get(save);
    if (known === undefined) {
      return;
    }
    sent.delete(save);
    const isSaved = save.state.status === "success";
    const shownBy = (query: Query): ShownAfterSave => {
      const isDoubtful =
        known.readEarly.has(query) || (!isSaved && writtenHere.has(query));
      if (query.state.fetchStatus !== "fetching") {
        return isDoubtful ? "unconfirmed" : "confirmed";
      }
      if (isPageRead(query)) {
        return isDoubtful || writtenUnderPage.has(query)
          ? "unconfirmed"
          : "confirmed";
      }
      if (!isReadAfter(known, query)) {
        return "unconfirmed";
      }
      return isDoubtful ? "being-read" : "confirmed";
    };
    for (const query of queryCache.getAll()) {
      if (showsIn(known, query)) {
        onEnded(query, { owner: known.owner, shown: shownBy(query) });
      }
    }
  };
  for (const save of mutationCache.getAll()) {
    if (save.state.status === "pending") {
      note(save);
    }
  }
  queryCache.subscribe((event: QueryEvent) => {
    if (event.type !== "updated") {
      return;
    }
    const { action, query } = event;
    if (action.type === "fetch") {
      writtenUnderPage.delete(query);
      return;
    }
    if (action.type !== "success") {
      return;
    }
    if (action.manual === true) {
      writtenHere.add(query);
      if (query.state.fetchStatus !== "idle" && isPageRead(query)) {
        writtenUnderPage.add(query);
      }
      return;
    }
    if (isPageRead(query)) {
      if (writtenUnderPage.delete(query)) {
        for (const save of underWay(query)) {
          save.readEarly.add(query);
        }
      }
      return;
    }
    writtenHere.delete(query);
    for (const save of underWay(query)) {
      if (isReadAfter(save, query)) {
        save.readEarly.delete(query);
      } else {
        save.readEarly.add(query);
      }
    }
  });
  mutationCache.subscribe(({ type, mutation }: MutationEvent) => {
    if (type === "added") {
      note(mutation);
      return;
    }
    if (
      mutation !== undefined &&
      (type === "removed" ||
        (type === "updated" && mutation.state.status !== "pending"))
    ) {
      end(mutation);
    }
  });
  return {
    isShownAhead: (query: Query) => shownIn(query).length > 0,
    /** Stops waiting for the saves the query shows. */
    pass: (query: Query) => {
      for (const { passed } of shownIn(query)) {
        passed.add(query);
      }
    },
  };
};

/** Which queries a refresh reaches, and whether its owner still asks. */
const createRefreshReach = (queryClient: QueryClient) => {
  const queryCache = queryClient.getQueryCache();
  const isOwned = ({ owner }: ResourceRefreshContext) =>
    owner === undefined || isObservedSessionQueryOwner(queryClient, owner);
  const reportMissingOwner = createMissingOwnerReport();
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
  return { isOwned, matching };
};

/** Reads one query again, if a screen shows it. */
const createActiveRead =
  (queryClient: QueryClient) =>
  async (query: Query, cancelRefetch: boolean) => {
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

/**
 * Refreshes each query once at a time and at most once an interval, however
 * many events name it and by whichever key.
 */
export const createRealtimeRefreshScheduler = (
  queryClient: QueryClient,
  clock: RefreshClock = browserClock,
): RealtimeRefreshScheduler => {
  const queryCache = queryClient.getQueryCache();
  const waiting = new Map<Query, WaitingRefresh>();
  const startedAt = new WeakMap<Query, number>();

  const drop = (query: Query) => {
    waiting.get(query)?.cancelTimer?.();
    waiting.delete(query);
  };
  const { isOwned, matching } = createRefreshReach(queryClient);
  const read = createActiveRead(queryClient);
  const advanceIn = (
    query: Query,
    refresh: WaitingRefresh,
    delayMs: number,
  ) => {
    refresh.cancelTimer = clock.schedule(() => {
      refresh.cancelTimer = undefined;
      advance(query, refresh);
    }, delayMs);
    // Stale meanwhile, so a page opened now does not take it for current.
    query.invalidate();
  };
  /** Starts a waiting refresh unless something still holds it back. */
  const advance = (query: Query, refresh: WaitingRefresh) => {
    const { context, prepare } = refresh;
    if (!isOwned(context)) {
      drop(query);
      return;
    }
    if (isPageHeld()) {
      // The document owner refreshes active queries when this firm reopens.
      // Leave no timer behind to send the same read a second time.
      drop(query);
      prepare?.();
      query.invalidate();
      return;
    }
    if (isResourceQueryAwaitingAuthority(queryClient, query, context)) {
      query.invalidate();
      return;
    }
    if (query.state.fetchStatus === "fetching") {
      return;
    }
    refresh.cancelTimer?.();
    refresh.cancelTimer = undefined;
    const now = clock.now();
    if (saves.isShownAhead(query)) {
      // The server would still answer with the value from before the save.
      refresh.heldUntil ??= now + SHOWN_AHEAD_LIMIT_MS;
      if (now < refresh.heldUntil) {
        advanceIn(query, refresh, refresh.heldUntil - now);
        return;
      }
      saves.pass(query);
    } else {
      refresh.heldUntil = undefined;
    }
    const started = query.isActive() ? startedAt.get(query) : undefined;
    const rest =
      started === undefined
        ? 0
        : Math.ceil(started + LIVE_REFRESH_INTERVAL_MS - now);
    if (rest > 0) {
      advanceIn(query, refresh, rest);
      return;
    }
    drop(query);
    if (!canRefreshResourceQuery(queryClient, query, context)) {
      query.invalidate();
      return;
    }
    startedAt.set(query, now);
    prepare?.();
    query.invalidate();
    detached(read(query, false), "realtime-refresh.refresh");
  };
  const wait = (
    query: Query,
    {
      prepare,
      context,
      covered = false,
    }: Pick<WaitingRefresh, "prepare" | "context"> &
      Partial<Pick<WaitingRefresh, "covered">>,
  ) => {
    const previous = waiting.get(query);
    previous?.cancelTimer?.();
    const refresh = {
      prepare: prepare ?? previous?.prepare,
      context,
      covered,
      cancelTimer: undefined,
      heldUntil: previous?.heldUntil,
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
    if (event.type === "observerResultsUpdated") {
      // Tells that an update follows, not yet which.
      return;
    }
    if (event.type === "updated" && event.action.type === "fetch") {
      // Reading one more page leaves the others as they were.
      refresh.covered = !isPageRead(query);
      if (refresh.covered) {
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
    if (query.state.fetchStatus === "idle") {
      // The read that covered it was cancelled or failed.
      refresh.covered = false;
    }
    advance(query, refresh);
  };
  // A waiting refresh waits for its own query or for the session that owns
  // it; no other cache event can release it.
  const sessionHash = hashKey(sessionOptions.queryKey);
  queryCache.subscribe((event: QueryEvent) => {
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
  const saves = followSaves(queryClient, (query, { owner, shown }) => {
    const refresh = waiting.get(query);
    if (refresh !== undefined) {
      if (shown === "unconfirmed") {
        refresh.covered = false;
      }
      advance(query, refresh);
      return;
    }
    const context = { owner, match: "exact" as const, query };
    if (
      shown !== "confirmed" &&
      isOwned(context) &&
      canInvalidateResourceQuery(queryClient, query, context)
    ) {
      wait(query, {
        prepare: undefined,
        context,
        covered: shown === "being-read",
      });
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
          // After a reconnect a save may still be on its way, and a read now
          // would answer with the value from before it.
          if (
            isPageHeld() ||
            isResourceQueryAwaitingAuthority(
              queryClient,
              query,
              target.context,
            ) ||
            saves.isShownAhead(query)
          ) {
            wait(query, { prepare: undefined, context: target.context });
            return;
          }
          drop(query);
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
