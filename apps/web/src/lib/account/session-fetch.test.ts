import { panic } from "better-result";
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import type { Scheduler } from "fast-check";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
import type { PageMember } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { assertProperty } from "@stll/property-testing";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { AUTH_REQUEST_TIMEOUT_MS } from "@/boot-prefetch";
import { claimPage, setPageHost } from "@/lib/account/page-document";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
import {
  isStoredSessionGone,
  pageMoveFetch,
  sessionChangeFetch,
  sessionFetch,
} from "@/lib/account/session-fetch";

const ORIGIN = "https://api.example.test";
const TIMEOUT = { type: "total", ms: 30_000 } as const;
const ADA: PageMember = { userId: "ada", organizationId: "first" };

const SESSION_READ = "/api/auth/get-session";

const originalFetch = globalThis.fetch;

const pathOf = (input: string | URL | Request) =>
  new URL(input instanceof Request ? input.url : input).pathname;

/** A document of `member`, whose session is read elsewhere. */
const openPageOf = (member: PageMember) => {
  setPageHost(testPageHost());
  claimPage(member);
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  setPageHost(null);
  Reflect.deleteProperty(navigator, "locks");
});

/** The browser's lock manager, for the two modes the owner asks for. */
const installWebLocks = () => {
  type Waiting = { shared: boolean; start: () => void };
  const waiting: Waiting[] = [];
  let shared = 0;
  let exclusive = false;
  const admit = () => {
    for (let next = waiting.at(0); next !== undefined; next = waiting.at(0)) {
      if (exclusive || (!next.shared && shared > 0)) {
        return;
      }
      waiting.shift();
      if (next.shared) {
        shared += 1;
      } else {
        exclusive = true;
      }
      next.start();
    }
  };
  const request = async (
    _name: string,
    options: { mode?: "shared" | "exclusive" },
    run: () => unknown,
  ) => {
    const isShared = options.mode === "shared";
    await new Promise<void>((resolve) => {
      waiting.push({ shared: isShared, start: resolve });
      admit();
    });
    try {
      return await run();
    } finally {
      if (isShared) {
        shared -= 1;
      } else {
        exclusive = false;
      }
      admit();
    }
  };
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request },
  });
};

/** What becomes of the session while the page's writes are on their way. */
const CHANGES = {
  /** Two-factor turned on or off: the same member under a new session. */
  replaced: ADA,
  /** Another organization opened in another tab, and the session replaced. */
  otherOrganization: { userId: "ada", organizationId: "second" },
  otherMember: { userId: "bob", organizationId: "first" },
  signedOut: null,
} as const satisfies Record<string, PageMember | null>;

/**
 * A server and the browser's one cookie. Each request reads the cookie when it
 * leaves; the scheduler decides when it reaches the server and when its answer
 * is back.
 */
const installNetwork = (
  scheduler: Pick<Scheduler, "schedule">,
  change: PageMember | null,
) => {
  const sessions = new Map<string, PageMember>([["session-1", ADA]]);
  let cookie = "session-1";
  const sends = new Map<string, (PageMember | undefined)[]>();
  let sessionReads = 0;

  const serve = (path: string, sent: string, named: Headers): Response => {
    const member = sessions.get(sent);
    if (path === SESSION_READ) {
      sessionReads += 1;
      return member === undefined
        ? Response.json(null, { headers: { [SESSION_REFUSED_HEADER]: "1" } })
        : Response.json({
            user: { id: member.userId },
            session: { activeOrganizationId: member.organizationId },
          });
    }
    const isLeftBehind =
      member !== undefined &&
      named.has(PAGE_USER_HEADER) &&
      (named.get(PAGE_USER_HEADER) !== member.userId ||
        named.get(PAGE_ORGANIZATION_HEADER) !== member.organizationId);
    if (path !== "/change") {
      const servedFor = isLeftBehind ? undefined : member;
      sends.set(path, [...(sends.get(path) ?? []), servedFor]);
    }
    if (isLeftBehind) {
      return Response.json(
        { code: PAGE_MEMBER_CHANGED_CODE },
        {
          status: 412,
          headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE },
        },
      );
    }
    if (member === undefined) {
      return Response.json(
        { code: "permission_denied" },
        { status: 401, headers: { [SESSION_REFUSED_HEADER]: "1" } },
      );
    }
    if (path !== "/change") {
      return Response.json({ written: path });
    }
    sessions.delete(sent);
    if (change !== null) {
      sessions.set("session-2", change);
    }
    return Response.json({ cookie: "session-2" });
  };

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const pathname = pathOf(input);
      const sent = cookie;
      const { headers } = new Request(input, init);
      await scheduler.schedule(Promise.resolve(), `${pathname} arrives`);
      const answer = serve(pathname, sent, headers);
      await scheduler.schedule(Promise.resolve(), `${pathname} is answered`);
      if (pathname === "/change") {
        cookie = "session-2";
      }
      return answer;
    },
    { preconnect: originalFetch.preconnect },
  );
  return { sends, sessionReads: () => sessionReads };
};

const write = async (path: string) =>
  await sessionFetch(`${ORIGIN}${path}`, {
    method: "POST",
    body: path,
    timeout: TIMEOUT,
  });

type RunOptions = {
  scheduler: Scheduler;
  change: PageMember | null;
  writes: number;
};

/** Sends the writes and one change of the session in whatever order. */
const runChange = async ({ scheduler, change, writes }: RunOptions) => {
  openPageOf(ADA);
  const network = installNetwork(scheduler, change);
  const answers = new Map<string, Response>();
  let sessionRead: Response | undefined;
  const started = [
    SESSION_READ,
    ...Array.from({ length: writes }, (_, index) => `/write-${String(index)}`),
    "/change",
  ].map(async (path) => {
    await scheduler.schedule(Promise.resolve(), `${path} starts`);
    if (path === "/change") {
      await sessionChangeFetch(`${ORIGIN}${path}`, {
        method: "POST",
        timeout: TIMEOUT,
      });
      return;
    }
    if (path === SESSION_READ) {
      sessionRead = await sessionFetch(`${ORIGIN}${path}`, {
        timeout: TIMEOUT,
      });
      return;
    }
    answers.set(path, await write(path));
  });
  await scheduler.waitFor(Promise.all(started));
  return {
    answers,
    sessionRead: sessionRead ?? panic("The session must be read"),
    ...network,
  };
};

describe.each(["with Web Locks", "on plain HTTP"])(
  "requests on their way while the session changes, %s",
  (origin) => {
    const prepare = () => {
      if (origin === "with Web Locks") {
        installWebLocks();
      }
    };

    test("every write arrives once when the same member's session was replaced", async () => {
      prepare();
      await assertProperty(
        "every write arrives once when the same member's session was replaced",
        fc.property(
          fc.scheduler(),
          fc.integer({ min: 1, max: 4 }),
          async (scheduler, writes) => {
            const { answers, sends, sessionRead } = await runChange({
              scheduler,
              change: CHANGES.replaced,
              writes,
            });
            // The page never reads that nobody is signed in.
            expect(await sessionRead.json()).toEqual({
              user: { id: ADA.userId },
              session: { activeOrganizationId: ADA.organizationId },
            });
            expect(answers.size).toBe(writes);
            for (const [path, answer] of answers) {
              expect(answer.status).toBe(200);
              expect(await answer.json()).toEqual({ written: path });
              const received = sends.get(path) ?? [];
              expect(received.length).toBeLessThanOrEqual(2);
              expect(received.filter(Boolean)).toEqual([ADA]);
            }
          },
        ),
        { numRuns: 100 },
      );
    });

    test("a write runs for the page's member alone, and a refusal stands", async () => {
      prepare();
      await assertProperty(
        "a write runs for the page's member alone, and a refusal stands",
        fc.property(
          fc.scheduler(),
          fc.integer({ min: 1, max: 4 }),
          fc.constantFrom(
            CHANGES.otherOrganization,
            CHANGES.otherMember,
            CHANGES.signedOut,
          ),
          async (scheduler, writes, change) => {
            const { answers, sends } = await runChange({
              scheduler,
              change,
              writes,
            });
            for (const [path, answer] of answers) {
              const received = sends.get(path) ?? [];
              expect(received).toHaveLength(1);
              const [served] = received;
              if (served !== undefined) {
                expect(served).toEqual(ADA);
                expect(answer.status).toBe(200);
              } else if (change === null) {
                expect(answer.status).toBe(401);
              } else {
                expect([401, 412]).toContain(answer.status);
              }
            }
          },
        ),
        { numRuns: 100 },
      );
    });
  },
);

/** Answers every request at once. */
const immediately = {
  schedule: async <T>(task: PromiseLike<T>) => await task,
};

const endSession = async () => {
  const network = installNetwork(immediately, CHANGES.signedOut);
  await sessionChangeFetch(`${ORIGIN}/change`, {
    method: "POST",
    timeout: TIMEOUT,
  });
  return network;
};

test("requests refused together read the session once", async () => {
  openPageOf(ADA);
  const { sends, sessionReads } = await endSession();

  const answers = await Promise.all(
    ["/write-1", "/write-2", "/write-3"].map(write),
  );

  expect(answers.map(({ status }) => status)).toEqual([401, 401, 401]);
  expect([...sends.values()].map((received) => received.length)).toEqual([
    1, 1, 1,
  ]);
  expect(sessionReads()).toBe(1);
  expect(await answers.at(0)?.json()).toEqual({ code: "permission_denied" });
});

test("a visitor's request, and one without the cookie, keep their refusal", async () => {
  const visitor = await endSession();
  expect((await write("/visitor")).status).toBe(401);
  expect(visitor.sessionReads()).toBe(0);

  openPageOf(ADA);
  const anonymous = await endSession();
  const answer = await sessionFetch(`${ORIGIN}/anonymous`, {
    credentials: "omit",
    timeout: TIMEOUT,
  });
  expect(answer.status).toBe(401);
  expect(anonymous.sessionReads()).toBe(0);
});

test("a request with the session follows no redirect, whatever its caller asks", async () => {
  const redirects: (RequestRedirect | undefined)[] = [];
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      redirects.push(init?.redirect);
      return Response.json(null);
    },
    { preconnect: originalFetch.preconnect },
  );
  for (const member of [null, ADA]) {
    if (member !== null) {
      openPageOf(member);
    }
    for (const send of [sessionFetch, sessionChangeFetch, pageMoveFetch]) {
      await send(`${ORIGIN}/stored`, { redirect: "follow", timeout: TIMEOUT });
    }
  }
  expect(redirects).toEqual(Array.from({ length: 6 }, () => "error"));
});

test("a refusal the server did not mark is left alone", async () => {
  openPageOf(ADA);
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests += 1;
      return Response.json({ code: "permission_denied" }, { status: 401 });
    },
    { preconnect: originalFetch.preconnect },
  );

  expect((await write("/write")).status).toBe(401);
  expect(requests).toBe(1);
});

test("a session that cannot be read fails the request instead of ending it", async () => {
  openPageOf(ADA);
  let closed = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) =>
      pathOf(input) === SESSION_READ
        ? new Response(null, { status: 503 })
        : new Response(
            new ReadableStream({
              cancel: async () => {
                closed += 1;
                return await Promise.reject(new Error("Already gone"));
              },
            }),
            { status: 401, headers: { [SESSION_REFUSED_HEADER]: "1" } },
          ),
    { preconnect: originalFetch.preconnect },
  );

  expect(await failureOf(write("/write"))).toHaveProperty(
    "_tag",
    "SessionReadError",
  );
  // Nobody receives the refusal, so its body is not left open.
  expect(closed).toBe(1);
});

test.each(["with Web Locks", "on plain HTTP"])(
  "a change that does not end holds a refused request for a limited time, %s",
  async (origin) => {
    if (origin === "with Web Locks") {
      installWebLocks();
    }
    openPageOf(ADA);
    const { sessionReads } = await endSession();
    const network = globalThis.fetch;
    const change = Promise.withResolvers<Response>();
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) =>
        pathOf(input) === "/change"
          ? await change.promise
          : await network(input, init),
      { preconnect: originalFetch.preconnect },
    );
    jest.useFakeTimers();
    try {
      const changed = sessionChangeFetch(`${ORIGIN}/change`, {
        method: "POST",
        timeout: TIMEOUT,
      });
      const refused = write("/write");
      for (let step = 0; step < 50; step += 1) {
        await Promise.resolve();
      }
      expect(sessionReads()).toBe(0);

      jest.advanceTimersByTime(AUTH_REQUEST_TIMEOUT_MS + 2000);
      expect((await refused).status).toBe(401);
      expect(sessionReads()).toBe(1);

      change.resolve(Response.json({}));
      expect((await changed).status).toBe(200);
    } finally {
      restoreRealTimers();
    }
  },
);

test.each(["with Web Locks", "on plain HTTP"])(
  "whether the session is gone is asked after a change under way, %s",
  async (origin) => {
    if (origin === "with Web Locks") {
      installWebLocks();
    }
    openPageOf(ADA);
    const change = Promise.withResolvers<Response>();
    let reads = 0;
    let isStored = false;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        if (pathOf(input) === "/change") {
          return await change.promise;
        }
        reads += 1;
        return Response.json(
          null,
          isStored ? undefined : { headers: { [SESSION_REFUSED_HEADER]: "1" } },
        );
      },
      { preconnect: originalFetch.preconnect },
    );
    const changed = sessionChangeFetch(`${ORIGIN}/change`, {
      method: "POST",
      timeout: TIMEOUT,
    });
    const gone = isStoredSessionGone();
    for (let step = 0; step < 50; step += 1) {
      await Promise.resolve();
    }
    expect(reads).toBe(0);

    isStored = true;
    change.resolve(Response.json({}));
    await changed;
    expect(await gone).toBe(false);
    isStored = false;
    expect(await isStoredSessionGone()).toBe(true);
  },
);

/** The page's request is refused; the member is still signed in. */
const refuseOnce = ({ onRead }: { onRead: () => Promise<unknown> }) => {
  openPageOf(ADA);
  const sent: { path: string; init: RequestInit | undefined }[] = [];
  let closed = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = pathOf(input);
      if (path === SESSION_READ) {
        await onRead();
        return Response.json({
          user: { id: ADA.userId },
          session: { activeOrganizationId: ADA.organizationId },
        });
      }
      const isFirst = !sent.some((request) => request.path === path);
      sent.push({ path, init });
      return isFirst
        ? new Response(
            new ReadableStream({
              cancel: () => {
                closed += 1;
              },
            }),
            { status: 401, headers: { [SESSION_REFUSED_HEADER]: "1" } },
          )
        : Response.json({ written: path });
    },
    { preconnect: originalFetch.preconnect },
  );
  return { sent, closed: () => closed };
};

const failureOf = async (request: Promise<unknown>) =>
  await request.then(
    () => panic("The request must fail"),
    (error: unknown) => error,
  );

test("a caller that gives up stops waiting, and the others go on", async () => {
  const reading = Promise.withResolvers<undefined>();
  const answered = Promise.withResolvers<undefined>();
  const { sent, closed } = refuseOnce({
    onRead: async () => {
      reading.resolve(undefined);
      await answered.promise;
    },
  });
  const caller = new AbortController();
  const given = sessionFetch(`${ORIGIN}/given-up`, {
    signal: caller.signal,
    timeout: TIMEOUT,
  });
  const asRequest = sessionFetch(
    new Request(`${ORIGIN}/given-up-request`, { signal: caller.signal }),
    { timeout: TIMEOUT },
  );
  const kept = write("/kept");
  await reading.promise;

  caller.abort(new DOMException("The page moved on", "AbortError"));
  for (const request of [given, asRequest]) {
    expect(await failureOf(request)).toHaveProperty("name", "AbortError");
  }
  expect(closed()).toBe(2);

  answered.resolve(undefined);
  expect(await (await kept).json()).toEqual({ written: "/kept" });
  expect(sent.map(({ path }) => path).toSorted()).toEqual([
    "/given-up",
    "/given-up-request",
    "/kept",
    "/kept",
  ]);
});

test("the time a caller gives a request covers the wait and the second send", async () => {
  const waitedMs = TIMEOUT.ms / 4;
  let now = 1000;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    const { sent } = refuseOnce({
      onRead: async () => {
        now += waitedMs;
        await Promise.resolve();
      },
    });
    expect((await write("/write")).status).toBe(200);
    expect(sent.map(({ init }) => init)).toMatchObject([
      { timeoutMs: TIMEOUT.ms },
      { timeoutMs: TIMEOUT.ms - waitedMs },
    ]);

    // A limit on the headers stays one: it does not cut a long answer.
    const headers = { type: "headers", ms: TIMEOUT.ms } as const;
    await sessionFetch(`${ORIGIN}/long`, { timeout: headers });
    expect(
      sent.filter(({ path }) => path === "/long").map(({ init }) => init),
    ).toMatchObject([
      { timeout: headers },
      { timeout: { ...headers, ms: TIMEOUT.ms - waitedMs } },
    ]);
  } finally {
    clock.mockRestore();
  }

  const stuck = refuseOnce({
    onRead: async () => await Promise.withResolvers<undefined>().promise,
  });
  for (const timeout of [
    { type: "total", ms: 40 },
    { type: "headers", ms: 40 },
  ] as const) {
    const path = `/stuck-${timeout.type}`;
    expect(
      await failureOf(sessionFetch(`${ORIGIN}${path}`, { timeout })),
    ).toHaveProperty("name", "TimeoutError");
    expect(stuck.sent.filter((request) => request.path === path)).toHaveLength(
      1,
    );
  }
});

/** A Request that counts its copies. */
class CountedRequest extends Request {
  copies = 0;

  override clone() {
    this.copies += 1;
    return super.clone();
  }
}

test("a Request is copied only while a second send can need its body", async () => {
  const { sends } = await endSession();
  const send = async (init: RequestInit) => {
    const request = new CountedRequest(`${ORIGIN}/write`, init);
    await sessionFetch(request, { timeout: TIMEOUT });
    return request.copies;
  };
  const withBody = { method: "POST", body: "text" };

  expect(await send(withBody)).toBe(0);
  openPageOf(ADA);
  expect(await send({ method: "POST" })).toBe(0);
  expect(await send(withBody)).toBe(1);
  expect(sends.get("/write")).toHaveLength(3);
});
