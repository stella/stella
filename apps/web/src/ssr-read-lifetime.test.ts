import { CancelledError, queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { createRootRoute, createRouter } from "@tanstack/react-router";
import { createServerEntry } from "@tanstack/react-start/server";
import { Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";

import { createApiClient } from "@stll/api-client";
import { waitForAbort } from "@stll/test-kit";

import type { WebRoutes } from "@/generated/api-routes.gen";
import { webApiClientOptions } from "@/lib/api";
import { APIError } from "@/lib/errors/api";
import {
  isSearchUnavailableError,
  unwrapPublicLawResponse,
} from "@/lib/public-law-api";
import { createAppQueryClient, ensureRouteQueryData } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { fetchBoundedSsrResponse } from "@/ssr-response-stream";
import { withTestServerIsomorphicHalf } from "@/testing/isomorphic-half";

import { endRouterReadsWith } from "./ssr-read-lifetime";

// A real server entry reads a public statute from an in-process API that is
// slow or busy; the viewer leaving, or the render deadline, must stop the
// read and its retries.

// Far longer than a test may take: a read that waits it out hangs the test.
const BUSY_RETRY_AFTER_MS = 600_000;

type Upstream = {
  origin: string;
  /** Requests the API has received. */
  arrivals: () => number;
  /** Resolves once the API has received `count` requests. */
  arrived: (count: number) => Promise<void>;
  /** Resolves once a request the API holds open is aborted by its caller. */
  callerLeft: Promise<void>;
  stop: () => Promise<void>;
};

const startUpstream = (answer: "hold" | "busy"): Upstream => {
  let arrivals = 0;
  const waiters: { count: number; resolve: () => void }[] = [];
  const callerLeft = Promise.withResolvers<undefined>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      arrivals += 1;
      for (const waiter of waiters.filter(({ count }) => arrivals >= count)) {
        waiter.resolve();
      }
      if (answer === "busy") {
        // Busy, and asks to be asked again only after a long wait.
        return Response.json(
          { message: "Busy", retryAfterMs: BUSY_RETRY_AFTER_MS },
          { status: 503 },
        );
      }
      const left = Promise.withResolvers<Response>();
      request.signal.addEventListener(
        "abort",
        () => {
          callerLeft.resolve(undefined);
          left.resolve(new Response(null, { status: 499 }));
        },
        { once: true },
      );
      return await left.promise;
    },
  });
  return {
    origin: `http://127.0.0.1:${String(server.port)}`,
    arrivals: () => arrivals,
    arrived: async (count) => {
      if (arrivals >= count) {
        return;
      }
      const reached = Promise.withResolvers<undefined>();
      waiters.push({ count, resolve: () => reached.resolve(undefined) });
      await reached.promise;
    },
    callerLeft: callerLeft.promise,
    stop: async () => {
      await server.stop(true);
    },
  };
};

// The statute read a public statute route's loader makes, against `origin`.
const statuteRead = (origin: string, key: string) => {
  const client = createApiClient<WebRoutes>(origin, webApiClientOptions).v1;
  return queryOptions({
    queryKey: ["law", "statutes", "public", key],
    queryFn: async ({ signal }) =>
      unwrapPublicLawResponse(
        await client.law
          .statutes({ documentId: toSafeId<"legislationDocument">("fixture") })
          .get({ fetch: { signal } }),
        "readPublicStatute",
      ),
  });
};

// The resolve read cited-statute lookups make: a read sent as POST.
const statuteResolveRead = (origin: string) => {
  const client = createApiClient<WebRoutes>(origin, webApiClientOptions).v1;
  return queryOptions({
    queryKey: ["law", "statutes", "resolve", "fixture"],
    queryFn: async ({ signal }) =>
      unwrapPublicLawResponse(
        await client.law.statutes.resolve.post(
          { works: [] },
          { fetch: { signal } },
        ),
        "resolvePublicStatutes",
      ),
  });
};

type LoaderRun = {
  queryClient: QueryClient;
  /** Settles with how the loader's read ended. */
  read: Promise<"read" | "stopped">;
};

type Loader = (context: {
  queryClient: QueryClient;
  request: Request;
}) => Promise<unknown>;

// A server entry whose request runs one loader on the app's query client, as
// the router builds one per request; the entry answers once the loader
// settles.
const createLoaderEntry = (loader: Loader) => {
  const runs: LoaderRun[] = [];
  const entry = createServerEntry({
    fetch: async (request) =>
      await withTestServerIsomorphicHalf(async () => {
        // The app's per-request client, as the router builds it.
        const queryClient = createAppQueryClient();
        const read = loader({ queryClient, request })
          .then(() => "read" as const)
          // swallow-ok: the test asserts how the read ended, not its error
          .catch((_error: unknown) => "stopped" as const);
        runs.push({ queryClient, read });
        await read;
        return new Response("<html></html>", {
          headers: { "Content-Type": "text/html" },
        });
      }),
  });
  return { entry, runs };
};

// A statute loader; it may try a second address once the first read fails,
// as statute resolution does (by id, then by slug).
const statuteLoader =
  (
    origin: string,
    { fallbackRead = false }: { fallbackRead?: boolean } = {},
  ): Loader =>
  async ({ queryClient }) => {
    const readOnce = async (key: string) =>
      await ensureRouteQueryData(queryClient, statuteRead(origin, key));
    return await readOnce("by-id").catch(async (error: unknown) => {
      if (!fallbackRead) {
        throw error;
      }
      return await readOnce("by-slug");
    });
  };

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) {
    await stop();
  }
});

describe("server reads end with their request", () => {
  test("a viewer that leaves stops the loader's read at the API", async () => {
    const upstream = startUpstream("hold");
    stops.push(upstream.stop);
    const { entry, runs } = createLoaderEntry(statuteLoader(upstream.origin));
    const viewer = new AbortController();

    const answered = Promise.resolve(
      entry.fetch(
        new Request("https://stella.test/law/cze/statutes/fixture", {
          signal: viewer.signal,
        }),
        {},
      ),
    )
      // swallow-ok: an aborted request's own answer is not under test
      .catch((_error: unknown) => null);
    await upstream.arrived(1);
    viewer.abort();

    await upstream.callerLeft;
    expect(await runs[0]?.read).toBe("stopped");
    await answered;
    expect(upstream.arrivals()).toBe(1);
  });

  test("a read a loader starts after its viewer left is stopped as it starts", async () => {
    const upstream = startUpstream("hold");
    stops.push(upstream.stop);
    const { entry, runs } = createLoaderEntry(
      statuteLoader(upstream.origin, { fallbackRead: true }),
    );
    const viewer = new AbortController();

    const answered = Promise.resolve(
      entry.fetch(
        new Request("https://stella.test/law/cze/statutes/fixture", {
          signal: viewer.signal,
        }),
        {},
      ),
    )
      // swallow-ok: an aborted request's own answer is not under test
      .catch((_error: unknown) => null);
    await upstream.arrived(1);
    viewer.abort();

    expect(await runs[0]?.read).toBe("stopped");
    await answered;
    // The fallback read never reached the API.
    expect(upstream.arrivals()).toBe(1);
  });

  test("a read made after the render deadline fails as aborted, without reaching the API or reading as an outage", async () => {
    const upstream = startUpstream("hold");
    stops.push(upstream.stop);
    const client = createApiClient<WebRoutes>(
      upstream.origin,
      webApiClientOptions,
    ).v1;
    const failures: unknown[] = [];
    const { entry, runs } = createLoaderEntry(async ({ request }) => {
      await waitForAbort(request.signal, {
        description: "the render deadline",
      });
      // A loader that calls the API client directly, outside a query.
      const response = await client.law
        .statutes({ documentId: toSafeId<"legislationDocument">("fixture") })
        .get();
      const read = Result.try({
        try: () => unwrapPublicLawResponse(response, "readPublicStatute"),
        catch: (error) => error,
      });
      if (read.isErr()) {
        failures.push(read.error);
        throw read.error;
      }
      return read.value;
    });

    const answered = await fetchBoundedSsrResponse({
      request: new Request("https://stella.test/law/cze/statutes/fixture"),
      fetchResponse: async (renderRequest) =>
        await entry.fetch(renderRequest, {}),
      reportError: () => undefined,
      lifetimeMs: 50,
    });

    expect(answered.status).toBe(503);
    expect(await runs[0]?.read).toBe("stopped");
    const failure = failures[0];
    expect(APIError.is(failure) && failure.transportKind).toBe("aborted");
    expect(isSearchUnavailableError(failure)).toBe(false);
    expect(upstream.arrivals()).toBe(0);
  });

  test("a read sent as POST that a loader starts after its viewer left is cancelled before it is sent", async () => {
    const upstream = startUpstream("hold");
    stops.push(upstream.stop);
    const { entry, runs } = createLoaderEntry(
      async ({ queryClient, request }) => {
        await waitForAbort(request.signal, {
          description: "the viewer to leave",
        });
        return await ensureRouteQueryData(
          queryClient,
          statuteResolveRead(upstream.origin),
        );
      },
    );
    const viewer = new AbortController();

    const answered = Promise.resolve(
      entry.fetch(
        new Request("https://stella.test/law/cze/cases", {
          signal: viewer.signal,
        }),
        {},
      ),
    )
      // swallow-ok: an aborted request's own answer is not under test
      .catch((_error: unknown) => null);
    viewer.abort();

    expect(await runs[0]?.read).toBe("stopped");
    await answered;
    expect(upstream.arrivals()).toBe(0);
    const query = runs[0]?.queryClient.getQueryCache().getAll().at(0);
    // Cancelled once, before it was sent, and never attempted again.
    expect(query?.state.fetchStatus).toBe("idle");
    expect(query?.state.error).toBeInstanceOf(CancelledError);
  });

  test("a read still running at the render deadline is stopped with it", async () => {
    const upstream = startUpstream("hold");
    stops.push(upstream.stop);
    const { entry, runs } = createLoaderEntry(statuteLoader(upstream.origin));
    const reported: unknown[] = [];

    const response = await fetchBoundedSsrResponse({
      request: new Request("https://stella.test/law/cze/statutes/fixture"),
      fetchResponse: async (renderRequest) =>
        await entry.fetch(renderRequest, {}),
      reportError: (error) => {
        reported.push(error);
      },
      lifetimeMs: 50,
    });

    expect(response.status).toBe(503);
    await upstream.callerLeft;
    expect(await runs[0]?.read).toBe("stopped");
    expect(upstream.arrivals()).toBe(1);
  });

  test("a read waiting to retry a busy API is not retried after its viewer leaves", async () => {
    const upstream = startUpstream("busy");
    stops.push(upstream.stop);
    const { entry, runs } = createLoaderEntry(statuteLoader(upstream.origin));
    const viewer = new AbortController();

    const answered = Promise.resolve(
      entry.fetch(
        new Request("https://stella.test/law/cze/statutes/fixture", {
          signal: viewer.signal,
        }),
        {},
      ),
    )
      // swallow-ok: an aborted request's own answer is not under test
      .catch((_error: unknown) => null);
    await upstream.arrived(1);
    const run = runs[0];
    // The busy answer made the read schedule its retry.
    await waitForFailure(run?.queryClient);
    viewer.abort();

    // The read ends now instead of after its backoff, and never asks again.
    expect(await run?.read).toBe("stopped");
    await answered;
    expect(upstream.arrivals()).toBe(1);
    const query = run?.queryClient.getQueryCache().getAll().at(0);
    expect(query?.state.fetchStatus).toBe("idle");
  });

  test("a read sleeping before its retry ends at the render deadline, not after its backoff", async () => {
    const upstream = startUpstream("busy");
    stops.push(upstream.stop);
    const { entry, runs } = createLoaderEntry(statuteLoader(upstream.origin));

    // Any page the server renders, with or without HTML, runs under this
    // bounded response; its deadline ends the request the read serves.
    const answered = await fetchBoundedSsrResponse({
      request: new Request("https://stella.test/law/cze/statutes/fixture"),
      fetchResponse: async (renderRequest) =>
        await entry.fetch(renderRequest, {}),
      reportError: () => undefined,
      lifetimeMs: 200,
    });

    expect(answered.status).toBe(503);
    // The busy API asked for a long wait (capped at 30 s on the server); the
    // read ends with the deadline instead, and never asks again.
    expect(await runs[0]?.read).toBe("stopped");
    expect(upstream.arrivals()).toBe(1);
    const query = runs[0]?.queryClient.getQueryCache().getAll().at(0);
    expect(query?.state.fetchStatus).toBe("idle");
  });

  test("a read a component starts while the document streams stops at the render deadline", async () => {
    const upstream = startUpstream("hold");
    stops.push(upstream.stop);
    const queryClient = createAppQueryClient();
    const rootRoute = createRootRoute();
    const router = createRouter({
      routeTree: rootRoute,
      context: { queryClient },
      isServer: true,
    });
    const renderer = new AbortController();
    endRouterReadsWith(router, renderer.signal);

    const read = ensureRouteQueryData(
      queryClient,
      statuteRead(upstream.origin, "streamed"),
    )
      .then(() => "read" as const)
      // swallow-ok: the test asserts how the read ended, not its error
      .catch((_error: unknown) => "stopped" as const);
    await upstream.arrived(1);
    renderer.abort();

    await upstream.callerLeft;
    expect(await read).toBe("stopped");
  });

  test("the server's query client waits at most the backoff cap before a retry, however long the API asked", () => {
    const retryDelay =
      createAppQueryClient().getDefaultOptions().queries?.retryDelay;
    const longWait = new APIError({
      status: 503,
      message: "Busy",
      details: { retryAfterMs: BUSY_RETRY_AFTER_MS },
    });
    expect(typeof retryDelay === "function" && retryDelay(0, longWait)).toBe(
      30_000,
    );
  });
});

const waitForFailure = async (queryClient: QueryClient | undefined) => {
  if (queryClient === undefined) {
    return;
  }
  const failed = Promise.withResolvers<undefined>();
  const hasFailed = () =>
    queryClient
      .getQueryCache()
      .getAll()
      .some((query) => query.state.fetchFailureCount > 0);
  const unsubscribe = queryClient.getQueryCache().subscribe(() => {
    if (hasFailed()) {
      failed.resolve(undefined);
    }
  });
  if (hasFailed()) {
    failed.resolve(undefined);
  }
  await failed.promise;
  unsubscribe();
};
