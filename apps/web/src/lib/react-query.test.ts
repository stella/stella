import {
  InfiniteQueryObserver,
  infiniteQueryOptions,
  onlineManager,
  QueryClient,
  QueryObserver,
  queryOptions,
} from "@tanstack/react-query";
import type { QueryFunctionContext } from "@tanstack/react-query";
import { afterEach, describe, expect, jest, mock, test } from "bun:test";

import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { rejectionOf } from "@stll/property-testing/rejection";

import { queryView } from "@/lib/query-view.logic";
import {
  CriticalQueryTimeoutError,
  ensureRouteInfiniteQueryData,
  ensureRouteQueryData,
  fetchRouteQuery,
  prefetchNonCriticalInfiniteQuery,
  prefetchNonCriticalQuery,
  prefetchRouteInfiniteQuery,
  readUnlessOffline,
  ROUTE_QUERY_STALE_TIME_MS,
  routeQueryOptions,
  settlePageParts,
  subscribeQueryCacheKey,
} from "@/lib/react-query";
import { workspacesKeys } from "@/lib/workspaces/queries.logic";

describe("the deadline of a route read", () => {
  test("cancels timed-out critical queries and reports the query key", async () => {
    const queryClient = new QueryClient();
    const queryKey = workspacesKeys.byId("ws_1");
    let abortReceived = false;
    let fetchStarted = false;

    const result = ensureRouteQueryData(
      queryClient,
      {
        queryKey,
        queryFn: async ({ signal }) => {
          fetchStarted = true;
          return await new Promise<string>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                abortReceived = true;
                reject(new Error("Query aborted", { cause: signal.reason }));
              },
              { once: true },
            );
          });
        },
      },
      { timeoutMs: 1 },
    );

    let caughtError: unknown;
    try {
      await result;
    } catch (error) {
      caughtError = error;
    }

    expect(fetchStarted).toBe(true);
    expect(CriticalQueryTimeoutError.is(caughtError)).toBe(true);
    if (!CriticalQueryTimeoutError.is(caughtError)) {
      throw new Error("Expected CriticalQueryTimeoutError");
    }

    expect(caughtError.queryKey).toEqual(queryKey);
    expect(caughtError.message).toContain(JSON.stringify(queryKey));

    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }

    expect(abortReceived).toBe(true);
    expect(queryClient.getQueryCache().find({ queryKey })?.state).toMatchObject(
      {
        fetchStatus: "idle",
        status: "error",
      },
    );
  });

  test("a mounted read exposes a deadline failure and can retry after cancellation", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let recovered = false;
    const options = queryOptions({
      queryKey: ["critical-query", "mounted-timeout"],
      queryFn: async ({ signal }) => {
        if (recovered) {
          return "recovered";
        }
        return await new Promise<string>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Error("Query aborted", { cause: signal.reason })),
            { once: true },
          );
        });
      },
    });
    const observer = new QueryObserver(queryClient, options);
    const deadlineObserved = Promise.withResolvers<undefined>();
    const unsubscribe = observer.subscribe((result) => {
      if (CriticalQueryTimeoutError.is(result.error)) {
        deadlineObserved.resolve(undefined);
      }
    });
    const error = await rejectionOf(
      ensureRouteQueryData(queryClient, options, { timeoutMs: 1 }),
    );
    expect(CriticalQueryTimeoutError.is(error)).toBe(true);
    await deadlineObserved.promise;

    const view = queryView(observer.getCurrentResult());
    expect(view.type).toBe("error");
    if (view.type !== "error") {
      unsubscribe();
      queryClient.clear();
      throw new Error("Expected retryable deadline failure");
    }
    expect(CriticalQueryTimeoutError.is(view.error)).toBe(true);
    recovered = true;
    await view.retry();
    expect(queryView(observer.getCurrentResult())).toMatchObject({
      type: "items",
      items: "recovered",
    });
    unsubscribe();
    queryClient.clear();
  });

  test("does not cancel queries that resolve before the timeout", async () => {
    jest.useFakeTimers();
    try {
      const queryClient = new QueryClient();
      const queryKey = workspacesKeys.byId("ws_2");
      let abortReceived = false;

      const result = await ensureRouteQueryData(
        queryClient,
        {
          queryKey,
          queryFn: async ({ signal }) => {
            signal.addEventListener("abort", () => {
              abortReceived = true;
            });
            return "ok";
          },
        },
        { timeoutMs: 1 },
      );

      jest.advanceTimersByTime(5);
      await Promise.resolve();

      expect(result).toBe("ok");
      expect(abortReceived).toBe(false);
      expect(queryClient.getQueryData<string>(queryKey)).toBe("ok");
    } finally {
      restoreRealTimers();
    }
  });
});

describe("routeQueryOptions", () => {
  test("adds the route freshness window by default", () => {
    const options = routeQueryOptions({
      queryKey: ["route-query"],
      queryFn: async () => "ok",
    });

    expect(options.staleTime).toBe(ROUTE_QUERY_STALE_TIME_MS);
  });

  test("preserves every explicit stale time policy", () => {
    for (const staleTime of [
      0,
      1000,
      Number.POSITIVE_INFINITY,
      "static",
      () => Number.POSITIVE_INFINITY,
    ]) {
      const options = routeQueryOptions({
        queryKey: ["route-query", "explicit"],
        queryFn: async () => "ok",
        staleTime,
      });

      expect(options.staleTime).toBe(staleTime);
    }
  });
});

describe("ensureRouteInfiniteQueryData", () => {
  test("fetches when cached infinite data is stale", async () => {
    const queryClient = new QueryClient();
    const queryKey = ["route-infinite-query"] as const;

    queryClient.setQueryData(queryKey, {
      pageParams: [0],
      pages: ["stale"],
    });

    const data = await ensureRouteInfiniteQueryData(queryClient, {
      getNextPageParam: () => undefined,
      initialPageParam: 0,
      queryFn: async () => "fresh",
      queryKey,
      staleTime: 0,
    });

    expect(data.pages).toEqual(["fresh"]);
  });
});

describe("prefetchNonCriticalQuery", () => {
  test("reports errors through onError", async () => {
    const queryClient = new QueryClient();
    const expectedError = new Error("boom");
    const onError = mock((_error: unknown): void => {});

    await prefetchNonCriticalQuery(
      queryClient,
      {
        queryKey: ["failing-query"],
        queryFn: async () => {
          throw expectedError;
        },
      },
      onError,
    );

    expect(onError).toHaveBeenCalledWith(expectedError);
  });

  test("does not report successful prefetches", async () => {
    const queryClient = new QueryClient();
    const onError = mock((_error: unknown): void => {});

    await prefetchNonCriticalQuery(
      queryClient,
      {
        queryKey: ["successful-query"],
        queryFn: async () => "ok",
      },
      onError,
    );

    expect(onError).not.toHaveBeenCalled();
  });
});

describe("prefetchNonCriticalInfiniteQuery", () => {
  test("reports every independently failing prefetch", async () => {
    const queryClient = new QueryClient();
    const firstError = new Error("first failure");
    const secondError = new Error("second failure");
    const onError = mock((_error: unknown): void => {});

    await Promise.all([
      prefetchNonCriticalInfiniteQuery(
        queryClient,
        {
          getNextPageParam: () => undefined,
          initialPageParam: 0,
          queryKey: ["first-failing-infinite-query"],
          queryFn: async () => {
            throw firstError;
          },
        },
        onError,
      ),
      prefetchNonCriticalInfiniteQuery(
        queryClient,
        {
          getNextPageParam: () => undefined,
          initialPageParam: 0,
          queryKey: ["second-failing-infinite-query"],
          queryFn: async () => {
            throw secondError;
          },
        },
        onError,
      ),
    ]);

    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledWith(firstError);
    expect(onError).toHaveBeenCalledWith(secondError);
  });
});

test("prefetchRouteInfiniteQuery keeps a list read within the route freshness window", async () => {
  const queryClient = new QueryClient();
  const queryFn = mock(async () => await Promise.resolve(["message"]));
  const onError = mock((_error: unknown): void => {});
  const prefetch = async () =>
    await prefetchRouteInfiniteQuery(
      queryClient,
      {
        getNextPageParam: () => undefined,
        initialPageParam: 0,
        queryKey: ["route-infinite-prefetch"],
        queryFn,
      },
      onError,
    );

  await prefetch();
  await prefetch();

  expect(queryFn).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
});

for (const [name, load] of Object.entries({
  route: ensureRouteQueryData,
  fetch: fetchRouteQuery,
})) {
  test(`keeps a ${name} read alive when its last component observer leaves`, async () => {
    const queryClient = new QueryClient();
    const rows = Promise.withResolvers<string>();
    let aborted = false;
    const read = mock(
      async ({ signal }: Pick<QueryFunctionContext, "signal">) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
          },
          { once: true },
        );
        return await rows.promise;
      },
    );
    const options = queryOptions({
      queryKey: ["route-read-ownership"],
      queryFn: read,
    });
    const component = new QueryObserver(queryClient, options);
    const unmount = component.subscribe(() => undefined);
    const routeRead = load(queryClient, options);
    unmount();
    rows.resolve("rows");
    expect(await routeRead).toBe("rows");
    expect(aborted).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: options.queryKey })
        ?.getObserversCount(),
    ).toBe(0);
    queryClient.clear();
  });
}

test("a cached route read does not cancel a background refresh", async () => {
  const queryClient = new QueryClient();
  const rows = Promise.withResolvers<string>();
  let aborted = false;
  const read = mock(
    async ({ signal }: Pick<QueryFunctionContext, "signal">) => {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      return await rows.promise;
    },
  );
  const options = queryOptions({
    queryKey: ["cached-route-read-ownership"],
    queryFn: read,
  });
  queryClient.setQueryData(options.queryKey, "cached rows");
  const refresh = queryClient.query({ ...options, staleTime: 0 });
  expect(await ensureRouteQueryData(queryClient, options)).toBe("cached rows");
  expect(aborted).toBe(false);
  rows.resolve("refreshed rows");
  expect(await refresh).toBe("refreshed rows");
  expect(
    queryClient
      .getQueryCache()
      .find({ queryKey: options.queryKey })
      ?.getObserversCount(),
  ).toBe(0);
  queryClient.clear();
});

test("keeps an infinite route read alive when its last component observer leaves", async () => {
  const queryClient = new QueryClient();
  const rows = Promise.withResolvers<string>();
  let aborted = false;
  const read = mock(
    async ({ signal }: Pick<QueryFunctionContext, "signal">) => {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      return await rows.promise;
    },
  );
  const options = infiniteQueryOptions({
    queryKey: ["infinite-route-read-ownership"],
    queryFn: read,
    initialPageParam: null,
    getNextPageParam: () => undefined,
  });
  const component = new InfiniteQueryObserver(queryClient, options);
  const unmount = component.subscribe(() => undefined);
  const routeRead = ensureRouteInfiniteQueryData(queryClient, options);
  unmount();
  rows.resolve("rows");
  expect(await routeRead).toEqual({ pages: ["rows"], pageParams: [null] });
  expect(aborted).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
  expect(
    queryClient
      .getQueryCache()
      .find({ queryKey: options.queryKey })
      ?.getObserversCount(),
  ).toBe(0);
  queryClient.clear();
});

describe("subscribeQueryCacheKey", () => {
  test("notifies only on matching query key events and ignores unrelated cache writes", () => {
    const queryClient = new QueryClient();
    const prefixNotified = mock(() => undefined);
    const exactNotified = mock(() => undefined);

    const unsubPrefix = subscribeQueryCacheKey({
      queryClient,
      queryKey: ["reader-annotations"],
      onStoreChange: prefixNotified,
    });
    const unsubExact = subscribeQueryCacheKey({
      queryClient,
      queryKey: ["workspaces", "ws_1"],
      exact: true,
      onStoreChange: exactNotified,
    });

    queryClient.setQueryData(["unrelated", "email"], { id: 1 });
    queryClient.setQueryData(["workspaces", "ws_2"], { name: "Other" });
    queryClient.setQueryData(["workspaces", "ws_1", "detail"], { count: 3 });

    expect(prefixNotified).toHaveBeenCalledTimes(0);
    expect(exactNotified).toHaveBeenCalledTimes(0);

    queryClient.setQueryData(["reader-annotations", "doc_1"], [{ id: "a1" }]);
    queryClient.setQueryData(["workspaces", "ws_1"], { name: "Alpha" });

    const prefixCallsAfterMatch = prefixNotified.mock.calls.length;
    const exactCallsAfterMatch = exactNotified.mock.calls.length;
    expect(prefixCallsAfterMatch).toBeGreaterThan(0);
    expect(exactCallsAfterMatch).toBeGreaterThan(0);

    queryClient.setQueryData(["unrelated", "other"], { id: 2 });
    expect(prefixNotified).toHaveBeenCalledTimes(prefixCallsAfterMatch);
    expect(exactNotified).toHaveBeenCalledTimes(exactCallsAfterMatch);

    unsubPrefix();
    unsubExact();
    queryClient.clear();
  });
});

describe("a read somebody waits for", () => {
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  const heldRead = () => {
    const queryClient = new QueryClient();
    const answer = Promise.withResolvers<string>();
    let requests = 0;
    const options = queryOptions({
      queryKey: workspacesKeys.byId("ws_1"),
      queryFn: async () => {
        requests += 1;
        return await answer.promise;
      },
    });
    return {
      answer,
      options,
      queryClient,
      read: async () =>
        await readUnlessOffline(async () => await queryClient.query(options)),
      requests: () => requests,
    };
  };

  test.each([{ lost: "before" }, { lost: "during" }] as const)(
    "fails once the connection is lost $lost it, and arrives when it is back",
    async ({ lost }) => {
      const { answer, options, queryClient, read, requests } = heldRead();
      if (lost === "before") {
        onlineManager.setOnline(false);
      }
      const failure = rejectionOf(read());
      onlineManager.setOnline(false);
      expect(await failure).toMatchObject({
        status: 0,
        transportKind: "network",
      });
      expect(requests()).toBe(lost === "before" ? 0 : 1);

      const arrived = Promise.withResolvers<undefined>();
      const unsubscribe = subscribeQueryCacheKey({
        queryClient,
        queryKey: options.queryKey,
        onStoreChange: () => {
          if (queryClient.getQueryData(options.queryKey) !== undefined) {
            arrived.resolve(undefined);
          }
        },
      });
      queryClient.mount();
      onlineManager.setOnline(true);
      answer.resolve("stored");
      await arrived.promise;
      expect(queryClient.getQueryData(options.queryKey)).toBe("stored");
      expect(requests()).toBe(1);
      unsubscribe();
      queryClient.unmount();
    },
  );

  test("fails without a connection though a held refetch resolves at once", async () => {
    onlineManager.setOnline(false);
    const resolved = Promise.resolve("held back");
    // oxlint-disable-next-line typescript/promise-function-async -- the already settled promise itself is the case
    const failure = await rejectionOf(readUnlessOffline(() => resolved));
    expect(failure).toMatchObject({ transportKind: "network" });
  });

  test("answers with what was read, or with its own failure", async () => {
    const { answer, read } = heldRead();
    answer.resolve("stored");
    expect(await read()).toBe("stored");

    const failure = new Error("unavailable");
    expect(
      await rejectionOf(
        readUnlessOffline(async () => await Promise.reject<string>(failure)),
      ),
    ).toBe(failure);
  });
});

describe("the later parts of a page", () => {
  test("arrive with the page when they are read in time", async () => {
    let isRead = false;
    await settlePageParts(
      async () => {
        await Promise.resolve();
        isRead = true;
      },
      () => undefined,
    );
    expect(isRead).toBe(true);
  });

  test("hold the page no longer than the limit", async () => {
    jest.useFakeTimers();
    try {
      let isDrawn = false;
      const drawPage = async () => {
        await settlePageParts(
          async () => await Promise.withResolvers<undefined>().promise,
          () => undefined,
        );
        isDrawn = true;
      };
      const page = drawPage();
      jest.advanceTimersByTime(1499);
      await Promise.resolve();
      expect(isDrawn).toBe(false);
      jest.advanceTimersByTime(1);
      await page;
      expect(isDrawn).toBe(true);
    } finally {
      restoreRealTimers();
    }
  });

  test("report a failed read and let the page draw", async () => {
    const failure = new Error("unavailable");
    const reported: unknown[] = [];
    await settlePageParts(
      async () => await Promise.reject(failure),
      (error) => {
        reported.push(error);
      },
    );
    expect(reported).toEqual([failure]);
  });
});
