import {
  CancelledError,
  defaultShouldDehydrateQuery,
  InfiniteQueryObserver,
  matchQuery,
  MutationCache,
  onlineManager,
  QueryCache,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import type {
  FetchStatus,
  InfiniteData,
  InfiniteQueryExecuteOptions,
  Query,
  QueryExecuteOptions,
  QueryKey,
} from "@tanstack/react-query";
import { isTaggedError, Result, TaggedError } from "better-result";

import { PUBLIC_COUNTRY_UNAVAILABLE_CODE } from "@stll/api-contract/public-country-capability";
import { sleep } from "@stll/concurrency/sleep";

import { reportActionFailure } from "@/lib/analytics/action-failure";
import { STALE_TIME } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import {
  APIError,
  apiRetryDelayMs,
  isCancellation,
  serverApiRetryDelayMs,
  shouldRetryAPIRequest,
  toAPIError,
} from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import { notifySessionExpired } from "@/lib/errors/session-expired";
import { noteWithdrawnAnswer } from "@/lib/errors/use-visible-data";
import {
  reportsOwnFailure,
  reportUserVisibleError,
} from "@/lib/errors/user-toast";
import { endReadsWithRequest } from "@/ssr-read-lifetime";

/**
 * Typed input shape for query option factories.
 *
 * - **`TKey`**: fields that go into `queryKey` (cache identity).
 * - **`TContext`**: runtime deps for `queryFn` (not in cache key).
 *
 * When `TContext` is omitted the type flattens to just `TKey`
 * (no `key`/`context` wrapper needed).
 */
export type QueryOptionsInput<
  TKey extends Record<string, unknown>,
  TContext extends Record<string, unknown> | undefined = undefined,
> = TContext extends undefined ? TKey : { key: TKey; context: TContext };

const CRITICAL_QUERY_TIMEOUT_MS = 10_000;
export const ROUTE_QUERY_STALE_TIME_MS = STALE_TIME.FIVE.MINUTES;

export class CriticalQueryTimeoutError extends TaggedError(
  "CriticalQueryTimeoutError",
)<{
  message: string;
  queryKey: QueryKey;
  timeoutMs: number;
}> {}

type EnsureCriticalQueryDataConfig = {
  timeoutMs?: number;
};

type QueryReadObserver = {
  subscribe: (listener: () => void) => () => void;
  getCurrentQuery: () => {
    promise: Promise<unknown> | undefined;
    state: { fetchStatus: FetchStatus };
  };
};

/** A route still owns the flight when the component that started it leaves. */
const withQueryReadObserver = async <TData>(
  observer: QueryReadObserver,
  read: () => Promise<TData>,
): Promise<TData> => {
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    return await read();
  } finally {
    const query = observer.getCurrentQuery();
    // A cache hit can return while a background refresh still owns the flight.
    // Releasing its last observer here would cancel that unrelated read.
    if (query.state.fetchStatus === "fetching" && query.promise !== undefined) {
      detached(
        Promise.allSettled([query.promise.finally(unsubscribe)]),
        "react-query.release-read-observer",
      );
    } else {
      unsubscribe();
    }
  }
};

/**
 * Keeps a read its page shows in the cache, and under way, until released,
 * also when the page shows another one meanwhile: a read nobody observes is
 * cancelled. It starts no read of its own.
 */
export const holdQueryRead = <
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  options: QueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryFnData,
    TQueryKey
  >,
  queryClient: QueryClient,
): (() => void) =>
  new QueryObserver(queryClient, { ...options, enabled: false }).subscribe(
    () => undefined,
  );

const formatQueryKey = (queryKey: QueryKey): string => {
  try {
    return JSON.stringify(queryKey);
  } catch {
    return "[unserializable query key]";
  }
};

const withCriticalQueryTimeout = async <TData>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  operation: () => Promise<TData>,
  config: EnsureCriticalQueryDataConfig = {},
): Promise<TData> => {
  const timeoutMs = config.timeoutMs ?? CRITICAL_QUERY_TIMEOUT_MS;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          const timeoutError = new CriticalQueryTimeoutError({
            message: `Critical query timed out after ${timeoutMs}ms: ${formatQueryKey(queryKey)}`,
            queryKey,
            timeoutMs,
          });
          const query = queryClient
            .getQueryCache()
            .find({ exact: true, queryKey });
          detached(
            queryClient
              .cancelQueries({ exact: true, queryKey }, { revert: false })
              .then(() => {
                if (
                  query?.state.fetchStatus !== "idle" ||
                  !(query.state.error instanceof CancelledError)
                ) {
                  return undefined;
                }
                // The deadline is a read failure; the cancellation only stops its
                // transport. Mounted readers need the real failure to offer retry.
                query.setState({
                  error: timeoutError,
                  fetchFailureReason: timeoutError,
                });
                return undefined;
              }),
            "react-query.cancel-queries",
          );
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
};

export const prefetchNonCriticalQuery = async <
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  queryClient: QueryClient,
  options: QueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryFnData,
    TQueryKey
  >,
  onError: (error: unknown) => void,
) => {
  const result = await Result.tryPromise({
    try: async () => await queryClient.query(options),
    catch: (cause) => cause,
  });
  if (Result.isError(result)) {
    onError(result.error);
  }
};

export const prefetchNonCriticalInfiniteQuery = async <
  TQueryFnData,
  TError = Error,
  TPageParam = unknown,
  TData = InfiniteData<TQueryFnData, TPageParam>,
  TQueryKey extends QueryKey = QueryKey,
>(
  queryClient: QueryClient,
  options: InfiniteQueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryKey,
    TPageParam
  >,
  onError: (error: unknown) => void,
) => {
  const result = await Result.tryPromise({
    try: async () => await queryClient.infiniteQuery(options),
    catch: (cause) => cause,
  });
  if (Result.isError(result)) {
    onError(result.error);
  }
};

type RouteFreshenableQueryOptions = {
  staleTime?: unknown;
};

export const routeQueryOptions = <TOptions extends object>(
  options: TOptions & RouteFreshenableQueryOptions,
) => {
  const { staleTime } = options;
  if (
    typeof staleTime === "number" ||
    typeof staleTime === "function" ||
    staleTime === "static"
  ) {
    return options;
  }
  return { ...options, staleTime: ROUTE_QUERY_STALE_TIME_MS };
};

export const ensureRouteQueryData = async <
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  queryClient: QueryClient,
  options: QueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryFnData,
    TQueryKey
  >,
  config: EnsureCriticalQueryDataConfig = {},
): Promise<TData> =>
  await withCriticalQueryTimeout(
    queryClient,
    options.queryKey,
    async () =>
      await withQueryReadObserver(
        new QueryObserver(queryClient, {
          ...routeQueryOptions(options),
          enabled: false,
        }),
        async () => await queryClient.query(routeQueryOptions(options)),
      ),
    config,
  );

export const fetchRouteQuery = async <
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  queryClient: QueryClient,
  options: QueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryFnData,
    TQueryKey
  >,
): Promise<TData> =>
  await withQueryReadObserver(
    new QueryObserver(queryClient, {
      ...routeQueryOptions(options),
      enabled: false,
    }),
    async () => await queryClient.query(routeQueryOptions(options)),
  );

export const prefetchRouteQuery = async <
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  queryClient: QueryClient,
  options: QueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryFnData,
    TQueryKey
  >,
  onError: (error: unknown) => void,
) => {
  await prefetchNonCriticalQuery(
    queryClient,
    routeQueryOptions(options),
    onError,
  );
};

/** How long a page waits for its later parts before it is drawn without them. */
const PAGE_PARTS_WAIT_MS = 1500;

/**
 * Lets the parts of a page that would push others around arrive with it. The
 * page can be drawn without them, so a slow read holds it only this long and
 * a failed one not at all: it goes on in the cache, and the part shows its own
 * loading or error state.
 */
export const settlePageParts = async (
  read: () => Promise<unknown>,
  onError: (error: unknown) => void,
): Promise<void> => {
  const drawn = new AbortController();
  const attempt = async (run: () => Promise<unknown>) =>
    await Result.tryPromise({ try: run, catch: (cause) => cause });
  await Promise.race([
    attempt(read).then((result) => {
      if (Result.isError(result)) {
        onError(result.error);
      }
      return undefined;
    }),
    // The parts' arrival ends the wait early, which is no failure.
    attempt(async () => await sleep(PAGE_PARTS_WAIT_MS, drawn)).then(
      Result.isOk,
    ),
  ]);
  drawn.abort();
};

/**
 * Asks for a page's later parts together with what it cannot do without, and
 * gives them `settlePageParts`' time once that is here: replies that come one
 * by one leave the parts their turn, and a part that hangs or fails never
 * keeps the page closed.
 */
export const readPageWithParts = async ({
  onPartsError,
  page,
  parts,
}: {
  onPartsError: (error: unknown) => void;
  page: () => Promise<unknown>;
  parts: () => Promise<unknown>;
}): Promise<void> => {
  const reading = Result.tryPromise({ try: parts, catch: (cause) => cause });
  await page();
  await settlePageParts(async () => {
    const read = await reading;
    if (Result.isError(read)) {
      onPartsError(read.error);
    }
  }, onPartsError);
};

/** `prefetchRouteQuery` for a list read page by page. */
export const prefetchRouteInfiniteQuery = async <
  TQueryFnData,
  TError = Error,
  TPageParam = unknown,
  TData = InfiniteData<TQueryFnData, TPageParam>,
  TQueryKey extends QueryKey = QueryKey,
>(
  queryClient: QueryClient,
  options: InfiniteQueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryKey,
    TPageParam
  >,
  onError: (error: unknown) => void,
) => {
  await prefetchNonCriticalInfiniteQuery(
    queryClient,
    routeQueryOptions(options),
    onError,
  );
};

export const ensureRouteInfiniteQueryData = async <
  TQueryFnData,
  TError = Error,
  TPageParam = unknown,
  TData = InfiniteData<TQueryFnData, TPageParam>,
  TQueryKey extends QueryKey = QueryKey,
>(
  queryClient: QueryClient,
  options: InfiniteQueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryKey,
    TPageParam
  >,
  config: EnsureCriticalQueryDataConfig = {},
) =>
  await withCriticalQueryTimeout(
    queryClient,
    options.queryKey,
    async () =>
      await withQueryReadObserver(
        new InfiniteQueryObserver(queryClient, {
          ...routeQueryOptions(options),
          enabled: false,
        }),
        async () => await queryClient.infiniteQuery(routeQueryOptions(options)),
      ),
    config,
  );

/**
 * Which queries a server render hands to the browser: only reads that
 * succeeded, TanStack's own default. The router integration offers a query
 * again each time it changes, so a read that settles while the page is still
 * streaming reaches the browser with its data.
 *
 * A pending read is left behind. Its in-flight promise would travel with it,
 * and the server can still cancel that read after the payload left (a loader
 * deadline, or the render teardown clearing the cache), so the browser would
 * resume a promise that rejects with `Error("redacted")`. The browser reads
 * the query itself instead.
 *
 * A failed read is left behind too: the SSR payload rebuilds every error as a
 * plain `Error`, so the browser would hold a failure it can no longer classify
 * (an outage reads as a crash). The loader already turned the failure into
 * route state, and the browser reads the query again on its own, with typed
 * errors.
 */
export const shouldDehydrateServerQuery = (query: Query): boolean =>
  defaultShouldDehydrateQuery(query);

// Cache callbacks run once after retries, including when a view handles its
// own error state. Never include a query key or mutation variables in reports.
const handleCacheError = (error: unknown, feature: "query" | "mutation") => {
  if (
    typeof window === "undefined" ||
    error instanceof CancelledError ||
    isCancellation(error) ||
    notifySessionExpired(error) ||
    actionAdmissionOutcome(error) !== undefined
  ) {
    return;
  }
  if (APIError.is(error) || AuthClientError.is(error)) {
    if (
      (error.status >= 400 && error.status < 500) ||
      error.code === PUBLIC_COUNTRY_UNAVAILABLE_CODE
    ) {
      return;
    }
  } else if (isTaggedError(error)) {
    // The disabled corpus is an expected refusal. Other tagged errors include
    // operational failures, whose payloads (including query keys) stay local.
    if (error._tag !== "PublicLawUnavailableError") {
      reportActionFailure(feature);
    }
    return;
  }
  reportUserVisibleError(error, feature, undefined);
};

/**
 * The app's query cache, with the defaults every read shares. On the server
 * each client serves one request, and its reads end with that request.
 */
export const createAppQueryClient = () => {
  const queryClient = new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _variables, _onMutateResult, mutation) => {
        if (reportsOwnFailure(mutation.meta)) {
          notifySessionExpired(error);
          return;
        }
        handleCacheError(error, "mutation");
      },
    }),
    queryCache: new QueryCache({
      onError: (error, query) => {
        noteWithdrawnAnswer(error, query);
        handleCacheError(error, "query");
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: STALE_TIME.FIVE.MINUTES,
        // Route loaders fetch without retries unless a default says
        // otherwise, so one transient refusal (429, 5xx, a dropped
        // connection) would reach the route's error page. Mutations keep
        // TanStack's no-retry default: a write is never replayed silently.
        retry: shouldRetryAPIRequest,
        retryDelay:
          typeof window === "undefined"
            ? serverApiRetryDelayMs
            : apiRetryDelayMs,
      },
      mutations: {
        // Offline a write fails at once and says so. TanStack's default holds
        // it back, with its form locked, and sends it unseen later.
        networkMode: "always",
      },
    },
  });
  endReadsWithRequest(queryClient);
  return queryClient;
};

/**
 * Reads through the query cache for somebody waiting on the answer. Without a
 * connection the cache holds the read back and says nothing, so this fails at
 * once, as the request itself would. The read stays in the cache and arrives
 * once the connection is back.
 */
export const readUnlessOffline = async <T>(
  read: () => Promise<T>,
): Promise<T> => {
  const offline = Promise.withResolvers<never>();
  const failWhenOffline = () => {
    if (!onlineManager.isOnline()) {
      offline.reject(toAPIError({ kind: "network", status: 0, value: null }));
    }
  };
  const unsubscribe = onlineManager.subscribe(failWhenOffline);
  try {
    const answer = read();
    failWhenOffline();
    // The lost connection first: a refetch that is held back resolves at once.
    return await Promise.race([offline.promise, answer]);
  } finally {
    unsubscribe();
  }
};

type SubscribeQueryCacheKeyOptions = {
  queryClient: QueryClient;
  queryKey: QueryKey;
  onStoreChange: () => void;
  exact?: boolean;
};

/**
 * Subscribe a `useSyncExternalStore` listener to TanStack Query cache events
 * matching `queryKey`, ignoring unrelated queries in the shared cache.
 */
export const subscribeQueryCacheKey = ({
  queryClient,
  queryKey,
  onStoreChange,
  exact = false,
}: SubscribeQueryCacheKeyOptions): (() => void) =>
  queryClient.getQueryCache().subscribe((event) => {
    if (matchQuery({ queryKey, exact }, event.query)) {
      onStoreChange();
    }
  });
