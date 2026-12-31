import { panic, Result } from "better-result";
import {
  afterEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { plKisAdapter } from "@stll/case-law-adapters/pl-kis";
import { publisherGateFixtureGeneration } from "@stll/case-law-adapters/publisher-gate-fixture-state";
import {
  createPublisherGateSlot,
  deferPublisherGate,
  PUBLISHER_GATES,
} from "@stll/case-law-adapters/publisher-policy";
import {
  fetchPublisher,
  retryPublisherRequest,
} from "@stll/case-law-adapters/retry";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { publisherGatePaceLimit } from "@stll/case-law-ingestion-core/publisher-gates";
import {
  PUBLISHER_PACE,
  type PublisherGateClient,
  type PublisherRequestGateDependencies,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { Temporal } from "@stll/time";

import { logger } from "@/api/lib/observability/logger";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import {
  createPublisherRequestSlot,
  publisherGateKeys,
  registerSharedPublisherGate,
  resetPublisherGateFixtures,
  withPublisherGateFixture,
} from "./publisher-request-gate";

registerSharedPublisherGate();

const testFetchState = createTestFetch();

const EUREKA = "eureka-mf";
const EUREKA_URL = "https://eureka.mf.gov.pl/api/public/v1/informacje/1";
const FLOOR_MS = PUBLISHER_GATES[EUREKA].intervalMs;
const MAX_MS = publisherGatePaceLimit(EUREKA)?.maxIntervalMs ?? FLOOR_MS;
const { paceKey } = publisherGateKeys(EUREKA);
/** How long the adapter waits on an unanswered request. */
const UNANSWERED_MS = 15_000;
const ANSWER_MS = 400;
const PACE_EVENT = "case_law.ingestion.publisher_pace_changed";
const PACE_UNRECORDED_EVENT = "case_law.ingestion.publisher_pace_unrecorded";
/** Longer than the window in which a gate warns once of an unrecorded pace. */
const PAST_WARN_WINDOW_MS = 11 * 60_000;

/** The gate's store on a clock that only its own waits and the test move. */
const virtualStore = () => {
  let now = 1_000_000;
  const store = publisherGateRedisFixture(() => now);
  const dependencies: PublisherRequestGateDependencies = {
    redis: () => store.redis,
    sleep: async (durationMs) => {
      now += durationMs;
    },
  };
  return {
    ...store,
    dependencies,
    now: () => now,
    advance: (durationMs: number) => {
      now += durationMs;
    },
    /** The outcomes the gate's pace store was handed, in order. */
    paceOutcomes: () =>
      store.commands
        .filter((args) => args.at(2) === paceKey)
        .map((args) => args.at(3)),
  };
};

type VirtualStore = ReturnType<typeof virtualStore>;

const gapsOf = (times: readonly number[]): number[] =>
  times.slice(1).map((time, index) => time - (times.at(index) ?? time));

/** The most sends any window of `windowMs` holds. */
const busiestWindow = (times: readonly number[], windowMs: number): number => {
  let busiest = 0;
  let first = 0;
  for (const [index, time] of times.entries()) {
    while (time - (times.at(first) ?? time) >= windowMs) {
      first += 1;
    }
    busiest = Math.max(busiest, index - first + 1);
  }
  return busiest;
};

/** Reserve, wait out an unanswered request, and report it. */
const failOnce = async (
  slot: ReturnType<typeof createPublisherGateSlot>,
  store: VirtualStore,
) => {
  await slot();
  store.advance(UNANSWERED_MS);
  return await slot.observe("failure");
};

const timedOut = () =>
  new DOMException("The operation timed out.", "TimeoutError");

/** Serve each send from `answers` in turn, on the store's clock. */
const servePublisher = (
  store: VirtualStore,
  answers: readonly (() => Response)[],
) => {
  let sent = 0;
  testFetchState.set(
    asFetchMock(
      mock(async () => {
        const answer = answers.at(Math.min(sent, answers.length - 1));
        sent += 1;
        store.advance(ANSWER_MS);
        if (answer === undefined) {
          throw new TypeError("No answer configured");
        }
        return answer();
      }),
    ),
  );
};

const unanswered = (): Response => {
  throw timedOut();
};

/** The runtime `retryPublisherRequest` uses in production, on the store's clock. */
const retryRuntime = (store: VirtualStore) => ({
  request: fetchPublisher,
  defer: async (durationMs: number, signal?: AbortSignal) =>
    await deferPublisherGate(EUREKA, durationMs, signal),
  sleep: async (durationMs: number) => {
    store.advance(durationMs);
  },
  now: store.now,
  random: () => 0.5,
});

const retryEureka = async (store: VirtualStore) =>
  await Result.tryPromise(
    async () =>
      await retryPublisherRequest(
        EUREKA_URL,
        {
          adapterKey: ADAPTER_KEYS.PL_KIS,
          fetchStage: "listing",
          timeoutMs: UNANSWERED_MS,
          retryPolicy: "publisher-backoff",
        },
        retryRuntime(store),
      ),
  );

/** One send through the gate, without retries; its result is not the point. */
const sendOnce = async (
  init: Partial<Parameters<typeof fetchPublisher>[1]> = {},
) => {
  const sent = await Result.tryPromise(
    async () =>
      await fetchPublisher(EUREKA_URL, {
        adapterKey: ADAPTER_KEYS.PL_KIS,
        fetchStage: "listing",
        timeoutMs: UNANSWERED_MS,
        ...init,
      }),
  );
  if (sent.isOk()) {
    await sent.value.body?.cancel();
  }
  return sent;
};

/** Run `body` with the pace events it logs; spies are restored after. */
const withPaceLogs = async (body: () => Promise<void>) => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  const info = spyOn(logger, "info").mockImplementation(() => undefined);
  // Restoring a spy clears its calls, so keep the events before restoring.
  const eventsOf = (spy: typeof warn, event: string) =>
    spy.mock.calls
      .filter(([message]) => message === event)
      .map(([, attributes]) => attributes ?? {});
  try {
    await body();
    return {
      warnings: eventsOf(warn, PACE_EVENT),
      notes: eventsOf(info, PACE_EVENT),
      unrecorded: eventsOf(warn, PACE_UNRECORDED_EVENT),
    };
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
};

describe("adaptive publisher pacing", () => {
  afterEach(() => {
    setSystemTime();
    testFetchState.restore();
  });

  test("only EUREKA opts in, at a three-second floor below its limit", async () => {
    expect(
      Object.entries(PUBLISHER_GATES)
        .filter(([, gate]) => "adaptivePace" in gate)
        .map(([gateId]) => gateId),
    ).toEqual([EUREKA]);
    expect(FLOOR_MS).toBe(3000);
    expect(MAX_MS).toBeGreaterThan(FLOOR_MS);
    // A checked gate that did not opt in keeps its fixed interval.
    const store = virtualStore();
    const fixed = createPublisherGateSlot("findok-bmf", store.dependencies);
    await fixed();
    expect(await fixed.observe("failure")).toBeNull();
    expect(store.commands).toHaveLength(1);
  });

  test("at its widest interval a full pl-kis page still fits the page timeout", () => {
    // A crawl page sends a listing and up to two requests for each of its ten
    // rows; the first may wait a whole interval, the last its own timeout.
    const requestsPerPage = 1 + 2 * 10;
    const pageTimeoutMs =
      plKisAdapter.pageTimeoutMs ?? panic("pl-kis declares a page timeout");
    expect(requestsPerPage * MAX_MS + UNANSWERED_MS).toBeLessThan(
      pageTimeoutMs,
    );
  });

  test("consecutive unanswered requests double the interval up to the gate's limit", async () => {
    const store = virtualStore();
    const slot = createPublisherGateSlot(EUREKA, store.dependencies);
    const intervals: (number | undefined)[] = [];
    for (let request = 0; request < 8; request += 1) {
      intervals.push((await failOnce(slot, store))?.intervalMs);
    }
    // The first unanswered request is left to the per-request backoff.
    expect(intervals).toEqual([
      3000, 6000, 12_000, 20_000, 20_000, 20_000, 20_000, 20_000,
    ]);
    expect(MAX_MS).toBe(20_000);
    // Each admission waited out the interval the failure before it left.
    expect(gapsOf(store.admissions)).toEqual([
      15_000, 15_000, 15_000, 20_000, 20_000, 20_000, 20_000,
    ]);
  });

  test("answers narrow the interval slowly and never below the floor", async () => {
    const store = virtualStore();
    const slot = createPublisherGateSlot(EUREKA, store.dependencies);
    for (let request = 0; request < 6; request += 1) {
      await failOnce(slot, store);
    }
    expect(store.paceOf(paceKey)?.intervalMs).toBe(MAX_MS);
    const intervals: number[] = [];
    while (store.paceOf(paceKey) !== undefined && intervals.length < 200) {
      await slot();
      store.advance(ANSWER_MS);
      const step = await slot.observe("answer");
      if (step === null) {
        throw new TypeError("An adaptive gate reports every step");
      }
      expect(step.intervalMs).toBeGreaterThanOrEqual(FLOOR_MS);
      expect(step.intervalMs).toBeGreaterThanOrEqual(
        Math.floor(step.previousIntervalMs * PUBLISHER_PACE.narrowFactor),
      );
      intervals.push(step.intervalMs);
    }
    expect(intervals.at(-1)).toBe(FLOOR_MS);
    // A twentieth at a time: 0.95^37 is the first power below 3/20.
    expect(intervals).toHaveLength(37);
    // At the floor, answers leave it there.
    await slot();
    expect(await slot.observe("answer")).toEqual({
      previousIntervalMs: FLOOR_MS,
      intervalMs: FLOOR_MS,
      floorMs: FLOOR_MS,
      failures: 0,
    });
  });

  test("an answer ends the failure run, so isolated unanswered requests keep the floor", async () => {
    const store = virtualStore();
    const slot = createPublisherGateSlot(EUREKA, store.dependencies);
    for (let round = 0; round < 20; round += 1) {
      expect((await failOnce(slot, store))?.intervalMs).toBe(FLOOR_MS);
      await slot();
      store.advance(ANSWER_MS);
      expect((await slot.observe("answer"))?.intervalMs).toBe(FLOOR_MS);
    }
    expect(store.paceOf(paceKey)).toBeUndefined();
  });

  test("a restarted or second worker paces at the interval the store holds", async () => {
    const store = virtualStore();
    const first = createPublisherGateSlot(EUREKA, store.dependencies);
    for (let request = 0; request < 4; request += 1) {
      await failOnce(first, store);
    }
    expect(store.paceOf(paceKey)?.intervalMs).toBe(MAX_MS);
    // A new gate instance shares nothing with the first but the store.
    const second = createPublisherGateSlot(EUREKA, store.dependencies);
    expect(await second.tryReserve()).toBe(false);
    store.advance(MAX_MS - UNANSWERED_MS - 1);
    expect(await second.tryReserve()).toBe(false);
    store.advance(1);
    expect(await second.tryReserve()).toBe(true);
    store.advance(UNANSWERED_MS);
    // Its failures continue the same run.
    expect(await second.observe("failure")).toMatchObject({
      previousIntervalMs: MAX_MS,
      intervalMs: MAX_MS,
      failures: 5,
    });
  });

  test("parallel failures step the interval once per admission window", async () => {
    const store = virtualStore();
    const workers = [
      createPublisherGateSlot(EUREKA, store.dependencies),
      createPublisherGateSlot(EUREKA, store.dependencies),
    ];
    const burst = async () =>
      await Promise.all(
        Array.from(
          { length: 10 },
          async (_, index) =>
            await workers[index % workers.length]?.observe("failure"),
        ),
      );
    // Ten requests at the floor, then all of them go unanswered together.
    for (let request = 0; request < 10; request += 1) {
      await workers[request % workers.length]?.();
    }
    store.advance(UNANSWERED_MS);
    expect((await burst()).map((step) => step?.failures)).toEqual(
      Array.from({ length: 10 }, () => 1),
    );
    expect(store.paceOf(paceKey)?.intervalMs).toBe(FLOOR_MS);
    // One admission opens one window: the next burst doubles it once.
    await workers[0]?.();
    store.advance(UNANSWERED_MS);
    await burst();
    expect(store.paceOf(paceKey)).toMatchObject({
      intervalMs: FLOOR_MS * 2,
      failures: 2,
    });
    // Without an admission since, another burst changes nothing.
    await burst();
    expect(store.paceOf(paceKey)).toMatchObject({
      intervalMs: FLOOR_MS * 2,
      failures: 2,
    });
  });

  test("the gate's scripts call only the commands every worker's store user holds", async () => {
    // The plane worker shares this gate under a Valkey user that may run
    // scripts calling TIME, GET and PSETEX, and nothing else.
    const store = virtualStore();
    const slot = createPublisherGateSlot(EUREKA, store.dependencies);
    await slot();
    await slot.observe("failure");
    await slot.tryReserve();
    await slot.defer(1);
    await slot.readCooldown();
    await slot.observe("answer");
    const called = new Set(
      store.commands.flatMap((args) =>
        [...(args.at(0) ?? "").matchAll(/redis\.call\("([A-Z]+)"/gu)].map(
          (match) => match[1],
        ),
      ),
    );
    expect(called).toEqual(new Set(["GET", "PSETEX", "TIME"]));
  });

  test("gates without adaptive pacing neither observe nor store a pace", async () => {
    const store = virtualStore();
    const slot = createPublisherRequestSlot(
      {
        intervalMs: FLOOR_MS,
        key: "pace-fixed",
        publisherCode: EUREKA,
        publisher: "fixed",
        cooldown: "shared",
      },
      store.dependencies,
    );
    await slot();
    expect(await slot.observe("failure")).toBeNull();
    expect(store.commands).toHaveLength(1);
  });

  test("the local development gate paces adaptively on its own clock", async () => {
    const floorMs = 10_000;
    const slot = createPublisherRequestSlot({
      intervalMs: floorMs,
      key: "pace-local",
      publisherCode: EUREKA,
      publisher: "local",
      cooldown: "shared",
      pace: { maxIntervalMs: 60_000 },
    });
    const startedAt = Temporal.Now.instant().epochMilliseconds;
    const margin = 500;
    try {
      setSystemTime(startedAt);
      expect(await slot.tryReserve()).toBe(true);
      expect((await slot.observe("failure"))?.failures).toBe(1);
      // Nothing admitted since: a second failure is the same window.
      expect((await slot.observe("failure"))?.failures).toBe(1);
      const retriedAt = startedAt + floorMs + margin;
      setSystemTime(retriedAt);
      expect(await slot.tryReserve()).toBe(true);
      expect((await slot.observe("failure"))?.intervalMs).toBe(floorMs * 2);
      setSystemTime(retriedAt + floorMs + margin);
      expect(await slot.tryReserve()).toBe(false);
      setSystemTime(retriedAt + floorMs * 2 + margin);
      expect(await slot.tryReserve()).toBe(true);
    } finally {
      resetPublisherGateFixtures();
    }
  });
});

describe("what a send tells the pacing", () => {
  afterEach(() => {
    setSystemTime();
    testFetchState.restore();
  });

  const status = (code: number, headers?: Record<string, string>) => () =>
    new Response(null, { status: code, ...(headers ? { headers } : {}) });

  test.each([408, 429, 502, 503, 504])(
    "status %i is a failure",
    async (code) => {
      const store = virtualStore();
      // A first unanswered request, so this failure is the one that grows it.
      servePublisher(store, [unanswered, status(code)]);
      const { warnings } = await withPaceLogs(async () => {
        await withPublisherGateFixture(store.dependencies, async () => {
          await sendOnce();
          await sendOnce();
        });
      });
      expect(store.paceOutcomes()).toEqual(["failure", "failure"]);
      expect(warnings).toEqual([
        expect.objectContaining({
          outcome: "failure",
          failure: "status",
          httpStatus: code,
          intervalMs: FLOOR_MS * 2,
        }),
      ]);
    },
  );

  test("the publisher's rate-limit redirect is a failure", async () => {
    const store = virtualStore();
    servePublisher(store, [
      unanswered,
      status(302, { location: "https://eureka.mf.gov.pl/limit" }),
    ]);
    const isRateLimitRedirect = (response: Response) =>
      response.headers.get("location") === "https://eureka.mf.gov.pl/limit";
    const { warnings } = await withPaceLogs(async () => {
      await withPublisherGateFixture(store.dependencies, async () => {
        await sendOnce();
        await sendOnce({ redirect: "manual", isRateLimitRedirect });
      });
    });
    expect(store.paceOutcomes()).toEqual(["failure", "failure"]);
    expect(warnings).toEqual([
      expect.objectContaining({ failure: "status", httpStatus: 302 }),
    ]);
  });

  test("a timeout and a transport error are failures of their own kind", async () => {
    const store = virtualStore();
    servePublisher(store, [
      unanswered,
      () => {
        throw new TypeError("The connection was reset");
      },
    ]);
    const { warnings } = await withPaceLogs(async () => {
      await withPublisherGateFixture(store.dependencies, async () => {
        await sendOnce();
        await sendOnce();
      });
    });
    expect(store.paceOutcomes()).toEqual(["failure", "failure"]);
    expect(warnings).toEqual([
      expect.objectContaining({ failure: "transport", intervalMs: 6000 }),
    ]);
    const timeouts = virtualStore();
    servePublisher(timeouts, [unanswered]);
    const timedOutLogs = await withPaceLogs(async () => {
      await withPublisherGateFixture(timeouts.dependencies, async () => {
        await sendOnce();
        await sendOnce();
      });
    });
    expect(timedOutLogs.warnings).toEqual([
      expect.objectContaining({ failure: "timeout" }),
    ]);
  });

  test.each([200, 301, 404, 403])("status %i is an answer", async (code) => {
    const store = virtualStore();
    servePublisher(store, [status(code)]);
    await withPublisherGateFixture(store.dependencies, async () => {
      await sendOnce();
    });
    expect(store.paceOutcomes()).toEqual(["answer"]);
  });

  test.each([500, 501])("status %i says nothing about load", async (code) => {
    const store = virtualStore();
    servePublisher(store, [status(code)]);
    await withPublisherGateFixture(store.dependencies, async () => {
      await sendOnce();
    });
    expect(store.paceOutcomes()).toEqual([]);
  });

  test("the caller's own abort says nothing about the publisher", async () => {
    const store = virtualStore();
    const controller = new AbortController();
    servePublisher(store, [
      () => {
        controller.abort();
        throw new DOMException("The operation was aborted.", "AbortError");
      },
    ]);
    await withPublisherGateFixture(store.dependencies, async () => {
      expect((await sendOnce({ signal: controller.signal })).isErr()).toBe(
        true,
      );
    });
    expect(store.paceOutcomes()).toEqual([]);
  });

  test("a request's retries do not step the gate; an answer on a retry narrows it", async () => {
    const store = virtualStore();
    servePublisher(store, [unanswered]);
    await withPublisherGateFixture(store.dependencies, async () => {
      // One request, every attempt unanswered: one counted failure.
      expect((await retryEureka(store)).isErr()).toBe(true);
      expect(store.paceOutcomes()).toEqual(["failure"]);
      expect(store.paceOf(paceKey)).toMatchObject({
        intervalMs: FLOOR_MS,
        failures: 1,
      });
      // A second request makes two in a row.
      expect((await retryEureka(store)).isErr()).toBe(true);
      expect(store.paceOf(paceKey)).toMatchObject({
        intervalMs: FLOOR_MS * 2,
        failures: 2,
      });
    });
    servePublisher(store, [unanswered, status(200)]);
    await withPublisherGateFixture(store.dependencies, async () => {
      expect((await retryEureka(store)).isOk()).toBe(true);
    });
    // Its first attempt grew it once more; the answer on the retry narrowed it.
    expect(store.paceOutcomes().slice(-2)).toEqual(["failure", "answer"]);
    expect(store.paceOf(paceKey)).toMatchObject({
      intervalMs: Math.floor(FLOOR_MS * 4 * PUBLISHER_PACE.narrowFactor),
      failures: 0,
    });
  });

  test("a pace store that fails leaves the request standing and warns once", async () => {
    // The process remembers its last warning. The fixture generation grows with
    // every test, so each run starts past the window of the run before it.
    setSystemTime(
      Temporal.Now.instant().epochMilliseconds +
        publisherGateFixtureGeneration() * PAST_WARN_WINDOW_MS,
    );
    const store = virtualStore();
    const failingPace: PublisherGateClient = {
      send: (command, args) =>
        args.at(2) === paceKey
          ? Promise.reject(new Error("store unavailable"))
          : store.redis.send(command, args),
    };
    servePublisher(store, [status(503)]);
    const statuses: number[] = [];
    const { unrecorded } = await withPaceLogs(async () => {
      await withPublisherGateFixture(
        { ...store.dependencies, redis: () => failingPace },
        async () => {
          for (let request = 0; request < 3; request += 1) {
            const sent = await sendOnce();
            statuses.push(sent.isOk() ? sent.value.status : 0);
          }
        },
      );
    });
    expect(statuses).toEqual([503, 503, 503]);
    expect(unrecorded).toEqual([
      expect.objectContaining({ gateId: EUREKA, outcome: "failure" }),
    ]);
  });
});

describe("sustained load, then a long silence", () => {
  test("never outpaces the floor, backs off once requests go unanswered, and narrows back slowly", async () => {
    const store = virtualStore();
    // The publisher answers a sustained run of requests, then answers
    // nothing for a long stretch, then answers again.
    const answeredBeforeSilence = 500;
    const silenceMs = 60 * 60_000;
    const sends: { at: number; answered: boolean }[] = [];
    let answered = 0;
    let silence: { from: number; until: number } | undefined;
    testFetchState.set(
      asFetchMock(
        mock(async () => {
          const at = store.now();
          if (answered >= answeredBeforeSilence && silence === undefined) {
            silence = { from: at, until: at + silenceMs };
          }
          if (silence === undefined || at >= silence.until) {
            answered += 1;
            sends.push({ at, answered: true });
            store.advance(ANSWER_MS);
            return new Response("{}");
          }
          sends.push({ at, answered: false });
          store.advance(UNANSWERED_MS);
          throw timedOut();
        }),
      ),
    );
    const endAt = store.now() + 3 * 60 * 60_000;
    const { warnings, notes } = await withPaceLogs(async () => {
      try {
        await withPublisherGateFixture(store.dependencies, async () => {
          while (store.now() < endAt) {
            const response = await retryEureka(store);
            if (response.isErr()) {
              // The cycle ends with its cursor held; the next starts later.
              store.advance(3 * 60_000);
            } else {
              await response.value.body?.cancel();
            }
          }
        });
      } finally {
        testFetchState.restore();
      }
    });

    if (silence === undefined) {
      throw new TypeError("The simulated service never went silent");
    }
    const { from, until } = silence;
    const times = sends.map((send) => send.at);
    // Never faster than the floor, in any window.
    expect(Math.min(...gapsOf(times))).toBeGreaterThanOrEqual(FLOOR_MS);
    expect(busiestWindow(times, 15 * 60_000)).toBeLessThanOrEqual(
      (15 * 60_000) / FLOOR_MS + 1,
    );

    // Each unanswered request counts once, whatever its retries do: the
    // interval reaches its limit with the fourth, and every later send waits
    // at least that long.
    const unansweredAt = sends
      .filter((send) => !send.answered)
      .map((send) => send.at);
    expect(unansweredAt.at(0)).toBe(from);
    expect(warnings.map((attributes) => attributes["intervalMs"])).toEqual([
      FLOOR_MS * 2,
      FLOOR_MS * 4,
      MAX_MS,
    ]);
    const attemptsPerRequest = 6;
    for (const gap of gapsOf(unansweredAt).slice(4 * attemptsPerRequest)) {
      expect(gap).toBeGreaterThanOrEqual(MAX_MS);
    }
    expect(warnings.at(0)).toMatchObject({
      gateId: EUREKA,
      direction: "grow",
      outcome: "failure",
      failure: "timeout",
      previousIntervalMs: FLOOR_MS,
      floorMs: FLOOR_MS,
      failures: 2,
    });

    // Once the service answers again, the gap narrows a twentieth at a time.
    const recovered = sends
      .filter((send) => send.answered && send.at >= until)
      .map((send) => send.at);
    const recoveryGaps = gapsOf(recovered);
    for (const [index, gap] of recoveryGaps.entries()) {
      expect(gap).toBeGreaterThanOrEqual(FLOOR_MS);
      expect(gap).toBeGreaterThanOrEqual(
        Math.floor((recoveryGaps.at(index - 1) ?? gap) * 0.95),
      );
    }
    expect(recoveryGaps.at(-1)).toBe(FLOOR_MS);

    // Every change is logged under one name: a warning as it grows, and
    // information as it narrows and once it is back at the floor.
    expect(
      notes.filter((attributes) => attributes["direction"] === "floor"),
    ).toEqual([
      expect.objectContaining({ intervalMs: FLOOR_MS, outcome: "answer" }),
    ]);
    expect(
      notes.filter((attributes) => attributes["direction"] === "narrow"),
    ).toHaveLength(36);
  });
});
