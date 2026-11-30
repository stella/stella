import { createElement } from "react";

import type * as StartServerExports from "@tanstack/react-start/server";
import type { ServerEntry } from "@tanstack/react-start/server-entry";
import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as v from "valibot";

import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { createStartRuntime } from "@stll/start-runtime";

import {
  createSsrAdmission,
  createSsrRefusalLog,
  SSR_QUEUE_WAIT_MS,
  SSR_REFUSAL_RETRY_AFTER_SECONDS,
  ssrAdmissionLimitsFor,
} from "./ssr-admission";
import type { ScheduleTimeout } from "./ssr-admission";

// The real server entry, with the start handler replaced by pages the test
// finishes by hand, and the admission on a clock the test advances.

const BOUND = 3;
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
  return { schedule, advance };
};

type Page = {
  request: Request;
  /** Ends the page's loaders and answers with a document. */
  finish: () => void;
  /** Ends the page's loaders with a failure. */
  fail: (error: unknown) => void;
};

const pages: Page[] = [];
// A page whose loaders run until the test finishes it, whatever its signal
// says: the shape of a loader read that does not observe the request abort.
const renderPage = async (request: Request): Promise<Response> => {
  const done = Promise.withResolvers<Response>();
  pages.push({
    request,
    finish: () =>
      done.resolve(
        new Response("<html><body><main>Statute</main></body></html>", {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
    fail: (error) => done.reject(error),
  });
  return await done.promise;
};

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
      createStartHandler: () => renderPage,
      StartServer: () => createElement("div"),
    }) satisfies Pick<
      typeof StartServerExports,
      "createStartHandler" | "StartServer"
    >,
);
const { createServerFetch } = await import("@/server");
const serverFetch = createServerFetch(admission);

const document = (pathname: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Accept", "text/html");
  headers.set("cookie", "session=fixture");
  return new Request(`https://stella.test${pathname}`, { ...init, headers });
};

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
      await response.body.cancel();
    }
  }
  await flush();
  expect(admission.state()).toEqual({
    running: 0,
    anonymousRunning: 0,
    queued: 0,
  });
};

afterEach(() => {
  restoreRealTimers();
});

describe("render admission in the server entry", () => {
  test("bound renders run, a bounded queue waits, and the rest are refused at once without rendering", async () => {
    refusalLines.length = 0;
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
    });
    const answered = await Promise.all(responses.map(isAnswered));
    expect(answered.filter(Boolean)).toHaveLength(2);
    const refused = await Promise.all(responses.slice(-2));
    for (const response of refused) {
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe(
        String(SSR_REFUSAL_RETRY_AFTER_SECONDS),
      );
      expect(response.headers.get("Cache-Control")).toBe("no-store");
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
    const response = serverFetch(document("/law/cze/statutes/fixture"));
    await flush();
    pages.splice(0)[0]?.fail(new Error("loader failed"));
    expect((await response).status).toBe(503);
    await (await response).text();
    await flush();
    expect(admission.state().running).toBe(0);
  });

  test("a viewer that leaves keeps the slot taken until the page's loaders settle, then returns it", async () => {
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

  test("a render cut off by its deadline keeps the slot until its loaders settle, then returns it", async () => {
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

  test("health checks, static files, server functions and sitemaps are never queued or refused while renders are saturated", async () => {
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
});
