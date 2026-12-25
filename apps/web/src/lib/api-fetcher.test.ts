import { describe, expect, test } from "bun:test";

import { createApiClient } from "@stll/api-client";
import type { FetchWithTimeoutInit } from "@stll/fetch";

import { createWebApiFetcher, webApiClientOptions } from "@/lib/api";
import { REQUEST_TIMEOUTS_MS } from "@/lib/request-timeouts.gen";

type TestRoute = {
  body: unknown;
  params: unknown;
  query: unknown;
  headers: unknown;
  response: { 200: { ready: boolean } };
};

type TestRoutes = {
  v1: {
    result: {
      get: TestRoute;
    };
    clauses: { "ai-rewrite": { post: TestRoute } };
  };
};

type FetchCall = {
  init: FetchWithTimeoutInit;
  url: string | URL | Request;
};

const recordingOwner = (response = Response.json({ ready: true })) => {
  const calls: FetchCall[] = [];
  const fetcher = createWebApiFetcher(async (url, init) => {
    calls.push({ init, url });
    return response.clone();
  });
  return { calls, fetcher };
};

const testClient = (fetcher: ReturnType<typeof createWebApiFetcher>) =>
  createApiClient<TestRoutes>("https://example.test", { fetcher }).v1;

describe("web API fetcher timeout policy", () => {
  test("gives the shared fetch owner the default total request bound", async () => {
    const owner = recordingOwner();

    await owner.fetcher("https://example.test", {});

    expect(owner.calls).toHaveLength(1);
    expect(owner.calls[0]?.init.timeout).toEqual({ type: "total", ms: 30_000 });
    expect(owner.calls[0]?.init.timeoutMs).toBeUndefined();
  });

  test("keeps the caller abort signal", async () => {
    const owner = recordingOwner();
    const controller = new AbortController();

    await testClient(owner.fetcher).result.get({
      fetch: { signal: controller.signal },
    });

    expect(owner.calls[0]?.init.signal).toBe(controller.signal);
  });

  test("gives the shared fetch owner a per-call total timeout override", async () => {
    const owner = recordingOwner();

    await owner.fetcher("https://example.test", { timeoutMs: 5 });

    expect(owner.calls[0]?.init.timeout).toEqual({ type: "total", ms: 5 });
  });

  test("waits as long as the route's handler declares, or as the call says", async () => {
    const owner = recordingOwner();
    const { v1 } = createApiClient<TestRoutes>("https://example.test", {
      fetcher: owner.fetcher,
      requestTimeouts: webApiClientOptions.requestTimeouts,
    });

    await v1.clauses["ai-rewrite"].post({});
    await v1.clauses["ai-rewrite"].post({}, { fetch: { timeoutMs: 5 } });
    await v1.result.get();

    const declared = REQUEST_TIMEOUTS_MS["POST /v1/clauses/ai-rewrite"];
    expect(declared).toBeGreaterThan(30_000);
    expect(owner.calls.map(({ init }) => init.timeout)).toEqual([
      { type: "total", ms: declared },
      { type: "total", ms: 5 },
      { type: "total", ms: 30_000 },
    ]);
  });

  test("parses a completed JSON response", async () => {
    const owner = recordingOwner(
      Response.json({ ready: true }, { headers: { "x-result": "ready" } }),
    );

    const result = await testClient(owner.fetcher).result.get();

    expect(result.data).toEqual({ ready: true });
    expect(result.headers.get("x-result")).toBe("ready");
  });
});
