import { describe, expect, test } from "bun:test";

import { SoakTelemetryLedger } from "../soak/telemetry";

describe("SoakTelemetryLedger", () => {
  test("aggregates long-task blocking time, slow frames, and percentiles across window drains", () => {
    const ledger = new SoakTelemetryLedger();
    ledger.recordWindowBatch({
      longTaskDurationsMs: [55, 120, 80],
      frameGapsMs: [40, 62, 110],
    });
    ledger.recordWindowBatch({
      longTaskDurationsMs: [60, Number.NaN, -5],
      frameGapsMs: [45, Number.POSITIVE_INFINITY],
    });

    const summary = ledger.summarize();
    expect(summary.longTasks).toEqual({
      count: 4,
      // (55-50) + (120-50) + (80-50) + (60-50) = 5 + 70 + 30 + 10 = 115
      totalBlockingTimeMs: 115,
      maxDurationMs: 120,
      p95DurationMs: 120,
    });
    expect(summary.frames).toEqual({
      slowFrameCount: 2,
      maxGapMs: 110,
      p95GapMs: 110,
    });
  });

  test("resets heap interval baselines on reload while preserving peak growth across intervals", () => {
    const ledger = new SoakTelemetryLedger();
    ledger.recordHeapSample({
      step: 0,
      bytes: 20_000_000,
      resetInterval: true,
    });
    ledger.recordHeapSample({
      step: 25,
      bytes: 26_000_000,
      resetInterval: false,
    });
    ledger.recordHeapSample({
      step: 50,
      bytes: 30_000_000,
      resetInterval: false,
    });

    // Full-page reload resets baseline; grows by +4 MiB afterward.
    ledger.recordHeapSample({
      step: 51,
      bytes: 18_000_000,
      resetInterval: true,
    });
    ledger.recordHeapSample({
      step: 75,
      bytes: 22_000_000,
      resetInterval: false,
    });

    const summary = ledger.summarize();
    expect(summary.heap.intervalCount).toBe(2);
    expect(summary.heap.peakBytes).toBe(30_000_000);
    expect(summary.heap.maxIntervalDeltaBytes).toBe(10_000_000);
    expect(summary.heap.intervals).toEqual([
      {
        startStep: 0,
        endStep: 50,
        sampleCount: 3,
        baselineBytes: 20_000_000,
        latestBytes: 30_000_000,
        peakBytes: 30_000_000,
        deltaBytes: 10_000_000,
      },
      {
        startStep: 51,
        endStep: 75,
        sampleCount: 2,
        baselineBytes: 18_000_000,
        latestBytes: 22_000_000,
        peakBytes: 22_000_000,
        deltaBytes: 4_000_000,
      },
    ]);
  });
});
