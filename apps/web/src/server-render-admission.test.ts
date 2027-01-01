import { createElement } from "react";

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import type { defaultStreamHandler } from "@tanstack/react-router/ssr/server";
import type * as StartServerExports from "@tanstack/react-start/server";
import type { ServerEntry } from "@tanstack/react-start/server-entry";
import { panic } from "better-result";
import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import * as v from "valibot";

import { ORIGIN_VERIFY_HEADER } from "@stll/api-contract/edge-headers";
import { READER_LIMIT_HEADER } from "@stll/api-contract/reader-address-seal";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { createStartRuntime } from "@stll/start-runtime";
import { waitFor } from "@stll/test-kit";

import { createWebApiFetcher } from "@/lib/api";
import { APIError } from "@/lib/errors/api";
import { createAppQueryClient } from "@/lib/react-query";
import {
  ANONYMOUS_DOCUMENT_CACHE_CONTROL,
  SSR_CACHE_CLASS_HEADER,
} from "@/route-response-policy";
import { resultsOrOutage } from "@/routes/law/cases/-case-law-route-helpers";
import {
  RETRYABLE_DOCUMENT_RETRY_AFTER_SECONDS,
  ssrStatusHeaders,
} from "@/ssr-response-status";
import { withTestServerIsomorphicHalf } from "@/testing/isomorphic-half";

import {
  createSsrAdmission,
  createSsrRefusalLog,
  SSR_QUEUE_WAIT_MS,
  SSR_REFUSAL_RETRY_AFTER_SECONDS,
  ssrAdmissionLimitsFor,
} from "./ssr-admission";
import {
  SSR_BUSY_CAUSE,
  SSR_BUSY_CAUSE_HEADER,
  type SsrBusyCause,
} from "./ssr-busy";
import {
  createSingleFlight,
  DEFAULT_SINGLE_FLIGHT_LIMITS,
} from "./ssr-single-flight";
import type { SingleFlight, SingleFlightLimits } from "./ssr-single-flight";

// The real server entry, with the start handler replaced by pages the test
// finishes by hand, and each test's own admission on a clock it advances.

const BOUND = 4;
const limits = ssrAdmissionLimitsFor(BOUND);
const SSR_LIFETIME_MS = 15_000;

const createManualClock = () => {
  let now = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  const schedule: ScheduleTimeout = (callback, delayMs) => {
    const timer = { at: now + delayMs, run: callback };
    timers.add(timer);
    return () => {
      timers.delete(timer);
    };
  };
  const nextDue = () =>
    [...timers]
      .filter((timer) => timer.at <= now)
      .toSorted((left, right) => left.at - right.at)
      .at(0);
  const advance = (ms: number) => {
    now += ms;
    for (let due = nextDue(); due !== undefined; due = nextDue()) {
      timers.delete(due);
      due.run();
    }
  };
  return { schedule, advance, now: () => now };
};

type Page = {
  request: Request;
  /** Ends the page's loaders and answers with a document. */
  finish: (stream?: ReadableStream<Uint8Array>) => void;
  /** Ends the page's loaders with a failure. */
  fail: (error: unknown) => void;
};

// The pages the current test's renders started; each test starts empty.
let pages: Page[] = [];
// A page whose loaders run until the test finishes it, whatever its signal
// says: the shape of a loader read that does not observe the request abort.
type PageAnswer = {
  status: number;
  headers: Record<string, string>;
  /** Each render sets its own cookie, numbered by render. */
  setsCookie?: boolean;
  /** The body fails after its first chunk. */
  cutsBody?: boolean;
  /** The answer has no body at all, as a bare redirect. */
  noBody?: boolean;
  /** What the page reads from the API while it renders. */
  read?: () => Promise<unknown>;
};
const PAGE_HTML = "<html><body><main>Statute</main></body></html>";
// How the current test's pages answer; each test starts with a private page.
type PageAnswers = PageAnswer | ((request: Request) => PageAnswer);
let pageAnswer: PageAnswers = { status: 200, headers: {} };

const renderPage = async (request: Request): Promise<Response> => {
  const done = Promise.withResolvers<Response>();
  const {
    status,
    headers,
    setsCookie = false,
    cutsBody = false,
    noBody = false,
    read,
  } = typeof pageAnswer === "function" ? pageAnswer(request) : pageAnswer;
  const renderIndex = pages.length;
  pages.push({
    request,
    finish: (stream) =>
      done.resolve(
        new Response(stream ?? pageBody({ cutsBody, noBody }), {
          status,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            ...headers,
            ...(setsCookie && {
              "Set-Cookie": `render=${String(renderIndex)}`,
            }),
          },
        }),
      ),
    fail: (error) => done.reject(error),
  });
  await read?.();
  return await done.promise;
};

// A document whose stream fails partway, as a render that breaks mid-body.
const cutBody = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("<html><body>"));
      controller.error(new Error("render broke mid-document"));
    },
  });

const pageBody = ({
  cutsBody,
  noBody,
}: {
  cutsBody: boolean;
  noBody: boolean;
}): BodyInit | null => {
  if (noBody) {
    return null;
  }
  return cutsBody ? cutBody() : PAGE_HTML;
};

type RenderCallback = typeof defaultStreamHandler;
let renderThroughCallback:
  | ((callback: RenderCallback, request: Request) => Promise<Response>)
  | undefined;

const refusalLine = v.object({ message: v.string(), refused: v.number() });

const NON_RENDER_ANSWER = "answered without rendering";
const defaultHandler = {
  fetch: async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (
      pathname.startsWith("/_serverFn/") ||
      pathname.startsWith("/sitemaps/")
    ) {
      return new Response(NON_RENDER_ANSWER);
    }
    // The default start handler renders a page for any other GET.
    return await renderPage(request);
  },
};

await mock.module("@tanstack/react-start/server-entry", () => ({
  createServerEntry: (entry: ServerEntry) => entry,
  default: defaultHandler,
}));
const startServer = await import("@tanstack/react-start/server");
await mock.module(
  "@tanstack/react-start/server",
  () =>
    ({
      ...startServer,
      // A page either finishes by hand, or, when a test sets
      // `renderThroughCallback`, runs the server entry's own render callback.
      createStartHandler: (handlerOrOptions) => async (request: Request) =>
        renderThroughCallback === undefined ||
        typeof handlerOrOptions !== "function"
          ? await renderPage(request)
          : await renderThroughCallback(handlerOrOptions, request),
      StartServer: () => createElement("div"),
    }) satisfies Pick<
      typeof StartServerExports,
      "createStartHandler" | "StartServer"
    >,
);
const { createServerFetch } = await import("@/server");

// A fresh admission, clock and refusal log for one test.
// Every request renders on its own: the admission tests count renders.
const ownRenders: SingleFlight = {
  state: () => ({ flights: 0, waiters: 0, tailDocuments: 0, tailBytes: 0 }),
  serve: async (request, render) => await render(request),
};

type SetupOptions = {
  flights?: (now: () => number) => SingleFlight;
  page?: PageAnswers;
};

const setup = ({ flights, page: answer }: SetupOptions = {}) => {
  pages = [];
  renderThroughCallback = undefined;
  pageAnswer = answer ?? { status: 200, headers: {} };
  const clock = createManualClock();
  const refusalLines: string[] = [];
  const admission = createSsrAdmission({
    limits,
    schedule: clock.schedule,
    onRefused: createSsrRefusalLog({
      limits,
      intervalMs: 10_000,
      schedule: clock.schedule,
      writeDiagnostic: (line) => {
        refusalLines.push(line);
      },
    }),
  });
  const singleFlight = flights?.(clock.now) ?? ownRenders;
  const serverFetch = createServerFetch(admission, singleFlight, {
    type: "client",
  });
  const settleEverything = async (responses: Promise<Response>[]) => {
    for (let round = 0; round < 3; round++) {
      for (const page of pages.splice(0)) {
        page.finish();
      }
      await flush();
      clock.advance(SSR_QUEUE_WAIT_MS);
      await flush();
    }
    for (const response of await Promise.all(responses)) {
      if (response.body !== null && !response.body.locked) {
        await response.body
          .cancel()
          // swallow-ok: a body its viewer's abort already ended rejects cancel
          .catch((_error: unknown) => undefined);
      }
    }
    await flush();
    expect(admission.state()).toEqual({
      running: 0,
      anonymousRunning: 0,
      queued: 0,
      anonymousQueued: 0,
    });
  };
  return {
    admission,
    clock,
    refusalLines,
    serverFetch,
    settleEverything,
    singleFlight,
  };
};

const document = (pathname: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Accept", "text/html");
  headers.set("cookie", "session=fixture");
  return new Request(`https://stella.test${pathname}`, { ...init, headers });
};

const anonymousDocument = (
  pathname: string,
  {
    origin = "https://stella.test",
    headers = {},
    signal,
  }: {
    origin?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
) =>
  new Request(`${origin}${pathname}`, {
    headers: { Accept: "text/html", ...headers },
    ...(signal && { signal }),
  });

// Lets promise reactions and stream pulls settle; no timer is involved.
const flush = async () => {
  for (let turn = 0; turn < 40; turn++) {
    await Promise.resolve();
  }
};

const isAnswered = async (response: Promise<Response>) => {
  const marker = Symbol("pending");
  const first = await Promise.race([response, flush().then(() => marker)]);
  return first !== marker;
};

afterEach(() => {
  restoreRealTimers();
});

test.each([
  { outcome: "drawn", retryAfter: null },
  { outcome: "drawn", retryAfter: "37" },
  { outcome: "thrown", retryAfter: null },
])(
  "a $outcome search after a 429 with Retry-After $retryAfter",
  async ({ outcome, retryAfter }) => {
    const { serverFetch } = setup();
    const casesPath = "/law/cases";
    renderThroughCallback = async (render, request) => {
      const root = createRootRoute();
      const cases = createRoute({
        getParentRoute: () => root,
        path: casesPath,
        loader: async () => {
          const read = Promise.reject(
            new APIError({ status: 429, message: "Busy" }),
          );
          return outcome === "drawn" ? await resultsOrOutage(read) : await read;
        },
        headers: ({ loaderData }) =>
          loaderData === null ? ssrStatusHeaders(503) : {},
      });
      const router = createRouter({
        routeTree: root.addChildren([cases]),
        context: { queryClient: createAppQueryClient() },
        history: createMemoryHistory({ initialEntries: [casesPath] }),
        isServer: true,
      });
      const { attachRouterServerSsrUtils, bindSsrResponseToRequest } =
        await import("@tanstack/react-router/ssr/server");
      attachRouterServerSsrUtils({ router, manifest: undefined });
      await router.load();
      await router.serverSsr?.dehydrate({ signal: request.signal });
      const responseHeaders = new Headers(router.state.matches.at(-1)?.headers);
      responseHeaders.set("Content-Type", "text/html");
      if (retryAfter !== null) {
        responseHeaders.set("Retry-After", retryAfter);
      }
      const response = await render({ request, router, responseHeaders });
      return bindSsrResponseToRequest(router, response, request.signal)
        .response;
    };
    const lines: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const response = await serverFetch(document(casesPath));
      expect(await response.text()).toContain("<div");
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe(
        retryAfter ?? String(RETRYABLE_DOCUMENT_RETRY_AFTER_SECONDS),
      );
      expect(
        lines
          .filter((line) => line.includes("ssr.route_"))
          .map((line): unknown => JSON.parse(line)),
      ).toEqual([
        outcome === "drawn"
          ? {
              severity: "WARNING",
              message: "ssr.route_degraded",
              route: casesPath,
              status: 503,
            }
          : {
              severity: "ERROR",
              message: "ssr.route_failed",
              route: casesPath,
              status: 503,
              error: "ApiError",
              upstreamStatus: 429,
            },
      ]);
    } finally {
      spy.mockRestore();
    }
  },
);

describe("render admission in the server entry", () => {
  test("a non-cacheable law page delivers its shell before the last rows arrive", async () => {
    const { serverFetch } = setup();
    const response = serverFetch(anonymousDocument("/law/cases?country=cze"));
    await flush();
    expect(pages).toHaveLength(1);
    const shell = "<html><body><main>Cases";
    const rows = "<p>Decision</p></main></body></html>";
    const encoder = new TextEncoder();
    const release = Promise.withResolvers<undefined>();
    pages[0]?.finish(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(shell));
          await release.promise;
          controller.enqueue(encoder.encode(rows));
          controller.close();
        },
      }),
    );
    const reader = (await response).body?.getReader();
    try {
      expect(await reader?.read()).toEqual({
        done: false,
        value: encoder.encode(shell),
      });
    } finally {
      release.resolve(undefined);
    }
    expect(await reader?.read()).toEqual({
      done: false,
      value: encoder.encode(rows),
    });
    expect((await reader?.read())?.done).toBe(true);
  });

  test("bound renders run, a bounded queue waits, and the rest are refused at once without rendering", async () => {
    const { admission, clock, refusalLines, serverFetch, settleEverything } =
      setup();
    const responses = Array.from(
      { length: limits.total + limits.queue + 2 },
      async () => await serverFetch(document("/law/cze/statutes/fixture")),
    );
    await flush();

    expect(pages).toHaveLength(limits.total);
    expect(admission.state()).toEqual({
      running: limits.total,
      anonymousRunning: 0,
      queued: limits.queue,
      anonymousQueued: 0,
    });
    const answered = await Promise.all(responses.map(isAnswered));
    expect(answered.filter(Boolean)).toHaveLength(2);
    const refused = await Promise.all(responses.slice(-2));
    for (const response of refused) {
      expectRefused(response, SSR_BUSY_CAUSE.ADMISSION);
      expect((await response.text()).length).toBeLessThan(64);
    }

    // A finished render hands its slot to the first waiting request.
    pages[0]?.finish();
    expect((await responses[0])?.status).toBe(200);
    await (await responses[0])?.text();
    await flush();
    expect(pages).toHaveLength(limits.total + 1);
    expect(admission.state().queued).toBe(limits.queue - 1);

    // The rest of the queue runs out of time and is refused, unrendered.
    clock.advance(SSR_QUEUE_WAIT_MS);
    await flush();
    expect(pages).toHaveLength(limits.total + 1);
    expect(admission.state().queued).toBe(0);
    const timedOut = await Promise.all(responses.slice(limits.total + 1, -2));
    expect(timedOut.map((response) => response.status)).toEqual(
      Array.from({ length: limits.queue - 1 }, () => 503),
    );

    // One count-friendly line per interval; the counts add up to every refusal.
    const lines = refusalLines.map((line) =>
      v.parse(refusalLine, JSON.parse(line)),
    );
    clock.advance(10_000);
    const flushed = refusalLines.map((line) =>
      v.parse(refusalLine, JSON.parse(line)),
    );
    expect(lines[0]).toMatchObject({
      message: "ssr.admission_refused",
      refused: 1,
    });
    expect(flushed.reduce((sum, line) => sum + line.refused, 0)).toBe(
      2 + limits.queue - 1,
    );
    expect(JSON.stringify(flushed)).not.toContain("statutes");

    await settleEverything(responses);
  });

  test("a page asked for without text/html takes a slot like any render", async () => {
    const { serverFetch, settleEverything } = setup();
    const holding = Array.from(
      { length: limits.total + limits.queue },
      async () => await serverFetch(document("/law/cze/statutes/fixture")),
    );
    await flush();
    const bare = await serverFetch(
      new Request("https://stella.test/workspaces", {
        headers: { Accept: "*/*", cookie: "session=fixture" },
      }),
    );
    expect(bare.status).toBe(503);
    expect(pages).toHaveLength(limits.total);
    await settleEverything(holding);
  });

  test("a render that throws returns its slot", async () => {
    const { admission, serverFetch } = setup();
    const response = serverFetch(document("/law/cze/statutes/fixture"));
    await flush();
    pages.splice(0)[0]?.fail(new Error("loader failed"));
    expect((await response).status).toBe(503);
    await (await response).text();
    await flush();
    expect(admission.state().running).toBe(0);
  });

  test("a viewer that leaves keeps the slot taken until the start handler settles, then returns it", async () => {
    const { admission, serverFetch } = setup();
    const viewer = new AbortController();
    const response = serverFetch(
      document("/law/cze/statutes/fixture", { signal: viewer.signal }),
    );
    await flush();
    expect(pages).toHaveLength(1);
    viewer.abort();
    await response;
    await flush();
    // The loaders behind the abandoned request still hold memory.
    expect(admission.state().running).toBe(1);
    pages.splice(0)[0]?.finish();
    await flush();
    expect(admission.state().running).toBe(0);
  });

  test("a render cut off by its deadline keeps the slot until its start handler settles, then returns it", async () => {
    const { admission, serverFetch } = setup();
    jest.useFakeTimers();
    const response = serverFetch(document("/law/cze/statutes/fixture"));
    await flush();
    expect(pages).toHaveLength(1);
    jest.advanceTimersByTime(SSR_LIFETIME_MS);
    await flush();
    expect((await response).status).toBe(503);
    await (await response).text();
    await flush();
    expect(admission.state().running).toBe(1);
    pages.splice(0)[0]?.finish();
    await flush();
    expect(admission.state().running).toBe(0);
  });

  test("a page asked for without HTML is cut off by the same deadline and keeps its slot until its start handler settles", async () => {
    const { admission, serverFetch } = setup();
    jest.useFakeTimers();
    const response = serverFetch(
      new Request("https://stella.test/workspaces", {
        headers: { Accept: "*/*", cookie: "session=fixture" },
      }),
    );
    await flush();
    expect(pages).toHaveLength(1);
    jest.advanceTimersByTime(SSR_LIFETIME_MS);
    await flush();
    expect((await response).status).toBe(503);
    await (await response).text();
    await flush();
    expect(admission.state().running).toBe(1);
    pages.splice(0)[0]?.finish();
    await flush();
    expect(admission.state().running).toBe(0);
  });

  test("a read the page's query client still runs when its render is abandoned stops at the API", async () => {
    const { serverFetch } = setup();
    const callerLeft = Promise.withResolvers<undefined>();
    const arrived = Promise.withResolvers<undefined>();
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        arrived.resolve(undefined);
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
    const queryClient = createAppQueryClient();
    let read: Promise<"read" | "stopped"> | undefined;
    renderThroughCallback = async (renderCallback, request) => {
      const rootRoute = createRootRoute();
      const router = createRouter({
        routeTree: rootRoute,
        context: { queryClient },
        history: createMemoryHistory({
          initialEntries: ["/law/cze/statutes/fixture"],
        }),
        isServer: true,
      });
      await router.load();
      // A read the page started and still waits on as it renders.
      read = queryClient
        .query({
          queryKey: ["law", "streamed"],
          queryFn: async ({ signal }) =>
            await fetch(`http://127.0.0.1:${String(upstream.port)}/`, {
              signal,
            }),
        })
        .then(() => "read" as const)
        // swallow-ok: the test asserts how the read ended, not its error
        .catch((_error: unknown) => "stopped" as const);
      await arrived.promise;
      const rendered = await renderCallback({
        request,
        router,
        responseHeaders: new Headers(),
      });
      return rendered instanceof Response
        ? rendered
        : new Response(null, { status: 500 });
    };
    const viewer = new AbortController();

    const response = await serverFetch(
      document("/law/cze/statutes/fixture", { signal: viewer.signal }),
    );
    viewer.abort();
    expect(response.status).toBe(503);

    await callerLeft.promise;
    expect(await read).toBe("stopped");
    await upstream.stop(true);
  });

  test("health checks, static files, server functions and sitemaps are never queued or refused while renders are saturated", async () => {
    const { admission, serverFetch, settleEverything } = setup();
    const directory = await mkdtemp(path.join(tmpdir(), "render-admission-"));
    const clientDirectoryUrl = pathToFileURL(`${directory}${path.sep}`);
    await Bun.write(new URL("assets/app.js", clientDirectoryUrl), "export {};");
    const runtime = createStartRuntime({
      clientDirectoryUrl,
      handler: { fetch: serverFetch },
    });
    const saturating = Array.from(
      { length: limits.total + limits.queue },
      async () => await runtime.fetch(document("/law/cze/statutes/fixture")),
    );
    await flush();
    expect(admission.state()).toMatchObject({
      running: limits.total,
      queued: limits.queue,
    });

    const health = await runtime.fetch(
      new Request("https://stella.test/health"),
    );
    expect(health.status).toBe(200);
    const asset = await runtime.fetch(
      new Request("https://stella.test/assets/app.js"),
    );
    expect(await asset.text()).toBe("export {};");
    const serverFunction = await runtime.fetch(
      new Request("https://stella.test/_serverFn/fixture", { method: "POST" }),
    );
    expect(await serverFunction.text()).toBe(NON_RENDER_ANSWER);
    const sitemap = await runtime.fetch(
      new Request("https://stella.test/sitemaps/law.xml"),
    );
    expect(await sitemap.text()).toBe(NON_RENDER_ANSWER);
    expect(admission.state()).toMatchObject({
      running: limits.total,
      queued: limits.queue,
    });

    await settleEverything(saturating);
    await rm(directory, { force: true, recursive: true });
  });

  test("anonymous traffic cannot take the slot or the queue places kept for signed-in viewers", async () => {
    const { admission, serverFetch, settleEverything } = setup();
    const statute = "/law/cze/statutes/fixture";
    const anonymous = Array.from(
      { length: limits.anonymous + limits.anonymousQueue },
      async () => await serverFetch(anonymousDocument(statute)),
    );
    await flush();
    // The anonymous share runs, the rest of it waits, and a slot stays free.
    expect(admission.state()).toEqual({
      running: limits.anonymous,
      anonymousRunning: limits.anonymous,
      queued: limits.anonymousQueue,
      anonymousQueued: limits.anonymousQueue,
    });
    expect(admission.state().running).toBeLessThan(limits.total);
    // One more anonymous request is refused although a queue place is free.
    const overflow = await serverFetch(anonymousDocument(statute));
    expect(overflow.status).toBe(503);
    expect(admission.state().queued).toBeLessThan(limits.queue);

    // A signed-in viewer runs in the kept slot, the next one waits in the
    // kept queue place, and only a third finds no room.
    const first = serverFetch(document("/workspaces"));
    await flush();
    expect(pages).toHaveLength(limits.anonymous + 1);
    const second = serverFetch(document("/workspaces"));
    await flush();
    expect(admission.state().queued).toBe(limits.queue);
    expect(await isAnswered(second)).toBe(false);
    const third = await serverFetch(document("/workspaces"));
    expect(third.status).toBe(503);

    // When the signed-in render ends, the signed-in waiter takes its slot
    // ahead of anonymous waiters, which their share still holds back.
    const signedInPage = pages.at(-1);
    signedInPage?.finish();
    await (await first).text();
    await flush();
    expect(pages.at(-1)?.request.headers.get("cookie")).toBe("session=fixture");
    expect(pages).toHaveLength(limits.anonymous + 2);
    expect(admission.state().anonymousQueued).toBe(limits.anonymousQueue);

    await settleEverything([...anonymous, second]);
  });

  test("over a real socket, a HEAD render and a client that disconnects both return their slot", async () => {
    const { admission, serverFetch } = setup();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: serverFetch,
    });
    const origin = `http://127.0.0.1:${String(server.port)}`;

    const head = fetch(`${origin}/law/cze/statutes/fixture`, {
      method: "HEAD",
      headers: { cookie: "session=fixture" },
    });
    await untilState(
      admission,
      "a render to start",
      (state) => state.running === 1,
    );
    pages.splice(0)[0]?.finish();
    expect((await head).status).toBe(200);
    await untilState(
      admission,
      "the slot to return",
      (state) => state.running === 0,
    );

    const client = new AbortController();
    const leaving = fetch(`${origin}/law/cze/statutes/fixture`, {
      headers: { Accept: "text/html", cookie: "session=fixture" },
      signal: client.signal,
      // swallow-ok: the client's own abort is the event under test
    }).catch((_error: unknown) => null);
    await untilState(
      admission,
      "a render to start",
      (state) => state.running === 1,
    );
    client.abort();
    expect(await leaving).toBeNull();
    pages.splice(0)[0]?.finish();
    await untilState(
      admission,
      "the slot to return",
      (state) => state.running === 0,
    );

    await server.stop(true);
  });
});

// Socket I/O moves the admission; it has no event of its own to await.
const untilState = async (
  admission: ReturnType<typeof createSsrAdmission>,
  description: string,
  reached: (
    state: ReturnType<ReturnType<typeof createSsrAdmission>["state"]>,
  ) => boolean,
) => {
  await waitFor(() => (reached(admission.state()) ? true : undefined), {
    description,
  });
};

const STATUTE = "/law/svk/statutes/fixture";

// A refusal: answered at once, retry later, never stored.
const expectRefused = (
  response: Response,
  cause: SsrBusyCause = SSR_BUSY_CAUSE.SHARED_RENDER,
) => {
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe(
    String(SSR_REFUSAL_RETRY_AFTER_SECONDS),
  );
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get(SSR_BUSY_CAUSE_HEADER)).toBe(cause);
};
const sharedPage: PageAnswer = {
  status: 200,
  headers: { [SSR_CACHE_CLASS_HEADER]: "public-indexable" },
};
const sharing = (flightLimits?: SingleFlightLimits) => (now: () => number) =>
  createSingleFlight({ now, limits: flightLimits });

// A read through the web API client that the API refuses.
const refusedRead = async (status: number, headers?: Record<string, string>) =>
  await withTestServerIsomorphicHalf(
    async () =>
      await createWebApiFetcher(
        async () => new Response(null, { status, headers: headers ?? {} }),
      )("https://api.stella.test/v1/law/statutes", {}),
  );
const readOverReaderLimit = async () =>
  await refusedRead(429, {
    [READER_LIMIT_HEADER]: "reached",
    "Retry-After": "37",
  });

/** The headers the edge and the load balancer put on a reader's request. */
const readBy = (reader: string) => ({
  [ORIGIN_VERIFY_HEADER]: "origin-value-of-this-test-0123456789",
  "cloudfront-viewer-address": `${reader}:443`,
  "x-forwarded-for": `${reader}, 192.0.2.10`,
});
const isOverLimit = (viewer: string) =>
  viewer.startsWith("203.0.113.") || viewer.startsWith("2001:db8:");
const answerOf = async (response: Response) => ({
  headers: response.headers,
  status: response.status,
  text: await response.text(),
});
const pageRefused = (read: () => Promise<unknown>): PageAnswer => ({
  status: 503,
  headers: {},
  read,
});

describe("one render for a burst of identical anonymous documents", () => {
  test("a burst shares one render and one slot, every viewer gets the same bytes, and the same document is answered for a few seconds", async () => {
    const { admission, clock, serverFetch, settleEverything, singleFlight } =
      setup({ flights: sharing(), page: sharedPage });
    const burst = Array.from(
      { length: 7 },
      async () => await serverFetch(anonymousDocument(STATUTE)),
    );
    await flush();
    expect(pages).toHaveLength(1);
    expect(admission.state()).toMatchObject({ running: 1, queued: 0 });
    expect(singleFlight.state()).toMatchObject({ flights: 1, waiters: 6 });

    pages[0]?.finish();
    const answered = await Promise.all(burst);
    const bodies = await Promise.all(
      answered.map(async (response) => await response.text()),
    );
    expect(answered.map((response) => response.status)).toEqual(
      Array.from({ length: 7 }, () => 200),
    );
    expect(new Set(bodies)).toEqual(new Set([PAGE_HTML]));
    for (const response of answered) {
      expect(response.headers.get("Cache-Control")).toBe(
        ANONYMOUS_DOCUMENT_CACHE_CONTROL,
      );
    }

    const late = await serverFetch(anonymousDocument(STATUTE));
    expect(await late.text()).toBe(PAGE_HTML);
    expect(pages).toHaveLength(1);
    clock.advance(DEFAULT_SINGLE_FLIGHT_LIMITS.tailMs);
    const after = serverFetch(anonymousDocument(STATUTE));
    await flush();
    expect(pages).toHaveLength(2);
    await settleEverything([after]);
  });

  test("viewers that accept different encodings share one render, each encoded as it asked", async () => {
    const { serverFetch, settleEverything, singleFlight } = setup({
      flights: sharing(),
      page: sharedPage,
    });
    const codings = ["gzip", "br", null, "gzip;q=0"] as const;
    const burst = codings.map(
      async (coding) =>
        await serverFetch(
          anonymousDocument(STATUTE, {
            headers: coding === null ? {} : { "Accept-Encoding": coding },
          }),
        ),
    );
    await flush();
    expect(pages).toHaveLength(1);
    expect(singleFlight.state()).toMatchObject({ flights: 1, waiters: 3 });

    pages[0]?.finish();
    const answered = await Promise.all(burst);
    expect(
      answered.map((response) => response.headers.get("Content-Encoding")),
    ).toEqual(["gzip", "br", null, null]);
    const documents = await Promise.all(
      answered.map(async (response) => {
        const bytes = new Uint8Array(await response.arrayBuffer());
        switch (response.headers.get("Content-Encoding")) {
          case "gzip":
            return new TextDecoder().decode(gunzipSync(bytes));
          case "br":
            return new TextDecoder().decode(brotliDecompressSync(bytes));
          case null:
            return new TextDecoder().decode(bytes);
          default:
            throw new Error("unexpected Content-Encoding");
        }
      }),
    );
    expect(documents).toEqual(codings.map(() => PAGE_HTML));
    for (const response of answered) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Vary")).toBe(
        "Accept-Language, Cookie, Accept-Encoding",
      );
    }
    await settleEverything(burst);
  });

  test("requests with a cookie, an authorization, another language or another host never share", async () => {
    const { admission, serverFetch, settleEverything, singleFlight } = setup({
      flights: sharing(),
      page: sharedPage,
    });
    const variants = [
      anonymousDocument(STATUTE),
      anonymousDocument(STATUTE, { headers: { cookie: "session=fixture" } }),
      anonymousDocument(STATUTE, { headers: { authorization: "Bearer x" } }),
      anonymousDocument(STATUTE, { headers: { "Accept-Language": "sk" } }),
      anonymousDocument(STATUTE, { origin: "https://mirror.stella.test" }),
      anonymousDocument(`${STATUTE}?asOf=2024-01-01`),
      anonymousDocument(STATUTE, {
        headers: {
          "User-Agent": "Googlebot/2.1 (+http://www.google.com/bot.html)",
        },
      }),
      new Request(`https://stella.test${STATUTE}`, {
        method: "HEAD",
        headers: { Accept: "text/html" },
      }),
    ];
    const responses = variants.map(
      async (request) => await serverFetch(request),
    );
    await flush();
    // None waits on another's render: each GET variant leads its own flight
    // (HEAD never shares), and every request is rendering, waiting for a slot
    // or refused by the admission's own limits.
    expect(singleFlight.state()).toMatchObject({ flights: 5, waiters: 0 });
    const refusedNow = (
      await Promise.all(
        responses.map(async (response) => await isAnswered(response)),
      )
    ).filter(Boolean).length;
    expect(pages.length + admission.state().queued + refusedNow).toBe(
      variants.length,
    );
    await settleEverything(responses);
  });

  test("a response that sets a cookie never reaches a second viewer: its waiters are refused", async () => {
    const { serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: { ...sharedPage, setsCookie: true },
    });
    const burst = Array.from(
      { length: 3 },
      async () => await serverFetch(anonymousDocument(STATUTE)),
    );
    await flush();
    pages[0]?.finish();
    const [leader, ...waiters] = await Promise.all(burst);
    expect(pages).toHaveLength(1);
    expect(leader?.headers.get("Set-Cookie")).toBe("render=0");
    for (const waiter of waiters) {
      expectRefused(waiter);
      expect(waiter.headers.get("Set-Cookie")).toBeNull();
    }
    await settleEverything(burst);
  });

  test("rule: an allowlisted redirect or client error reaches concurrent waiters as it is and is never kept, though marked private", async () => {
    const moved = "/law/svk/statutes/fixture-moved";
    const answers: PageAnswer[] = [
      {
        ...sharedPage,
        status: 301,
        headers: { Location: moved },
        noBody: true,
      },
      ...[302, 303, 307, 308].map((status) => ({
        ...sharedPage,
        status,
        headers: { Location: moved },
      })),
      ...[400, 404, 410].map((status) => ({ ...sharedPage, status })),
    ];
    for (const answer of answers) {
      const { clock, serverFetch, settleEverything, singleFlight } = setup({
        flights: sharing(),
        page: answer,
      });
      const burst = Array.from(
        { length: 3 },
        async () => await serverFetch(anonymousDocument(STATUTE)),
      );
      await flush();
      pages[0]?.finish();
      const answered = await Promise.all(burst);
      expect(pages).toHaveLength(1);
      const bodies = await Promise.all(
        answered.map(async (response) => await response.text()),
      );
      for (const response of answered) {
        expect(response.status).toBe(answer.status);
        // The server's policy marks it private; it still reaches the waiters.
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(response.headers.get("Location")).toBe(
          answer.headers["Location"] ?? null,
        );
        expect(response.headers.get("Set-Cookie")).toBeNull();
      }
      expect(new Set(bodies)).toEqual(
        new Set([answer.noBody === true ? "" : PAGE_HTML]),
      );
      expect(singleFlight.state().tailDocuments).toBe(0);
      // Never kept: a later request renders again.
      clock.advance(1);
      const later = serverFetch(anonymousDocument(STATUTE));
      await flush();
      expect(pages).toHaveLength(2);
      await settleEverything([...burst, later]);
    }
  });

  test("rule: a 2xx is shared only when a shared cache may store it, so a private, no-store 200 and a 206 refuse their waiters", async () => {
    const answers: PageAnswer[] = [
      {
        status: 200,
        headers: { [SSR_CACHE_CLASS_HEADER]: "private-no-store" },
      },
      {
        status: 206,
        headers: { [SSR_CACHE_CLASS_HEADER]: "public-indexable" },
      },
    ];
    for (const answer of answers) {
      const { serverFetch, settleEverything, singleFlight } = setup({
        flights: sharing(),
        page: answer,
      });
      const burst = Array.from(
        { length: 3 },
        async () => await serverFetch(anonymousDocument(STATUTE)),
      );
      await flush();
      pages[0]?.finish();
      const [leader, ...waiters] = await Promise.all(burst);
      expect(pages).toHaveLength(1);
      expect(leader?.status).toBe(answer.status);
      for (const response of waiters) {
        expectRefused(response);
      }
      expect(singleFlight.state().tailDocuments).toBe(0);
      await settleEverything(burst);
    }
  });

  test("a degraded public page reaches the viewers already waiting and nobody after them: the next one gets the complete page", async () => {
    const decision = "/law/cze/cases/fixture-court/fixture-decision";
    const { serverFetch, settleEverything, singleFlight } = setup({
      flights: sharing(),
      page: {
        status: 200,
        headers: { [SSR_CACHE_CLASS_HEADER]: "public-degraded" },
      },
    });
    const burst = Array.from(
      { length: 3 },
      async () => await serverFetch(anonymousDocument(decision)),
    );
    await flush();
    pages[0]?.finish();
    const answered = await Promise.all(
      burst.map(async (r) => answerOf(await r)),
    );
    expect(pages).toHaveLength(1);
    for (const { headers, status, text } of answered) {
      expect(status).toBe(200);
      expect(text).toBe(PAGE_HTML);
      expect(headers.get("Cache-Control")).toBe("no-store");
      expect(headers.get("X-Robots-Tag")).toBeNull();
      expect(headers.get(SSR_CACHE_CLASS_HEADER)).toBeNull();
    }
    expect(singleFlight.state().tailDocuments).toBe(0);

    // The read works again: no time passes, and the next viewer renders anew.
    pageAnswer = sharedPage;
    const next = serverFetch(anonymousDocument(decision));
    await flush();
    expect(pages).toHaveLength(2);
    const complete = "<html><body><main>Decision text</main></body></html>";
    pages[1]?.finish(
      new Response(complete).body ?? panic("A text response has a body."),
    );
    const second = await answerOf(await next);
    expect(second.status).toBe(200);
    expect(second.text).toBe(complete);
    expect(second.headers.get("Cache-Control")).toBe(
      ANONYMOUS_DOCUMENT_CACHE_CONTROL,
    );
    expect(second.headers.get("X-Robots-Tag")).toBeNull();
    await settleEverything([]);
  });

  test("rule: a status outside the allowlist refuses its waiters (304, 412, 416 answer the request's own headers; 429 is a refusal; 499 is about the leader's connection)", async () => {
    for (const status of [304, 412, 416, 429, 499]) {
      const { serverFetch, settleEverything } = setup({
        flights: sharing(),
        page: { ...sharedPage, status, noBody: status === 304 },
      });
      const burst = Array.from(
        { length: 3 },
        async () => await serverFetch(anonymousDocument(STATUTE)),
      );
      await flush();
      pages[0]?.finish();
      const [leader, ...waiters] = await Promise.all(burst);
      expect(pages).toHaveLength(1);
      expect(leader?.status).toBe(status);
      for (const response of waiters) {
        expectRefused(response);
      }
      await settleEverything(burst);
    }
  });

  const THREE_READERS = ["203.0.113.1", "198.51.100.1", "198.51.100.2"];

  test("a page that only lacks what its leader was refused reaches nobody else, now or from a cache", async () => {
    const { serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: { ...sharedPage, read: readOverReaderLimit },
    });
    const burst = THREE_READERS.map(
      async (reader) =>
        await serverFetch(
          anonymousDocument(STATUTE, { headers: readBy(reader) }),
        ),
    );
    await flush();
    pageAnswer = sharedPage;
    pages[0]?.finish();
    await flush();
    expect(pages).toHaveLength(2);
    pages[1]?.finish();

    const answered = await Promise.all(burst);
    expect(answered.map((response) => response.status)).toEqual([
      200, 200, 200,
    ]);
    expect(
      answered.map((response) => response.headers.get("Cache-Control")),
    ).toEqual([
      "no-store",
      ANONYMOUS_DOCUMENT_CACHE_CONTROL,
      ANONYMOUS_DOCUMENT_CACHE_CONTROL,
    ]);
    await settleEverything(burst);
  });

  test("a leader refused while their page is already on its way keeps that page to themselves", async () => {
    // A page a cache may store is complete before it is sent; this one streams.
    const missing: PageAnswer = { status: 404, headers: {} };
    const late = Promise.withResolvers<undefined>();
    // A part of the page that is read while the page streams.
    let latePart: Promise<unknown> = Promise.resolve();
    const readLate = async () => {
      await late.promise;
      return await readOverReaderLimit();
    };
    const { serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: {
        ...missing,
        read: async () => {
          latePart = readLate();
          await Promise.resolve();
        },
      },
    });
    const burst = THREE_READERS.map(
      async (reader) =>
        await serverFetch(
          anonymousDocument(STATUTE, { headers: readBy(reader) }),
        ),
    );
    await flush();
    pageAnswer = missing;
    pages[0]?.finish(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode(PAGE_HTML));
          await latePart;
          controller.close();
        },
      }),
    );
    const leader = await burst[0];
    late.resolve(undefined);
    expect(await leader?.text()).toBe(PAGE_HTML);
    await flush();

    expect(pages).toHaveLength(2);
    pages[1]?.finish();
    expect((await Promise.all(burst)).map(({ status }) => status)).toEqual([
      404, 404, 404,
    ]);
    await settleEverything(burst);
  });

  const over = (index: number) => `203.0.113.${index}`;
  const honest = (count: number) =>
    Array.from({ length: count }, (_, index) => `198.51.100.${index + 1}`);
  const times = (count: number, reader: string) =>
    Array.from({ length: count }, () => reader);
  // The two over-limit answers: their own (429) and the common one (503).
  const PAGE = [200, null] as const;
  const OWN_LIMIT = [429, "37"] as const;
  const BUSY = [503, String(SSR_REFUSAL_RETRY_AFTER_SECONDS)] as const;

  test.each([
    {
      name: "one reader over their limit costs one render",
      readers: times(65, over(1)),
      renders: 1,
      answers: honest(65).map(() => OWN_LIMIT),
    },
    {
      name: "one network of IPv6 addresses is one reader",
      readers: ["2001:db8:0:1::1", "2001:db8:0:1::2", "2001:db8:0:1:9::3"],
      renders: 1,
      answers: [OWN_LIMIT, OWN_LIMIT, OWN_LIMIT],
    },
    {
      name: "the others share one more render behind one over their limit",
      readers: [over(1), ...honest(64)],
      renders: 2,
      answers: [OWN_LIMIT, ...honest(64).map(() => PAGE)],
    },
    {
      name: "requests that name no reader share it as well",
      readers: [over(1), ...times(3, "")],
      renders: 2,
      answers: [OWN_LIMIT, PAGE, PAGE, PAGE],
    },
    {
      name: "a refused reader never leads again",
      readers: [...times(6, over(1)), ...honest(3)],
      renders: 2,
      answers: [
        ...honest(6).map(() => OWN_LIMIT),
        ...honest(3).map(() => PAGE),
      ],
    },
    {
      name: "a reader within their limit leads for everybody",
      readers: [...honest(4), over(1), over(2), over(3)],
      renders: 1,
      answers: honest(7).map(() => PAGE),
    },
    {
      name: "two readers over their limits still leave the others a page",
      readers: [over(1), over(2), ...honest(4)],
      renders: 3,
      answers: [OWN_LIMIT, OWN_LIMIT, ...honest(4).map(() => PAGE)],
    },
    {
      name: "three readers over their limits end the attempts",
      readers: [over(1), over(2), over(3), ...honest(4), over(2)],
      renders: 3,
      answers: [
        OWN_LIMIT,
        OWN_LIMIT,
        OWN_LIMIT,
        ...honest(4).map(() => BUSY),
        OWN_LIMIT,
      ],
    },
  ])("$name", async ({ answers, readers, renders }) => {
    const { serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: ({ headers }) =>
        isOverLimit(headers.get("cloudfront-viewer-address") ?? "")
          ? pageRefused(readOverReaderLimit)
          : sharedPage,
    });
    const burst = readers.map(
      async (reader) =>
        await serverFetch(
          anonymousDocument(STATUTE, { headers: readBy(reader) }),
        ),
    );
    // Read to the end, each answer returns its slot.
    const read = burst.map(async (response) => {
      const { headers, status, text } = await answerOf(await response);
      expect([...headers.values(), text].join("\n")).not.toMatch(
        /203\.0\.113|198\.51\.100|2001:db8/u,
      );
      if (status === OWN_LIMIT[0]) {
        // The page itself, in the reader's language, for every request.
        expect(text).toBe(PAGE_HTML);
        expect(headers.get("Content-Type")).toStartWith("text/html");
        expect(headers.get("Cache-Control")).toBe("no-store");
      }
      return [status, headers.get("Retry-After")];
    });
    await flush();
    for (let finished = 0; finished < pages.length; finished += 1) {
      pages.at(finished)?.finish();
      await flush();
    }

    expect(await Promise.all(read)).toEqual(
      answers.map(([status, retryAfter]) => [status, retryAfter]),
    );
    expect(pages).toHaveLength(renders);
    await settleEverything(burst);
  });

  // The refused leader, another request of theirs, and another reader.
  const REFUSED_TWICE_AND_ANOTHER = [over(1), over(1), "198.51.100.1"];
  const failingForOverLimit = () =>
    setup({
      flights: sharing(),
      page: ({ headers }) =>
        isOverLimit(headers.get("cloudfront-viewer-address") ?? "")
          ? pageRefused(readOverReaderLimit)
          : sharedPage,
    });

  test.each([
    { ending: "completes", status: 429, text: PAGE_HTML },
    {
      ending: "ends early",
      status: 429,
      text: "Too many requests, retry later.\n",
    },
  ])(
    "other readers do not wait for a refused page; when it $ending, its own reader is answered",
    async ({ ending, status, text }) => {
      const { serverFetch, settleEverything } = failingForOverLimit();
      const burst = REFUSED_TWICE_AND_ANOTHER.map(
        async (reader) =>
          await serverFetch(
            anonymousDocument(STATUTE, { headers: readBy(reader) }),
          ),
      );
      await flush();
      const end = Promise.withResolvers<undefined>();
      pages[0]?.finish(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(PAGE_HTML));
            await end.promise;
            if (ending === "completes") {
              controller.close();
              return;
            }
            controller.error(new DOMException("ended", "AbortError"));
          },
        }),
      );
      await flush();
      expect(pages).toHaveLength(2);
      pages[1]?.finish();
      const [, sameReader, otherReader] = burst;
      expect((await otherReader)?.status).toBe(200);

      end.resolve(undefined);
      const answer = await sameReader;
      expect(answer?.status).toBe(status);
      expect(answer?.headers.get("Retry-After")).toBe("37");
      expect(await answer?.text()).toBe(text);
      await settleEverything(burst);
    },
  );

  test.each([
    { name: "sets a cookie", answer: { setsCookie: true } },
    {
      name: "depends on another request header",
      answer: { headers: { Vary: "User-Agent" } },
    },
  ])(
    "a refused page that $name stays with its own request",
    async ({ answer }) => {
      const { serverFetch, settleEverything } = setup({
        flights: sharing(),
        page: { ...pageRefused(readOverReaderLimit), ...answer },
      });
      const burst = times(2, over(1)).map(
        async (reader) =>
          await serverFetch(
            anonymousDocument(STATUTE, { headers: readBy(reader) }),
          ),
      );
      await flush();
      pages[0]?.finish();
      const [own, waiter] = await Promise.all(burst);
      expect(await own?.text()).toBe(PAGE_HTML);
      expect(waiter?.status).toBe(429);
      expect(waiter?.headers.get("Retry-After")).toBe("37");
      expect(waiter?.headers.get("Set-Cookie")).toBeNull();
      expect(await waiter?.text()).not.toBe(PAGE_HTML);
      expect(pages).toHaveLength(1);
      await settleEverything(burst);
    },
  );

  test("a refused page nobody else waits for is read only as its viewer reads it", async () => {
    const { serverFetch, settleEverything } = failingForOverLimit();
    const alone = serverFetch(
      anonymousDocument(STATUTE, { headers: readBy(over(1)) }),
    );
    await flush();
    const CHUNKS = 200;
    let sent = 0;
    pages[0]?.finish(
      new ReadableStream<Uint8Array>({
        pull: (controller) => {
          sent += 1;
          controller.enqueue(new TextEncoder().encode("<p>part</p>"));
          if (sent === CHUNKS) {
            controller.close();
          }
        },
      }),
    );
    const answer = await alone;
    // Time enough for a second reader of the page to reach its end.
    for (let chunk = 0; chunk < CHUNKS; chunk += 1) {
      await flush();
    }
    expect(sent).toBeLessThan(CHUNKS / 10);
    await answer.text();
    expect(sent).toBe(CHUNKS);
    await settleEverything([alone]);
  });

  test("a request that never shares tells its reader about their limit too", async () => {
    const { serverFetch, settleEverything } = failingForOverLimit();
    const head = serverFetch(
      new Request(`https://stella.test${STATUTE}`, {
        method: "HEAD",
        headers: { Accept: "text/html", ...readBy(over(1)) },
      }),
    );
    await flush();
    pages[0]?.finish();
    const { headers, status } = await head;
    expect(status).toBe(429);
    expect(headers.get("Retry-After")).toBe("37");
    expect(headers.get("Cache-Control")).toBe("no-store");
    await settleEverything([head]);
  });

  test.each([
    ["the common limit is reached", 503],
    ["the web server itself is over a limit", 429],
  ])("when %s, a burst still costs one render", async (_name, apiStatus) => {
    const { serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: pageRefused(async () => await refusedRead(apiStatus)),
    });
    const burst = Array.from(
      { length: 6 },
      async () => await serverFetch(anonymousDocument(STATUTE)),
    );
    await flush();
    pages[0]?.finish();
    const [leader, ...waiters] = await Promise.all(burst);
    expect(pages).toHaveLength(1);
    expect(leader?.status).toBe(503);
    for (const response of waiters) {
      expectRefused(response);
    }
    await settleEverything(burst);
  });

  test("rule: a failure status refuses its waiters", async () => {
    const { serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: { ...sharedPage, status: 500 },
    });
    const burst = Array.from(
      { length: 3 },
      async () => await serverFetch(anonymousDocument(STATUTE)),
    );
    await flush();
    pages[0]?.finish();
    const [leader, ...waiters] = await Promise.all(burst);
    expect(pages).toHaveLength(1);
    expect(leader?.status).toBe(500);
    for (const response of waiters) {
      expectRefused(response);
    }
    await settleEverything(burst);
  });

  test("a document over the byte cap reaches its leader whole and refuses its waiters", async () => {
    const { serverFetch, settleEverything, singleFlight } = setup({
      flights: sharing({
        ...DEFAULT_SINGLE_FLIGHT_LIMITS,
        maxBufferBytes: PAGE_HTML.length - 1,
      }),
      page: sharedPage,
    });
    const burst = Array.from(
      { length: 3 },
      async () => await serverFetch(anonymousDocument(STATUTE)),
    );
    await flush();
    pages[0]?.finish();
    const [leader, ...waiters] = await Promise.all(burst);
    expect(await leader?.text()).toBe(PAGE_HTML);
    for (const response of waiters) {
      expectRefused(response);
    }
    expect(pages).toHaveLength(1);
    expect(singleFlight.state().tailDocuments).toBe(0);
    await settleEverything(burst);
  });

  test("a leader cut off by the render deadline refuses its waiters at once", async () => {
    const { serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: sharedPage,
    });
    jest.useFakeTimers();
    const burst = Array.from(
      { length: 3 },
      async () => await serverFetch(anonymousDocument(STATUTE)),
    );
    await flush();
    jest.advanceTimersByTime(SSR_LIFETIME_MS);
    await flush();
    const [leader, ...waiters] = await Promise.all(burst);
    expect(leader?.status).toBe(503);
    for (const response of waiters) {
      expectRefused(response);
    }
    expect(pages).toHaveLength(1);
    await settleEverything(burst);
  });

  test.each(["public-indexable", "public-degraded"])(
    "a %s page cut off by the deadline mid-body never reaches its waiters as a whole page",
    async (cacheClass) => {
      const { serverFetch, settleEverything, singleFlight } = setup({
        flights: sharing(),
        page: {
          status: 200,
          headers: { [SSR_CACHE_CLASS_HEADER]: cacheClass },
        },
      });
      jest.useFakeTimers();
      const burst = Array.from(
        { length: 3 },
        async () => await serverFetch(anonymousDocument(STATUTE)),
      );
      await flush();
      let body: ReadableStreamDefaultController<Uint8Array> | undefined;
      pages[0]?.finish(
        new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller;
            controller.enqueue(new TextEncoder().encode("<html><body>"));
          },
        }),
      );
      await flush();
      jest.advanceTimersByTime(SSR_LIFETIME_MS);
      await flush();
      // React ends a render the deadline stopped as if it were complete.
      body?.close();
      await flush();
      const [, ...waiters] = await Promise.all(burst);
      for (const response of waiters) {
        expectRefused(response);
      }
      expect(pages).toHaveLength(1);
      expect(singleFlight.state().tailDocuments).toBe(0);
      await settleEverything(burst);
    },
  );

  test("a leader the admission refuses refuses its waiters at once, and none renders", async () => {
    const { admission, clock, serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: sharedPage,
    });
    // Every slot and every queue place is taken by signed-in renders.
    const holding = Array.from(
      { length: limits.total + limits.queue },
      async () => await serverFetch(document("/workspaces")),
    );
    await flush();
    expect(admission.state()).toMatchObject({
      running: limits.total,
      queued: limits.queue,
    });
    const rendersBefore = pages.length;
    const burst = Array.from(
      { length: 3 },
      async () => await serverFetch(anonymousDocument(STATUTE)),
    );
    await flush();
    const [leader, ...waiters] = await Promise.all(burst);
    expect(leader?.headers.get(SSR_BUSY_CAUSE_HEADER)).toBe(
      SSR_BUSY_CAUSE.ADMISSION,
    );
    for (const response of waiters) {
      expectRefused(response);
    }
    expect(pages).toHaveLength(rendersBefore);
    clock.advance(SSR_QUEUE_WAIT_MS);
    await settleEverything([...holding, ...burst]);
  });

  test("a leader whose document breaks mid-body refuses its waiters", async () => {
    const { serverFetch, settleEverything, singleFlight } = setup({
      flights: sharing(),
      page: { ...sharedPage, cutsBody: true },
    });
    const burst = Array.from(
      { length: 3 },
      async () => await serverFetch(anonymousDocument(STATUTE)),
    );
    await flush();
    pages[0]?.finish();
    const [, ...waiters] = await Promise.all(burst);
    for (const response of waiters) {
      expectRefused(response);
    }
    expect(pages).toHaveLength(1);
    expect(singleFlight.state().tailDocuments).toBe(0);
    await settleEverything(burst);
  });

  test("a viewer already gone when it arrives does not keep the shared render alive", async () => {
    const { serverFetch, settleEverything, singleFlight } = setup({
      flights: sharing(),
      page: sharedPage,
    });
    const first = new AbortController();
    const leading = serverFetch(
      anonymousDocument(STATUTE, { signal: first.signal }),
    );
    await flush();
    const gone = new AbortController();
    gone.abort();
    const late = await serverFetch(
      anonymousDocument(STATUTE, { signal: gone.signal }),
    );
    expect(late.status).toBe(499);
    expect(singleFlight.state().waiters).toBe(0);
    first.abort();
    await flush();
    expect(pages[0]?.request.signal.aborted).toBe(true);
    await settleEverything([leading]);
  });

  test("a request arriving after every viewer left leads a new render instead of joining the abandoned one", async () => {
    const { serverFetch, settleEverything, singleFlight } = setup({
      flights: sharing(),
      page: sharedPage,
    });
    const first = new AbortController();
    const leading = serverFetch(
      anonymousDocument(STATUTE, { signal: first.signal }),
    );
    await flush();
    first.abort();
    // Arrives while the abandoned render is still ending.
    expect(singleFlight.state().flights).toBe(0);
    const late = serverFetch(anonymousDocument(STATUTE));
    await flush();
    expect(pages[0]?.request.signal.aborted).toBe(true);
    expect(pages).toHaveLength(2);
    pages[1]?.finish();
    expect(await (await late).text()).toBe(PAGE_HTML);
    await settleEverything([leading, late]);
  });

  test("the shared render stops only when every viewer has left", async () => {
    const { serverFetch, settleEverything } = setup({
      flights: sharing(),
      page: sharedPage,
    });
    const first = new AbortController();
    const second = new AbortController();
    const leading = serverFetch(
      anonymousDocument(STATUTE, { signal: first.signal }),
    );
    const waiting = serverFetch(
      anonymousDocument(STATUTE, { signal: second.signal }),
    );
    await flush();
    expect(pages).toHaveLength(1);
    const render = pages[0]?.request.signal;

    first.abort();
    await flush();
    expect(render?.aborted).toBe(false);
    second.abort();
    await flush();
    expect(render?.aborted).toBe(true);
    await settleEverything([leading, waiting]);
  });
});
