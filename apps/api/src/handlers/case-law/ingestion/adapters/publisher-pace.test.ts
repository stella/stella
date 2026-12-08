import { Result } from "better-result";
import {
  afterEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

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
import {
  PUBLISHER_PACE,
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
  resetPublisherGateFixtures,
  withPublisherGateFixture,
} from "./publisher-request-gate";

const testFetchState = createTestFetch();

const EUREKA = "eureka-mf";
const FLOOR_MS = PUBLISHER_GATES[EUREKA].intervalMs;
const { paceKey } = publisherGateKeys(EUREKA);
/** How long the adapter waits on an unanswered request. */
const UNANSWERED_MS = 15_000;
const ANSWER_MS = 400;
const PACE_EVENT = "case_law.ingestion.publisher_pace_changed";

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
  };
};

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
  store: ReturnType<typeof virtualStore>,
) => {
  await slot();
  store.advance(UNANSWERED_MS);
  return await slot.observe("failure");
};

describe("adaptive publisher pacing", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("EUREKA paces at a three-second floor", () => {
    expect(FLOOR_MS).toBe(3000);
  });

  test("consecutive unanswered requests double the interval up to the cap", async () => {
    const store = virtualStore();
    const slot = createPublisherGateSlot(EUREKA, store.dependencies);
    const intervals: (number | undefined)[] = [];
    for (let request = 0; request < 8; request += 1) {
      intervals.push((await failOnce(slot, store))?.intervalMs);
    }
    // The first unanswered request is left to the per-request backoff.
    expect(intervals).toEqual([
      3000, 6000, 12_000, 24_000, 48_000, 60_000, 60_000, 60_000,
    ]);
    expect(PUBLISHER_PACE.capMs).toBe(60_000);
    // Each admission waited out the interval the failure before it left.
    expect(gapsOf(store.admissions)).toEqual([
      15_000, 15_000, 15_000, 24_000, 48_000, 60_000, 60_000,
    ]);
  });

  test("answers narrow the interval slowly and never below the floor", async () => {
    const store = virtualStore();
    const slot = createPublisherGateSlot(EUREKA, store.dependencies);
    for (let request = 0; request < 6; request += 1) {
      await failOnce(slot, store);
    }
    expect(store.paceOf(paceKey)?.intervalMs).toBe(60_000);
    const recoveryStartedAt = store.now();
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
    // About sixty answers and more than a quarter of an hour from the cap.
    expect(intervals).toHaveLength(59);
    expect(store.now() - recoveryStartedAt).toBeGreaterThan(15 * 60_000);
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
    expect(store.paceOf(paceKey)?.intervalMs).toBe(24_000);
    // A new gate instance shares nothing with the first but the store.
    const second = createPublisherGateSlot(EUREKA, store.dependencies);
    expect(await second.tryReserve()).toBe(false);
    store.advance(24_000 - UNANSWERED_MS - 1);
    expect(await second.tryReserve()).toBe(false);
    store.advance(1);
    expect(await second.tryReserve()).toBe(true);
    store.advance(UNANSWERED_MS);
    // Its failures continue the same run.
    expect(await second.observe("failure")).toMatchObject({
      previousIntervalMs: 24_000,
      intervalMs: 48_000,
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
      pace: "adaptive",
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

describe("a sustained EUREKA crawl", () => {
  test("never outpaces the floor, backs off once requests go unanswered, and narrows back slowly", async () => {
    const store = virtualStore();
    // A quarter of an hour's requests at about 0.7 a second went answered,
    // then the service answered nothing for an hour.
    const answeredBeforeSilence = 630;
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
          throw new DOMException("The operation timed out.", "TimeoutError");
        }),
      ),
    );
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    const info = spyOn(logger, "info").mockImplementation(() => undefined);
    // Restoring a spy clears its calls, so keep the pace events as they come.
    const paceEvents = (spy: typeof warn) =>
      spy.mock.calls
        .filter(([message]) => message === PACE_EVENT)
        .map(([, attributes]) => attributes ?? {});
    let warnings: Record<string, unknown>[] = [];
    let notes: Record<string, unknown>[] = [];
    const endAt = store.now() + 3 * 60 * 60_000;
    try {
      await withPublisherGateFixture(store.dependencies, async () => {
        const runtime = {
          request: fetchPublisher,
          defer: async (durationMs: number, signal?: AbortSignal) =>
            await deferPublisherGate(EUREKA, durationMs, signal),
          sleep: async (durationMs: number) => {
            store.advance(durationMs);
          },
          now: store.now,
          random: () => 0.5,
        };
        while (store.now() < endAt) {
          const response = await Result.tryPromise(
            async () =>
              await retryPublisherRequest(
                "https://eureka.mf.gov.pl/api/public/v1/informacje/1",
                {
                  adapterKey: ADAPTER_KEYS.PL_KIS,
                  fetchStage: "listing",
                  timeoutMs: UNANSWERED_MS,
                  retryPolicy: "publisher-backoff",
                },
                runtime,
              ),
          );
          if (response.isErr()) {
            // The cycle ends with its cursor held; the next starts later.
            store.advance(3 * 60_000);
          } else {
            await response.value.body?.cancel();
          }
        }
      });
      warnings = paceEvents(warn);
      notes = paceEvents(info);
    } finally {
      testFetchState.restore();
      warn.mockRestore();
      info.mockRestore();
    }

    if (silence === undefined) {
      throw new TypeError("The simulated service never went silent");
    }
    const { from, until } = silence;
    const times = sends.map((send) => send.at);
    // Never faster than the floor, so never the old quarter-hour burst.
    expect(Math.min(...gapsOf(times))).toBeGreaterThanOrEqual(FLOOR_MS);
    expect(busiestWindow(times, 15 * 60_000)).toBeLessThanOrEqual(
      (15 * 60_000) / FLOOR_MS + 1,
    );
    expect(busiestWindow(times, 15 * 60_000)).toBeLessThan(
      answeredBeforeSilence / 2,
    );

    // Unanswered requests back off to one a minute within six sends: the
    // retry's own backoff spaces the first ones, the widened interval the rest.
    const unanswered = sends
      .filter((send) => !send.answered)
      .map((send) => send.at);
    expect(unanswered.at(0)).toBe(from);
    expect(gapsOf(unanswered).slice(0, 5)).toEqual([
      UNANSWERED_MS + 1000,
      UNANSWERED_MS + 2000,
      UNANSWERED_MS + 4000,
      24_000,
      48_000,
    ]);
    for (const gap of gapsOf(unanswered).slice(5)) {
      expect(gap).toBeGreaterThanOrEqual(60_000);
    }
    expect(unanswered.length).toBeLessThanOrEqual(silenceMs / 60_000 + 5);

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
    expect(warnings.map((attributes) => attributes["intervalMs"])).toEqual([
      6000, 12_000, 24_000, 48_000, 60_000,
    ]);
    expect(warnings.at(0)).toMatchObject({
      gateId: EUREKA,
      direction: "grow",
      outcome: "failure",
      failure: "timeout",
      previousIntervalMs: FLOOR_MS,
      floorMs: FLOOR_MS,
      failures: 2,
    });
    expect(
      notes.filter((attributes) => attributes["direction"] === "floor"),
    ).toEqual([
      expect.objectContaining({ intervalMs: FLOOR_MS, outcome: "answer" }),
    ]);
    expect(
      notes.filter((attributes) => attributes["direction"] === "narrow"),
    ).toHaveLength(58);
  });
});
