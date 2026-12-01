import { queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { createRootRoute, createRouter } from "@tanstack/react-router";
import { createServerEntry } from "@tanstack/react-start/server";
import { afterEach, describe, expect, test } from "bun:test";

import { createApiClient } from "@stll/api-client";

import type { WebRoutes } from "@/generated/api-routes.gen";
import { webApiClientOptions } from "@/lib/api";
import { unwrapPublicLawResponse } from "@/lib/public-law-api";
import { createAppQueryClient, ensureRouteQueryData } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { fetchBoundedSsrResponse } from "@/ssr-response-stream";
import { withTestServerIsomorphicHalf } from "@/testing/isomorphic-half";

import {
  endReadsWithRequest,
  endRouterReadsWith,
} from "./server-read-lifetime";

// A real server entry reads a public statute from a real local API that is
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

type LoaderRun = {
  queryClient: QueryClient;
  /** Settles with how the loader's read ended. */
  read: Promise<"read" | "stopped">;
};

// A server entry whose request runs one loader read on a per-request query
// client, as `getRouter` builds it; the entry answers once the read settles.
const createLoaderEntry = (
  origin: string,
  { fallbackRead = false }: { fallbackRead?: boolean } = {},
) => {
  const runs: LoaderRun[] = [];
  const entry = createServerEntry({
    fetch: async () =>
      await withTestServerIsomorphicHalf(async () => {
        const queryClient = createAppQueryClient();
        endReadsWithRequest(queryClient);
        // A loader may try a second address once the first read fails, as
        // statute resolution does (by id, then by slug).
        const readOnce = async (key: string) =>
          await ensureRouteQueryData(queryClient, statuteRead(origin, key));
        const read = readOnce("by-id")
          .catch(async (error: unknown) => {
            if (!fallbackRead) {
              throw error;
            }
            return await readOnce("by-slug");
          })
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
    const { entry, runs } = createLoaderEntry(upstream.origin);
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
    const { entry, runs } = createLoaderEntry(upstream.origin, {
      fallbackRead: true,
    });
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

  test("a read still running at the render deadline is stopped with it", async () => {
    const upstream = startUpstream("hold");
    stops.push(upstream.stop);
    const { entry, runs } = createLoaderEntry(upstream.origin);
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
    const { entry, runs } = createLoaderEntry(upstream.origin);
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
