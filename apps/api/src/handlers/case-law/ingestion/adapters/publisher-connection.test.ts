import {
  afterEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import * as fc from "fast-check";

import { withdrawExclusiveGateTestStore } from "@stll/case-law-adapters/publisher-gate-fixture-state";
import { fetchPublisher, fetchWithRetry } from "@stll/case-law-adapters/retry";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { PublisherPageError } from "@stll/case-law-ingestion-core/publisher-page";
import { withPublisherConnection } from "@stll/case-law-ingestion-core/publisher-policy";
import {
  EXCLUSIVE_CONNECTION_LEASE_MS,
  EXCLUSIVE_REQUEST_DEADLINE_MS,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestClock, deferred, settledWithin } from "@stll/test-kit";
import { Temporal } from "@stll/time";

import { logger } from "@/api/lib/observability/logger";
import {
  PUBLISHER_CONNECTION_SCRIPTS,
  type PublisherGateClient,
} from "@/api/lib/rate-limit/publisher-request-gate";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import {
  createPublisherRequestSlot,
  openPublisherConnection,
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "./publisher-request-gate";

registerSharedPublisherGate();

const vienna = (local: string) =>
  Temporal.PlainDateTime.from(local).toZonedDateTime("Europe/Vienna")
    .epochMilliseconds;

const NIGHT = vienna("2026-12-24T21:00");
const INTERVAL_MS = 2000;
const RIS_URL = "https://ogd.ris.bka.gv.at/Dokumente/Justiz/X/X.xml";
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

/** Longer than any wait below; the clock wakes each sleeper on the way. */
const ALL_WAITS_MS = 10 * 60 * 1000;

type WorldOptions = {
  /** How far the store's clock runs ahead of this process's. */
  storeAheadMs?: number;
  /** The store's answer to one script instead of its own. */
  intercept?: {
    matches: (args: string[]) => boolean;
    reply: () => Promise<unknown>;
  };
};

const createWorld = (
  startedAt: number,
  { storeAheadMs = 0, intercept }: WorldOptions = {},
) => {
  const clock = createTestClock({ start: startedAt });
  const store = publisherGateRedisFixture(() => clock.now() + storeAheadMs);
  const redis: PublisherGateClient = {
    send: (command, args) =>
      intercept?.matches(args) === true
        ? intercept.reply()
        : store.redis.send(command, args),
  };
  const sleep = async (durationMs: number, signal?: AbortSignal) => {
    if (durationMs > 0) {
      await clock.sleep(durationMs, signal === undefined ? {} : { signal });
    }
  };
  return {
    clock,
    commands: store.commands,
    dependencies: { redis: () => redis, sleep, now: clock.now },
  };
};

const testFetchState = createTestFetch();
afterEach(() => testFetchState.restore());

const read = async (
  url = RIS_URL,
  options: Partial<Parameters<typeof fetchPublisher>[1]> = {},
) =>
  await fetchPublisher(url, {
    adapterKey: ADAPTER_KEYS.AT_COURTS,
    fetchStage: "listing",
    timeoutMs: HAPPY_PATH_TIMEOUT_MS,
    ...options,
  });

const isScript = (
  name: keyof typeof PUBLISHER_CONNECTION_SCRIPTS,
  args: string[],
) => args[0] === PUBLISHER_CONNECTION_SCRIPTS[name];
const readsPause = (args: string[]) =>
  args[2]?.endsWith(":cooldown") === true &&
  args[0]?.includes("PSETEX") === false;

const stubFetch = (respond: (url: string, init?: RequestInit) => Response) => {
  const requested: string[] = [];
  testFetchState.set(
    asFetchMock(
      mock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        requested.push(url);
        return await Promise.resolve(respond(url, init));
      }),
    ),
  );
  return requested;
};

/** The connection is free: a new holder gets it without one wait. */
const expectFree = async ({
  dependencies,
}: Pick<ReturnType<typeof createWorld>, "dependencies">) => {
  const connection = await openPublisherConnection("ris-bka", undefined, {
    ...dependencies,
    sleep: async () =>
      await Promise.reject(new TypeError("The connection is still held")),
  });
  await connection.release();
};

describe("an exclusive publisher's connection", () => {
  test("requests never overlap and start two seconds apart", async () => {
    await assertProperty(
      "requests never overlap and start two seconds apart",
      fc.property(
        fc.array(fc.integer({ min: 0, max: 15_000 }), {
          minLength: 2,
          maxLength: 6,
        }),
        async (durations) => {
          const { clock, dependencies } = createWorld(NIGHT);
          const spans: { from: number; to: number }[] = [];
          const worker = async (durationMs: number) => {
            const connection = await openPublisherConnection(
              "ris-bka",
              undefined,
              dependencies,
            );
            await connection.reserve();
            const from = clock.now();
            await clock.sleep(durationMs);
            spans.push({ from, to: clock.now() });
            await connection.release();
          };
          const work = Promise.all(durations.map(worker));
          await clock.advance(ALL_WAITS_MS);
          await work;
          expect(spans).toHaveLength(durations.length);
          for (const [index, span] of spans.entries()) {
            const previous = spans[index - 1];
            if (previous !== undefined) {
              expect(span.from).toBeGreaterThanOrEqual(previous.to);
              expect(span.from - previous.from).toBeGreaterThanOrEqual(
                INTERVAL_MS,
              );
            }
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  test("a holder that died frees the connection only after its lease", async () => {
    const { clock, dependencies } = createWorld(NIGHT);
    await openPublisherConnection("ris-bka", undefined, dependencies);
    const openNext = async () => {
      await openPublisherConnection("ris-bka", undefined, dependencies);
      return clock.now();
    };
    const openedAt = openNext();
    await clock.advance(ALL_WAITS_MS);
    expect((await openedAt) - NIGHT).toBeGreaterThanOrEqual(
      EXCLUSIVE_CONNECTION_LEASE_MS,
    );
    expect(EXCLUSIVE_CONNECTION_LEASE_MS).toBeGreaterThan(
      EXCLUSIVE_REQUEST_DEADLINE_MS,
    );
  });

  test("a closed window sends nothing and names the next opening", async () => {
    const world = createWorld(vienna("2026-12-23T12:00"));
    const fetched = mock(async () => new Response("<x/>"));
    testFetchState.set(asFetchMock(fetched));
    const error = await withPublisherGateFixture(
      world.dependencies,
      async () => await rejectionOf(read()),
    );
    expect(error).toBeInstanceOf(PublisherPageError);
    expect(error).toMatchObject({
      stopKind: "publisher_refusal",
      cooldownUntil: new Date(vienna("2026-12-23T20:00")).toISOString(),
    });
    expect(error).not.toHaveProperty("cause", expect.anything());
    expect(fetched).not.toHaveBeenCalled();
  });

  test("hours that end while a caller waits stop its request", async () => {
    const closing = vienna("2026-12-23T05:00");
    const world = createWorld(closing - EXCLUSIVE_REQUEST_DEADLINE_MS);
    const connection = await openPublisherConnection(
      "ris-bka",
      undefined,
      world.dependencies,
    );
    await connection.reserve();
    const second = rejectionOf(connection.reserve());
    await world.clock.advance(ALL_WAITS_MS);
    expect(await second).toMatchObject({
      _tag: "PublisherGateClosedError",
      reason: "outside-hours",
      opensAtEpochMs: vienna("2026-12-23T20:00"),
    });
  });

  test.each([401, 403, 429])(
    "a %s pauses every source of the publisher",
    async (status) => {
      const world = createWorld(NIGHT);
      let requests = 0;
      testFetchState.set(
        asFetchMock(
          mock(async () => {
            requests += 1;
            return new Response("", { status });
          }),
        ),
      );
      await withPublisherGateFixture(world.dependencies, async () => {
        await read();
        const blocked = await rejectionOf(
          fetchPublisher(RIS_URL, {
            adapterKey: ADAPTER_KEYS.AT_VWGH,
            fetchStage: "document",
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          }),
        );
        expect(blocked).toMatchObject({
          cooldownUntil: new Date(NIGHT + SIX_HOURS_MS).toISOString(),
        });
        expect(requests).toBe(1);
        world.clock.setTime(NIGHT + SIX_HOURS_MS);
        await read();
        expect(requests).toBe(2);
      });
    },
  );

  test("the connection stays held until the body is read", async () => {
    const world = createWorld(NIGHT);
    const body = deferred<ReadableStreamDefaultController<Uint8Array>>();
    testFetchState.set(
      asFetchMock(
        mock(
          async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  body.resolve(controller);
                },
              }),
            ),
        ),
      ),
    );
    await withPublisherGateFixture(world.dependencies, async () => {
      const first = read();
      const controller = await body.promise;
      let opened = false;
      const second = withPublisherConnection("ris-bka", undefined, async () => {
        opened = true;
        await Promise.resolve();
      });
      await world.clock.advance(EXCLUSIVE_REQUEST_DEADLINE_MS);
      expect(opened).toBe(false);
      controller.enqueue(new TextEncoder().encode("<x/>"));
      controller.close();
      expect(await (await first).text()).toBe("<x/>");
      await world.clock.advance(ALL_WAITS_MS);
      await second;
      expect(opened).toBe(true);
    });
  });

  test("the plain reservation refuses an exclusive publisher", async () => {
    const world = createWorld(NIGHT);
    const slot = createPublisherRequestSlot(
      {
        intervalMs: INTERVAL_MS,
        key: "ris-bka",
        publisherCode: "ris-bka",
        publisher: "RIS",
        cooldown: "shared",
      },
      world.dependencies,
    );
    const refusal = {
      message: "ris-bka admits requests only on its one connection",
    };
    expect(await rejectionOf(slot())).toMatchObject(refusal);
    expect(await rejectionOf(slot.tryReserve())).toMatchObject(refusal);
  });

  test.each([RUNTIME_MODE.open, RUNTIME_MODE.strict])(
    "without a store nothing is sent in %s mode",
    async (mode) => {
      const requested = stubFetch(() => new Response("<x/>"));
      // The gate reads this process's clock here, and checks its hours first.
      setSystemTime(NIGHT);
      const withdrawn = withdrawExclusiveGateTestStore();
      const restore = setRuntimeModeForTesting({ mode });
      try {
        const refusal = { _tag: "LimiterStoreUnavailableError" };
        expect(
          await rejectionOf(openPublisherConnection("ris-bka")),
        ).toMatchObject(refusal);
        expect(await rejectionOf(read())).toMatchObject(refusal);
      } finally {
        restore();
        withdrawn.restore();
        setSystemTime();
      }
      expect(requested).toEqual([]);
    },
  );

  test.each([
    ["reading the pause", readsPause],
    ["taking the connection", (args: string[]) => isScript("acquire", args)],
    ["renewing the connection", (args: string[]) => isScript("renew", args)],
  ] as const)("a store that fails %s stops the request", async (_, fails) => {
    const requested = stubFetch(() => new Response("<x/>"));
    const world = createWorld(NIGHT, {
      intercept: {
        matches: fails,
        reply: async () =>
          await Promise.reject(new TypeError("store unreachable")),
      },
    });
    const error = await withPublisherGateFixture(
      world.dependencies,
      async () => await rejectionOf(read()),
    );
    expect(error).toBeInstanceOf(Error);
    expect(requested).toEqual([]);
  });

  test("an abort that crosses the store's answer leaves no connection held", async () => {
    const stop = new AbortController();
    const world = createWorld(NIGHT);
    const { send } = world.dependencies.redis();
    const crossed = {
      ...world.dependencies,
      redis: () => ({
        send: async (command: string, args: string[]) => {
          const reply = await send(command, args);
          if (isScript("acquire", args)) {
            stop.abort(new DOMException("stopped", "AbortError"));
          }
          return reply;
        },
      }),
    };
    expect(
      await rejectionOf(
        openPublisherConnection("ris-bka", stop.signal, crossed),
      ),
    ).toMatchObject({ name: "AbortError" });
    await expectFree(world);
  });

  test("a release the store refuses is reported and leaves the lease to expire", async () => {
    const world = createWorld(NIGHT);
    const { send } = world.dependencies.redis();
    const faulty = {
      ...world.dependencies,
      redis: () => ({
        send: async (command: string, args: string[]) => {
          if (isScript("release", args)) {
            throw new TypeError("store unreachable");
          }
          const reply = await send(command, args);
          if (isScript("acquire", args)) {
            throw new TypeError("answer lost");
          }
          return reply;
        },
      }),
    };
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      expect(
        await rejectionOf(
          openPublisherConnection("ris-bka", undefined, faulty),
        ),
      ).toMatchObject({
        name: "LimiterStoreUnavailableError",
        operation: "command",
        cause: { message: "answer lost" },
      });
      expect(warn).toHaveBeenCalledWith(
        "case_law.ingestion.publisher_connection_unreleased",
        expect.objectContaining({ gateId: "ris-bka" }),
      );
    } finally {
      warn.mockRestore();
    }
    let opened = false;
    const next = (async () => {
      const connection = await openPublisherConnection(
        "ris-bka",
        undefined,
        world.dependencies,
      );
      opened = true;
      await connection.release();
    })();
    await world.clock.advance(EXCLUSIVE_CONNECTION_LEASE_MS - INTERVAL_MS);
    expect(opened).toBe(false);
    await world.clock.advance(2 * INTERVAL_MS);
    await next;
    expect(opened).toBe(true);
  });

  test("a pause set while a holder waits its turn ends the turn", async () => {
    const world = createWorld(NIGHT);
    const open = async () =>
      await openPublisherConnection("ris-bka", undefined, world.dependencies);
    const lapsed = await open();
    await world.clock.advance(EXCLUSIVE_CONNECTION_LEASE_MS);
    const holder = await open();
    await lapsed.pause(SIX_HOURS_MS);
    expect(
      await settledWithin(rejectionOf(holder.reserve()), {
        description: "the paused turn",
      }),
    ).toMatchObject({
      reason: "refusal-pause",
      opensAtEpochMs: NIGHT + EXCLUSIVE_CONNECTION_LEASE_MS + SIX_HOURS_MS,
    });
  });

  test("an abort ends the wait for a held connection", async () => {
    const world = createWorld(NIGHT);
    const held = await openPublisherConnection(
      "ris-bka",
      undefined,
      world.dependencies,
    );
    const stop = new AbortController();
    const waiting = rejectionOf(
      openPublisherConnection("ris-bka", stop.signal, world.dependencies),
    );
    await world.clock.advance(1000);
    stop.abort(new DOMException("stopped", "AbortError"));
    expect(
      await settledWithin(waiting, { description: "the aborted wait" }),
    ).toMatchObject({ name: "AbortError" });
    await held.release();
    await expectFree(world);
  });

  test("an abort ends a pause read the store never answers", async () => {
    const asked = deferred<true>();
    const world = createWorld(NIGHT, {
      intercept: {
        matches: readsPause,
        reply: async () => {
          asked.resolve(true);
          return await deferred<unknown>().promise;
        },
      },
    });
    const stop = new AbortController();
    const waiting = rejectionOf(
      openPublisherConnection("ris-bka", stop.signal, world.dependencies),
    );
    await asked.promise;
    stop.abort(new DOMException("stopped", "AbortError"));
    expect(
      await settledWithin(waiting, { description: "the aborted pause read" }),
    ).toMatchObject({ name: "AbortError" });
  });

  test("an abort while a request waits its turn sends nothing and frees the connection", async () => {
    const world = createWorld(NIGHT);
    const requested = stubFetch(() => new Response("<x/>"));
    await withPublisherGateFixture(world.dependencies, async () => {
      await read();
      const stop = new AbortController();
      const waiting = rejectionOf(read(RIS_URL, { signal: stop.signal }));
      await world.clock.advance(INTERVAL_MS / 2);
      stop.abort(new DOMException("stopped", "AbortError"));
      expect(
        await settledWithin(waiting, { description: "the aborted turn" }),
      ).toBeInstanceOf(Error);
      expect(requested).toHaveLength(1);
      await expectFree(world);
    });
  });

  test("a body that stalls until the deadline frees the connection", async () => {
    const world = createWorld(NIGHT);
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const timer = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === EXCLUSIVE_REQUEST_DEADLINE_MS ? deadline.signal : timeout(ms),
    );
    const stalled = deferred<true>();
    // As the platform's fetch does, an abort fails the body still being read.
    stubFetch(
      (_url, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                controller.error(init.signal?.reason);
              });
            },
            pull() {
              stalled.resolve(true);
            },
          }),
        ),
    );
    try {
      await withPublisherGateFixture(world.dependencies, async () => {
        const pending = rejectionOf(read());
        await stalled.promise;
        deadline.abort(new DOMException("deadline", "TimeoutError"));
        expect(
          await settledWithin(pending, { description: "the stalled read" }),
        ).toBeInstanceOf(Error);
        await expectFree(world);
      });
    } finally {
      timer.mockRestore();
    }
  });

  test("redirects across the publisher's hosts keep one connection and its pace", async () => {
    const world = createWorld(NIGHT);
    const hops = [
      "https://data.bka.gv.at/ris/api/v2.6/x",
      "https://ogd.ris.bka.gv.at/x",
      "https://www.ris.bka.gv.at/x",
    ];
    const sentAt: number[] = [];
    const requested = stubFetch((url) => {
      sentAt.push(world.clock.now());
      const next = hops[hops.indexOf(url) + 1];
      return next === undefined
        ? new Response("<x/>")
        : new Response(null, { status: 302, headers: { location: next } });
    });
    await withPublisherGateFixture(world.dependencies, async () => {
      const pending = read(hops[0]);
      await world.clock.advance(ALL_WAITS_MS);
      expect(await (await pending).text()).toBe("<x/>");
    });
    expect(requested).toEqual(hops);
    expect(sentAt.map((at) => at - NIGHT)).toEqual([
      0,
      INTERVAL_MS,
      2 * INTERVAL_MS,
    ]);
    expect(
      world.commands.filter((args) => isScript("acquire", args)),
    ).toHaveLength(1);
    await expectFree(world);
  });

  test("a redirect off the publisher's hosts is not followed", async () => {
    const world = createWorld(NIGHT);
    const requested = stubFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.invalid/x" },
        }),
    );
    await withPublisherGateFixture(world.dependencies, async () => {
      expect(await rejectionOf(read())).toMatchObject({
        _tag: "PublisherTargetError",
      });
    });
    expect(requested).toEqual([RIS_URL]);
    await expectFree(world);
  });

  test("a short pause stops an exclusive connection until the stored deadline", async () => {
    const world = createWorld(NIGHT);
    const open = async () =>
      await openPublisherConnection("ris-bka", undefined, world.dependencies);
    const connection = await open();
    await connection.pause(INTERVAL_MS);
    await connection.release();
    expect(await rejectionOf(open())).toMatchObject({
      reason: "refusal-pause",
      opensAtEpochMs: NIGHT + INTERVAL_MS,
    });
    await world.clock.advance(INTERVAL_MS);
    await expectFree(world);
  });

  test("a shorter pause never shortens a longer one", async () => {
    const world = createWorld(NIGHT);
    const connection = await openPublisherConnection(
      "ris-bka",
      undefined,
      world.dependencies,
    );
    await connection.pause(SIX_HOURS_MS);
    await connection.pause(EXCLUSIVE_REQUEST_DEADLINE_MS);
    await connection.release();
    expect(
      await rejectionOf(
        openPublisherConnection("ris-bka", undefined, world.dependencies),
      ),
    ).toMatchObject({
      reason: "refusal-pause",
      opensAtEpochMs: NIGHT + SIX_HOURS_MS,
    });
  });

  test("a longer Retry-After extends the pause", async () => {
    const world = createWorld(NIGHT);
    const eightHoursMs = 8 * 60 * 60 * 1000;
    stubFetch(
      () =>
        new Response("", {
          status: 429,
          headers: { "Retry-After": String(eightHoursMs / 1000) },
        }),
    );
    await withPublisherGateFixture(world.dependencies, async () => {
      await read();
      // The day after is a public holiday, so the pause's end is open.
      expect(await rejectionOf(read())).toMatchObject({
        cooldownUntil: new Date(NIGHT + eightHoursMs).toISOString(),
      });
    });
  });

  test("the backoff policy reports the stored pause, not its own delay", async () => {
    const world = createWorld(NIGHT);
    const requested = stubFetch(() => new Response("", { status: 429 }));
    await withPublisherGateFixture(world.dependencies, async () => {
      expect(
        await rejectionOf(read(RIS_URL, { retryPolicy: "publisher-backoff" })),
      ).toMatchObject({ cooldownUntilEpochMs: NIGHT + SIX_HOURS_MS });
      expect(await rejectionOf(read())).toBeInstanceOf(PublisherPageError);
    });
    expect(requested).toHaveLength(1);
  });

  test.each([401, 403, 429])(
    "the retry helper sets the pause on a %s",
    async (status) => {
      const world = createWorld(NIGHT);
      const requested = stubFetch(() => new Response("", { status }));
      await withPublisherGateFixture(world.dependencies, async () => {
        await fetchWithRetry(RIS_URL, undefined, {
          adapterKey: ADAPTER_KEYS.AT_COURTS,
          fetchStage: "listing",
        });
        expect(await rejectionOf(read())).toMatchObject({
          cooldownUntil: new Date(NIGHT + SIX_HOURS_MS).toISOString(),
        });
      });
      expect(requested).toHaveLength(1);
    },
  );

  test.each([404, 500])("a %s does not pause the publisher", async (status) => {
    const world = createWorld(NIGHT);
    const requested = stubFetch(() => new Response("", { status }));
    await withPublisherGateFixture(world.dependencies, async () => {
      await read();
      const second = read();
      await world.clock.advance(ALL_WAITS_MS);
      expect((await second).status).toBe(status);
    });
    expect(requested).toHaveLength(2);
  });

  test("a holder whose lease lapsed takes the connection again before it sends", async () => {
    const world = createWorld(NIGHT);
    const first = await openPublisherConnection(
      "ris-bka",
      undefined,
      world.dependencies,
    );
    await world.clock.advance(EXCLUSIVE_CONNECTION_LEASE_MS);
    const second = await openPublisherConnection(
      "ris-bka",
      undefined,
      world.dependencies,
    );
    let sent = false;
    const send = async () => {
      await first.reserve();
      sent = true;
    };
    const reserved = send();
    await world.clock.advance(EXCLUSIVE_REQUEST_DEADLINE_MS);
    expect(sent).toBe(false);
    await second.release();
    await world.clock.advance(EXCLUSIVE_REQUEST_DEADLINE_MS);
    await reserved;
    expect(sent).toBe(true);
  });

  test.each([-7, 7])(
    "a store clock %s hours off keeps the pause's own length",
    async (hours) => {
      const world = createWorld(NIGHT, {
        storeAheadMs: hours * 60 * 60 * 1000,
      });
      const open = async () =>
        await openPublisherConnection("ris-bka", undefined, world.dependencies);
      const connection = await open();
      await connection.pause(SIX_HOURS_MS);
      await connection.release();
      world.clock.setTime(
        NIGHT + SIX_HOURS_MS - EXCLUSIVE_REQUEST_DEADLINE_MS - 1,
      );
      expect(await rejectionOf(open())).toMatchObject({
        reason: "refusal-pause",
      });
      world.clock.setTime(NIGHT + SIX_HOURS_MS);
      await (await open()).release();
    },
  );
});
