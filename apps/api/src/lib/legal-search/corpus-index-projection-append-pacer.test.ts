import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_INDEX_ENGINE_INGEST_LIMITS,
  corpusProjectionAppendPaceBudget,
  createCorpusProjectionAppendPacer,
} from "@/api/lib/legal-search/corpus-index-projection-append-pacer";
import {
  CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES,
  corpusIndexAppendPublishDelayMs,
} from "@/api/lib/legal-search/corpus-index-projection-engine";

const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v11;
const DELAY_MS = corpusIndexAppendPublishDelayMs(MANIFEST);
const MIB = 1024 * 1024;

/** A clock that only moves when the pacer sleeps on it. */
const virtualSchedule = () => {
  let nowMs = 0;
  return {
    nowMs: () => nowMs,
    sleep: async (milliseconds: number) => {
      nowMs += milliseconds;
    },
    advance: (milliseconds: number) => {
      nowMs += milliseconds;
    },
  };
};

type Started = { indexId: string; bytes: number; atMs: number };

describe("the engine budget", () => {
  test("splits each engine limit evenly over the appending tasks, keeping half for the engine", () => {
    expect(corpusProjectionAppendPaceBudget(2)).toEqual({
      indexBytesPerS:
        CORPUS_INDEX_ENGINE_INGEST_LIMITS.shardThroughputBytesPerS / 4,
      walBytes: CORPUS_INDEX_ENGINE_INGEST_LIMITS.walMemoryBytes / 4,
    });
  });
});

describe("pacing", () => {
  test("the first request starts at once and the next waits its cost", async () => {
    const schedule = virtualSchedule();
    const pacer = createCorpusProjectionAppendPacer({
      budget: { indexBytesPerS: MIB, walBytes: 1024 * MIB },
      schedule,
    });
    const request = {
      indexId: "a",
      bytes: 2 * MIB,
      manifest: MANIFEST,
      maxWaitMs: Number.POSITIVE_INFINITY,
    };
    expect(await pacer.pace(request)).toEqual({ type: "paced", waitedMs: 0 });
    // The index allows 1 MiB/s, so 2 MiB takes 2 s; the log's share is less.
    expect(await pacer.pace(request)).toEqual({
      type: "paced",
      waitedMs: 2000,
    });
  });

  test("a turn past the caller's deadline takes nothing, so it holds no one back", async () => {
    const schedule = virtualSchedule();
    const pacer = createCorpusProjectionAppendPacer({
      budget: { indexBytesPerS: MIB, walBytes: 1024 * MIB },
      schedule,
    });
    const request = { indexId: "a", bytes: 4 * MIB, manifest: MANIFEST };
    await pacer.pace({ ...request, maxWaitMs: 0 });
    expect(await pacer.pace({ ...request, maxWaitMs: 1000 })).toEqual({
      type: "deadline",
      waitMs: 4000,
    });
    expect(await pacer.pace({ ...request, maxWaitMs: 4000 })).toEqual({
      type: "paced",
      waitedMs: 4000,
    });
  });

  test("what is booked reads without taking a turn, per index and for the shared log", async () => {
    const schedule = virtualSchedule();
    // The log's share is ten times the index's: the index decides alone
    // until a second index arrives.
    const walBytes = (10 * DELAY_MS * MIB) / 1000;
    const pacer = createCorpusProjectionAppendPacer({
      budget: { indexBytesPerS: MIB, walBytes },
      schedule,
    });
    expect([pacer.bookedForMs("a"), pacer.bookedForMs(null)]).toEqual([0, 0]);
    await pacer.pace({
      indexId: "a",
      bytes: 2 * MIB,
      manifest: MANIFEST,
      maxWaitMs: 0,
    });
    // Index a is booked for its 2 s; the log, shared with index b, 0.2 s.
    expect({
      a: pacer.bookedForMs("a"),
      b: pacer.bookedForMs("b"),
      any: pacer.bookedForMs(null),
    }).toEqual({ a: 2000, b: 200, any: 200 });
    // Reading took nothing: the next request still waits exactly 2 s.
    expect(
      await pacer.pace({
        indexId: "a",
        bytes: MIB,
        manifest: MANIFEST,
        maxWaitMs: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({ type: "paced", waitedMs: 2000 });
    schedule.advance(10_000);
    expect(pacer.bookedForMs("a")).toBe(0);
  });

  test("an idle spell banks no credit", async () => {
    const schedule = virtualSchedule();
    const pacer = createCorpusProjectionAppendPacer({
      budget: { indexBytesPerS: MIB, walBytes: 1024 * MIB },
      schedule,
    });
    const request = {
      indexId: "a",
      bytes: MIB,
      manifest: MANIFEST,
      maxWaitMs: Number.POSITIVE_INFINITY,
    };
    await pacer.pace(request);
    schedule.advance(3_600_000);
    expect((await pacer.pace(request)).type).toBe("paced");
    expect(await pacer.pace(request)).toEqual({
      type: "paced",
      waitedMs: 1000,
    });
  });

  test("every index and the shared log stay inside their budgets for any request stream", async () => {
    await assertProperty(
      "every index and the shared log stay inside their budgets for any request stream",
      fc.asyncProperty(
        fc.array(
          fc.record({
            indexId: fc.constantFrom("a", "b", "c"),
            bytes: fc.integer({
              min: 1,
              max: CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES,
            }),
            gapMs: fc.integer({ min: 0, max: 20_000 }),
          }),
          { minLength: 1, maxLength: 60 },
        ),
        fc.integer({ min: 1, max: 4 }),
        async (requests, tasks) => {
          const schedule = virtualSchedule();
          const budget = corpusProjectionAppendPaceBudget(tasks);
          const pacer = createCorpusProjectionAppendPacer({
            budget,
            schedule,
          });
          const started: Started[] = [];
          for (const { indexId, bytes, gapMs } of requests) {
            schedule.advance(gapMs);
            const paced = await pacer.pace({
              indexId,
              bytes,
              manifest: MANIFEST,
              maxWaitMs: Number.POSITIVE_INFINITY,
            });
            expect(paced.type).toBe("paced");
            started.push({ indexId, bytes, atMs: schedule.nowMs() });
          }
          const largest = Math.max(...requests.map(({ bytes }) => bytes));
          for (const window of started) {
            // Log occupancy: what started within one publish delay up to here.
            const resident = started
              .filter(
                ({ atMs }) =>
                  atMs <= window.atMs && atMs > window.atMs - DELAY_MS,
              )
              .reduce((total, { bytes }) => total + bytes, 0);
            // One byte of slack for the clocks' floating-point sums.
            expect(resident).toBeLessThanOrEqual(budget.walBytes + largest + 1);
            // Index rate: what one index received from its own start onwards.
            const sameIndex = started.filter(
              ({ indexId, atMs }) =>
                indexId === window.indexId && atMs >= window.atMs,
            );
            const last = sameIndex.at(-1);
            if (last !== undefined) {
              const received = sameIndex.reduce(
                (total, { bytes }) => total + bytes,
                0,
              );
              expect(received).toBeLessThanOrEqual(
                (budget.indexBytesPerS * (last.atMs - window.atMs)) / 1000 +
                  largest +
                  1,
              );
            }
          }
        },
      ),
    );
  });
});
