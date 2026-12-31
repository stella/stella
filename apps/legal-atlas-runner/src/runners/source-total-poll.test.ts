/**
 * A sweep that records the wrong thing is silent: a failed probe stored as
 * a total looks exactly like a publisher whose corpus shrank, and a sweep
 * that stops after one failure looks exactly like a corpus already fresh.
 * Both are pinned here, along with the gate that keeps a restart from
 * re-asking every publisher.
 *
 * Waits are sliced to stay interruptible, so assertions read the summed gap
 * between sweeps, never individual sleeps.
 */

import { describe, expect, test } from "bun:test";

import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  COVERAGE_COUNT_FRESH_WITHIN_MS,
  UNDECLARED_TOTAL_BASIS,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  type SourceAdapter,
  sourceTotalProbeFailed,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { publisherSourceRefusalError } from "@stll/case-law-ingestion-core/publisher-refusal.test-helper";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { ConcurrentModificationError } from "@stll/errors/concurrent-modification-error";

import { SOURCE_TOTAL_ORIGIN } from "@/api/db/schema";
import type { SourceReportedTotal } from "@/api/handlers/case-law/ingestion/source-totals";

import {
  probeSourceTotalUnderPublisherHold,
  type RecordSourceTotalOptions,
  type RecordUnreadableTotalOptions,
  runSourceTotalPoll,
  SOURCE_TOTAL_POLL_TIMING,
  type SourceTotalPollOptions,
  type SourceTotalPollSummary,
  type SourceTotalPollTiming,
} from "./source-total-poll";

const DAY_IN_MS = 24 * 60 * 60 * 1000;

const TIMING = {
  wakeIntervalMs: 4000,
  staleAfterMs: 6 * DAY_IN_MS,
  probeTimeoutMs: 1000,
} as const satisfies SourceTotalPollTiming;

const NOW = Date.UTC(2026, 7, 11, 12, 0, 0);
const MINIMUM_HOLD_MS = 7 * DAY_IN_MS;

const adapter = (
  key: SourceAdapter["key"],
  getTotalCount: SourceAdapter["getTotalCount"] = async () => ({
    type: "no-count-endpoint",
  }),
  publisherRefusalHoldMs?: number,
) =>
  defineSourceAdapter({
    key,
    documentStage: "inline",
    sourceFields: {
      status: "declared",
      fields: {},
      listSourceFields: () => [],
    },
    sourceSurfaces: { surfaces: {} },
    language: "cs",
    minRequestIntervalMs: 1000,
    fetchPage: () => {
      throw new Error("fetchPage is not exercised by the poll");
    },
    getTotalCount,
    reconciliation: {
      heldRequiresDetail: false,
      ...(publisherRefusalHoldMs === undefined
        ? {}
        : { publisherRefusalHoldMs }),
      revisionOf: (payload) => payload,
      firstSlice: "1970-01-01",
      sliceOf: () => "1970-01-01",
      nextSlice: () => null,
      previousSlice: () => null,
      tipWindowDays: 1,
      listSlicePage: async () => {
        throw new Error("the totals poll must never list a source");
      },
      buildDecision: async () => {
        throw new Error("the totals poll must never build a decision");
      },
    },
  });

const unmeasured = (adapterKey: SourceAdapter["key"]): SourceReportedTotal => ({
  adapterKey,
  reportedTotal: null,
  reportedTotalAsOf: null,
  reportedTotalOrigin: null,
});

const measuredAt = (
  adapterKey: SourceAdapter["key"],
  reportedTotalAsOf: Date,
): SourceReportedTotal => ({
  adapterKey,
  reportedTotal: 10,
  reportedTotalAsOf,
  reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
});

type HarnessOptions = {
  adapters: readonly SourceAdapter[];
  holdRefusedSource?: SourceTotalPollOptions["holdRefusedSource"];
  probeHeldTotal?: SourceTotalPollOptions["probeHeldTotal"];
  readTotals?: () => Promise<readonly SourceReportedTotal[]>;
  recordTotal?: (options: RecordSourceTotalOptions) => Promise<boolean>;
  /** Sweeps to run before the harness drains. */
  sweeps: number;
  totals?: readonly SourceReportedTotal[];
};

type HarnessResult = {
  reports: SourceTotalPollSummary[];
  slept: number[];
  written: RecordSourceTotalOptions[];
  unreadable: RecordUnreadableTotalOptions[];
};

/**
 * Run the loop for a fixed number of sweeps, then drain. The clock only
 * advances through the sleeps the loop itself asks for, so the drain lands
 * between sweeps rather than inside one, and the staleness gate sees
 * exactly the time the pacing produced.
 */
const runHarness = async ({
  adapters,
  holdRefusedSource = async () => {
    throw new Error("No hold expected");
  },
  probeHeldTotal = async () => {
    throw new Error("No held probe expected");
  },
  readTotals,
  recordTotal,
  sweeps,
  totals = [],
}: HarnessOptions): Promise<HarnessResult> => {
  const reports: SourceTotalPollSummary[] = [];
  const slept: number[] = [];
  const written: RecordSourceTotalOptions[] = [];
  const unreadable: RecordUnreadableTotalOptions[] = [];
  const drainAt = NOW + sweeps * TIMING.wakeIntervalMs;
  let clock = NOW;

  await runSourceTotalPoll({
    adapters,
    holdRefusedSource,
    isDraining: () => clock >= drainAt,
    now: () => clock,
    probeHeldTotal,
    readTotals: readTotals ?? (async () => totals),
    recordTotal:
      recordTotal ??
      (async (options) => {
        written.push(options);
        return true;
      }),
    recordUnreadable: async (options) => {
      unreadable.push(options);
    },
    report: (summary) => {
      reports.push(summary);
    },
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    timing: TIMING,
  });

  return { reports, slept, written, unreadable };
};

test("a healthy poll refreshes a total before coverage reads it stale", () => {
  // The oldest a total gets while every ask succeeds: it falls due, the
  // next wake finds it, and the probe takes its whole budget.
  const worstAgeMs =
    SOURCE_TOTAL_POLL_TIMING.staleAfterMs +
    SOURCE_TOTAL_POLL_TIMING.wakeIntervalMs +
    SOURCE_TOTAL_POLL_TIMING.probeTimeoutMs;
  expect(worstAgeMs).toBeLessThan(COVERAGE_COUNT_FRESH_WITHIN_MS);
  // Room for a failed ask to be retried on later wakes before then.
  expect(COVERAGE_COUNT_FRESH_WITHIN_MS - worstAgeMs).toBeGreaterThanOrEqual(
    2 * SOURCE_TOTAL_POLL_TIMING.wakeIntervalMs,
  );
});

describe("runSourceTotalPoll", () => {
  test("a read that fails records since when, and leaves the total as it is", async () => {
    const { written, unreadable } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () =>
          sourceTotalProbeFailed("HttpStatus", null),
        ),
      ],
      sweeps: 1,
      totals: [unmeasured(ADAPTER_KEYS.CZ_US)],
    });
    expect(written).toEqual([]);
    expect(unreadable).toEqual([
      {
        adapterKey: ADAPTER_KEYS.CZ_US,
        at: new Date(NOW),
        errorTag: "HttpStatus",
      },
    ]);
  });

  test("a count on a basis the manifest does not declare is not used", async () => {
    const { written, unreadable } = await runHarness({
      adapters: [
        // The manifest declares the publisher's own count for this source.
        adapter(ADAPTER_KEYS.CZ_US, async () => ({
          type: "count",
          total: 8000,
          basis: "own-listing",
        })),
      ],
      sweeps: 1,
      totals: [unmeasured(ADAPTER_KEYS.CZ_US)],
    });
    expect(written).toEqual([]);
    expect(unreadable).toEqual([
      {
        adapterKey: ADAPTER_KEYS.CZ_US,
        at: new Date(NOW),
        errorTag: UNDECLARED_TOTAL_BASIS,
      },
    ]);
  });

  test("a lease failure before a publisher request stays due and does not count as a failed poll", async () => {
    let leaseAttempts = 0;
    let requests = 0;
    const key = ADAPTER_KEYS.COE_ECHR;
    const { reports, written } = await runHarness({
      adapters: [
        adapter(
          key,
          async () => {
            requests += 1;
            throw new AdapterFetchError({
              message: "Publisher count failed",
              adapterKey: key,
              cursor: null,
            });
          },
          MINIMUM_HOLD_MS,
        ),
      ],
      probeHeldTotal: async (_adapterKey, _minimumHoldMs, probe) => {
        leaseAttempts += 1;
        if (leaseAttempts === 1) {
          throw new ConcurrentModificationError({
            message: "Source lease claim failed",
          });
        }
        return await probe();
      },
      sweeps: 3,
    });

    expect(
      reports.map(({ polled, failed, lastErrorTag }) => [
        polled,
        failed,
        lastErrorTag,
      ]),
    ).toEqual([
      [0, 0, "ConcurrentModificationError"],
      [1, 1, "AdapterFetchError"],
    ]);
    expect(leaseAttempts).toBe(2);
    expect(requests).toBe(1);
    expect(written).toEqual([]);
  });

  test("a held publisher is first asked on the wake after the hold expires", async () => {
    let probes = 0;
    let wakes = 0;
    let nowMs = NOW;
    const deadline = NOW + TIMING.wakeIntervalMs;
    const { reports, written } = await runHarness({
      adapters: [
        adapter(
          ADAPTER_KEYS.COE_ECHR,
          async () => {
            probes += 1;
            return { type: "count", total: 40, basis: "publisher-stated" };
          },
          MINIMUM_HOLD_MS,
        ),
      ],
      probeHeldTotal: async (_adapterKey, _minimumHoldMs, probe) =>
        await probeSourceTotalUnderPublisherHold({
          probe,
          withLease: async (work) =>
            await work({
              publisherHeldUntilMs: nowMs < deadline ? deadline : undefined,
              beforeRemoteEffect: async (effect) => await effect(),
              extendHold: async () => {},
            }),
        }),
      readTotals: async () => {
        nowMs = NOW + wakes * TIMING.wakeIntervalMs;
        wakes += 1;
        return [];
      },
      sweeps: 2,
    });

    expect(probes).toBe(1);
    expect(written).toEqual([
      {
        adapterKey: ADAPTER_KEYS.COE_ECHR,
        asOf: new Date(deadline),
        total: 40,
        basis: "publisher-stated",
      },
    ]);
    expect(reports).toHaveLength(1);
  });

  test.each(["thrown", "returned"] as const)(
    "a typed count refusal %s extends the source hold before releasing the lease",
    async (shape) => {
      const refusal = await publisherSourceRefusalError({
        adapterKey: ADAPTER_KEYS.COE_ECHR,
        message: "Publisher request refused",
        retryAfter: "864000",
      });
      const events: string[] = [];
      const { reports, written } = await runHarness({
        adapters: [
          adapter(
            ADAPTER_KEYS.COE_ECHR,
            async () => {
              events.push("ask");
              if (shape === "thrown") {
                throw refusal;
              }
              return sourceTotalProbeFailed("http-status", refusal);
            },
            MINIMUM_HOLD_MS,
          ),
        ],
        probeHeldTotal: async (_adapterKey, _minimumHoldMs, probe) =>
          await probeSourceTotalUnderPublisherHold({
            probe,
            withLease: async (work) => {
              events.push("leased");
              try {
                return await work({
                  publisherHeldUntilMs: undefined,
                  beforeRemoteEffect: async (effect) => await effect(),
                  extendHold: async (error) => {
                    expect(error).toBe(refusal);
                    events.push("held");
                  },
                });
              } finally {
                events.push("released");
              }
            },
          }),
        sweeps: 2,
      });

      expect(events).toEqual(["leased", "ask", "held", "released"]);
      expect(written).toEqual([]);
      expect(reports).toHaveLength(1);
      expect(reports.at(0)).toMatchObject({ polled: 1, failed: 1 });
    },
  );

  test.each(["returned", "thrown"] as const)(
    "a refusal its adapter has %s holds the source across a restart",
    async (shape) => {
      const key = ADAPTER_KEYS.CZ_US;
      const refusal = await publisherSourceRefusalError({
        adapterKey: key,
        message: "Count refused",
      });
      let asked = 0;
      let heldUntilMs: number | undefined;
      const holds: Parameters<
        SourceTotalPollOptions["holdRefusedSource"]
      >[0][] = [];
      // Each run is a new process: only the stored deadline is carried over.
      const restart = async () =>
        await runHarness({
          adapters: [
            adapter(key, async () => {
              asked += 1;
              if (shape === "thrown") {
                throw refusal;
              }
              return sourceTotalProbeFailed("http-status", refusal);
            }),
          ],
          holdRefusedSource: async (hold) => {
            holds.push(hold);
            heldUntilMs = NOW + TIMING.wakeIntervalMs;
          },
          sweeps: 1,
          totals: [{ ...unmeasured(key), publisherHeldUntilMs: heldUntilMs }],
        });

      const { unreadable } = await restart();
      expect(unreadable).toHaveLength(1);
      expect(holds).toEqual([{ adapterKey: key, error: refusal }]);

      await restart();
      expect(asked).toBe(1);
    },
  );

  test("a hold that could not be stored is the failure recorded", async () => {
    const refusal = await publisherSourceRefusalError({
      adapterKey: ADAPTER_KEYS.CZ_US,
      message: "Count refused",
    });
    const { unreadable } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () =>
          sourceTotalProbeFailed("http-status", refusal),
        ),
      ],
      holdRefusedSource: async () => {
        throw new ConcurrentModificationError({ message: "Not stored" });
      },
      sweeps: 1,
    });
    expect(unreadable.map(({ errorTag }) => errorTag)).toEqual([
      "ConcurrentModificationError",
    ]);
  });

  test("records what a publisher states, once, and stays quiet while it is fresh", async () => {
    const sweeps = 3;
    const { reports, slept, written } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => ({
          type: "count",
          total: 8000,
          basis: "publisher-stated",
        })),
      ],
      sweeps,
      totals: [unmeasured(ADAPTER_KEYS.CZ_US)],
    });

    // The read keeps answering "never measured", so only the ask gate stops
    // the later sweeps: one write across three wakes, not one per wake.
    expect(written).toEqual([
      {
        adapterKey: ADAPTER_KEYS.CZ_US,
        asOf: new Date(NOW),
        total: 8000,
        basis: "publisher-stated",
      },
    ]);
    expect(reports).toEqual([
      {
        polled: 1,
        recorded: 1,
        noCount: 0,
        failed: 0,
        unknownSource: 0,
        lastErrorTag: undefined,
      },
    ]);
    // Sliced pacing: the gap between sweeps is the interval, not one sleep.
    expect(slept.reduce((sum, ms) => sum + ms, 0)).toBe(
      TIMING.wakeIntervalMs * sweeps,
    );
  });

  test("a source that answers nothing is not re-asked on the next wake", async () => {
    let probes = 0;
    const { reports, written } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => {
          probes += 1;
          // A publisher that exposes no count: nothing is persisted, so only
          // the ask gate can stop the next wake re-probing it.
          return { type: "no-count-endpoint" };
        }),
      ],
      sweeps: 4,
      totals: [unmeasured(ADAPTER_KEYS.CZ_US)],
    });

    expect(probes).toBe(1);
    expect(written).toEqual([]);
    expect(reports).toHaveLength(1);
    expect(reports.at(0)).toMatchObject({ polled: 1, noCount: 1 });
  });

  test("a fresh total asks nobody and reports nothing", async () => {
    const { reports, written } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => ({
          type: "count",
          total: 8000,
          basis: "publisher-stated",
        })),
      ],
      sweeps: 2,
      totals: [measuredAt(ADAPTER_KEYS.CZ_US, new Date(NOW - DAY_IN_MS))],
    });

    expect(written).toEqual([]);
    expect(reports).toEqual([]);
  });

  test("a probe that fails or states no count records nothing", async () => {
    const { reports, written } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => {
          throw new Error("publisher unreachable");
        }),
        adapter(ADAPTER_KEYS.CZ_REGIONAL, async () => ({
          type: "no-count-endpoint",
        })),
      ],
      sweeps: 1,
      totals: [
        unmeasured(ADAPTER_KEYS.CZ_US),
        unmeasured(ADAPTER_KEYS.CZ_REGIONAL),
      ],
    });

    // The stored total is the last figure a publisher actually stated; a
    // failed probe is not evidence that it changed.
    expect(written).toEqual([]);
    expect(reports.at(0)).toMatchObject({
      polled: 2,
      recorded: 0,
      noCount: 1,
      failed: 1,
      unknownSource: 0,
    });
    expect(reports.at(0)?.lastErrorTag).toBe("Error");
  });

  test("one publisher's failure does not lose another's answer", async () => {
    const { reports, written } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => {
          throw new Error("publisher unreachable");
        }),
        adapter(ADAPTER_KEYS.CZ_REGIONAL, async () => ({
          type: "count",
          total: 4321,
          basis: "publisher-stated",
        })),
      ],
      sweeps: 1,
      totals: [
        unmeasured(ADAPTER_KEYS.CZ_US),
        unmeasured(ADAPTER_KEYS.CZ_REGIONAL),
      ],
    });

    expect(written.map(({ adapterKey }) => adapterKey)).toEqual([
      ADAPTER_KEYS.CZ_REGIONAL,
    ]);
    expect(reports.at(0)).toMatchObject({ recorded: 1, failed: 1 });
  });

  test("a write rejection is counted, not thrown, and the loop continues", async () => {
    const sweeps = 2;
    const { reports, slept } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => ({
          type: "count",
          total: 8000,
          basis: "publisher-stated",
        })),
      ],
      recordTotal: async () => {
        throw new TypeError("reported total must be a positive integer");
      },
      sweeps,
      totals: [unmeasured(ADAPTER_KEYS.CZ_US)],
    });

    expect(reports.at(0)).toMatchObject({ polled: 1, failed: 1, recorded: 0 });
    // The rejection reached the tally instead of the loop: it kept pacing
    // every wake rather than unwinding on the first bad write.
    expect(slept.reduce((sum, ms) => sum + ms, 0)).toBe(
      TIMING.wakeIntervalMs * sweeps,
    );
  });

  test("an adapter with no source row is counted as registry drift", async () => {
    const { reports } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => ({
          type: "count",
          total: 8000,
          basis: "publisher-stated",
        })),
      ],
      recordTotal: async () => false,
      sweeps: 1,
      totals: [unmeasured(ADAPTER_KEYS.CZ_US)],
    });

    expect(reports.at(0)).toMatchObject({
      polled: 1,
      recorded: 0,
      unknownSource: 1,
    });
  });

  test("a failed read is reported rather than read as a fresh corpus", async () => {
    let reads = 0;
    const { reports } = await runHarness({
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => ({
          type: "count",
          total: 8000,
          basis: "publisher-stated",
        })),
      ],
      readTotals: async () => {
        reads += 1;
        throw new Error("database unreachable");
      },
      sweeps: 1,
    });

    expect(reads).toBeGreaterThan(0);
    expect(reports.at(0)).toMatchObject({ polled: 0, failed: 0 });
    expect(reports.at(0)?.lastErrorTag).toBe("Error");
  });

  test("a draining process is not asked for a sweep", async () => {
    let reads = 0;

    await runSourceTotalPoll({
      holdRefusedSource: async () => undefined,
      adapters: [
        adapter(ADAPTER_KEYS.CZ_US, async () => ({
          type: "count",
          total: 8000,
          basis: "publisher-stated",
        })),
      ],
      isDraining: () => true,
      now: () => NOW,
      probeHeldTotal: async () => null,
      readTotals: async () => {
        reads += 1;
        return [];
      },
      recordTotal: async () => true,
      recordUnreadable: async () => undefined,
      report: () => undefined,
      sleep: async () => undefined,
      timing: TIMING,
    });

    expect(reads).toBe(0);
  });

  test("each publisher's answer is dated when it arrived, not by the slowest", async () => {
    let clock = NOW;
    let fastAnswered = false;
    // The slow publisher answers a minute later, once the fast answer's time
    // has been read.
    const fastDated = Promise.withResolvers<undefined>();
    const written: RecordSourceTotalOptions[] = [];
    const unreadable: RecordUnreadableTotalOptions[] = [];
    await runSourceTotalPoll({
      holdRefusedSource: async () => undefined,
      adapters: [
        adapter(ADAPTER_KEYS.CZ_NSS, async () => {
          fastAnswered = true;
          return sourceTotalProbeFailed("http-status", null);
        }),
        adapter(ADAPTER_KEYS.CZ_US, async () => {
          await fastDated.promise;
          clock += 60_000;
          return { type: "count", total: 8000, basis: "publisher-stated" };
        }),
      ],
      isDraining: () => clock > NOW + 60_000,
      probeHeldTotal: async () => null,
      now: () => {
        if (fastAnswered) {
          fastDated.resolve(undefined);
        }
        return clock;
      },
      readTotals: async () => [
        unmeasured(ADAPTER_KEYS.CZ_NSS),
        unmeasured(ADAPTER_KEYS.CZ_US),
      ],
      recordTotal: async (options) => {
        written.push(options);
        return true;
      },
      recordUnreadable: async (options) => {
        unreadable.push(options);
      },
      report: () => undefined,
      sleep: async (ms) => {
        clock += ms;
      },
      timing: TIMING,
    });

    expect(unreadable).toEqual([
      {
        adapterKey: ADAPTER_KEYS.CZ_NSS,
        at: new Date(NOW),
        errorTag: "http-status",
      },
    ]);
    expect(written).toEqual([
      {
        adapterKey: ADAPTER_KEYS.CZ_US,
        asOf: new Date(NOW + 60_000),
        total: 8000,
        basis: "publisher-stated",
      },
    ]);
  });
});
