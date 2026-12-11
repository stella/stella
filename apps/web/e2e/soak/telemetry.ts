import type { CDPSession, Page } from "@playwright/test";
import { Result } from "better-result";

const LONG_TASK_THRESHOLD_MS = 50;
const SLOW_FRAME_THRESHOLD_MS = 50;
const MAX_BUFFERED_SAMPLES = 4000;

export type WindowMetricsBatch = {
  readonly longTaskDurationsMs: readonly number[];
  readonly frameGapsMs: readonly number[];
};

export type HeapIntervalSummary = {
  readonly startStep: number;
  readonly endStep: number;
  readonly sampleCount: number;
  readonly baselineBytes: number;
  readonly latestBytes: number;
  readonly peakBytes: number;
  readonly deltaBytes: number;
};

export type SoakTelemetrySummary = {
  readonly longTasks: {
    readonly count: number;
    readonly totalBlockingTimeMs: number;
    readonly maxDurationMs: number;
    readonly p95DurationMs: number;
  };
  readonly frames: {
    readonly slowFrameCount: number;
    readonly maxGapMs: number;
    readonly p95GapMs: number;
  };
  readonly heap: {
    readonly intervalCount: number;
    readonly peakBytes: number;
    readonly maxIntervalDeltaBytes: number;
    readonly intervals: readonly HeapIntervalSummary[];
  };
};

type MutableHeapInterval = {
  startStep: number;
  endStep: number;
  sampleCount: number;
  baselineBytes: number;
  latestBytes: number;
  peakBytes: number;
};

const percentile = (values: readonly number[], ratio: number): number => {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].toSorted((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  );
  return sorted.at(index) ?? 0;
};

const roundTenths = (value: number): number => Math.round(value * 10) / 10;

/**
 * Accumulates structural performance telemetry (long tasks, slow animation
 * frame gaps, and reload-aware post-GC JS heap intervals) across a soak run.
 * Records only numeric timings and byte counts — never URLs, text, or cookies.
 */
export class SoakTelemetryLedger {
  private readonly longTaskDurationsMs: number[] = [];
  private readonly frameGapsMs: number[] = [];
  private readonly intervals: MutableHeapInterval[] = [];

  recordWindowBatch(batch: WindowMetricsBatch): void {
    for (const duration of batch.longTaskDurationsMs) {
      if (Number.isFinite(duration) && duration >= 0) {
        this.longTaskDurationsMs.push(duration);
      }
    }
    for (const gap of batch.frameGapsMs) {
      if (Number.isFinite(gap) && gap >= 0) {
        this.frameGapsMs.push(gap);
      }
    }
  }

  recordHeapSample({
    bytes,
    resetInterval,
    step,
  }: {
    bytes: number;
    resetInterval: boolean;
    step: number;
  }): void {
    if (!Number.isFinite(bytes) || bytes < 0) {
      return;
    }
    const current = this.intervals.at(-1);
    if (resetInterval || current === undefined) {
      this.intervals.push({
        startStep: step,
        endStep: step,
        sampleCount: 1,
        baselineBytes: bytes,
        latestBytes: bytes,
        peakBytes: bytes,
      });
      return;
    }
    current.endStep = step;
    current.sampleCount += 1;
    current.latestBytes = bytes;
    if (bytes > current.peakBytes) {
      current.peakBytes = bytes;
    }
  }

  summarize(): SoakTelemetrySummary {
    let totalBlockingTimeMs = 0;
    let maxLongTaskMs = 0;
    for (const duration of this.longTaskDurationsMs) {
      if (duration > LONG_TASK_THRESHOLD_MS) {
        totalBlockingTimeMs += duration - LONG_TASK_THRESHOLD_MS;
      }
      if (duration > maxLongTaskMs) {
        maxLongTaskMs = duration;
      }
    }

    let slowFrameCount = 0;
    let maxFrameGapMs = 0;
    for (const gap of this.frameGapsMs) {
      if (gap > SLOW_FRAME_THRESHOLD_MS) {
        slowFrameCount += 1;
      }
      if (gap > maxFrameGapMs) {
        maxFrameGapMs = gap;
      }
    }

    const intervals: HeapIntervalSummary[] = this.intervals.map((interval) => ({
      ...interval,
      deltaBytes: interval.latestBytes - interval.baselineBytes,
    }));

    let peakBytes = 0;
    let maxIntervalDeltaBytes = 0;
    for (const interval of intervals) {
      if (interval.peakBytes > peakBytes) {
        peakBytes = interval.peakBytes;
      }
      if (interval.deltaBytes > maxIntervalDeltaBytes) {
        maxIntervalDeltaBytes = interval.deltaBytes;
      }
    }

    return {
      longTasks: {
        count: this.longTaskDurationsMs.length,
        totalBlockingTimeMs: roundTenths(totalBlockingTimeMs),
        maxDurationMs: roundTenths(maxLongTaskMs),
        p95DurationMs: roundTenths(percentile(this.longTaskDurationsMs, 0.95)),
      },
      frames: {
        slowFrameCount,
        maxGapMs: roundTenths(maxFrameGapMs),
        p95GapMs: roundTenths(percentile(this.frameGapsMs, 0.95)),
      },
      heap: {
        intervalCount: intervals.length,
        peakBytes,
        maxIntervalDeltaBytes,
        intervals,
      },
    };
  }
}

export type SoakTelemetryCollector = {
  drainWindowMetrics: () => Promise<void>;
  sampleHeap: (params: {
    step: number;
    resetInterval: boolean;
  }) => Promise<void>;
  summarize: () => SoakTelemetrySummary;
  dispose: () => Promise<void>;
};

const readUsedHeapBytes = async (cdp: CDPSession): Promise<number | null> => {
  const collected = await Result.tryPromise(async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    const response = await cdp.send("Performance.getMetrics");
    const metric = response.metrics.find(
      (entry) => entry.name === "JSHeapUsedSize",
    );
    return metric?.value ?? null;
  });
  return Result.isOk(collected) ? collected.value : null;
};

/**
 * Installs a browser-side long-task and rAF frame-gap observer plus a CDP
 * session for post-GC JS heap sampling. Call before the first `page.goto`.
 */
export const attachSoakTelemetry = async (
  page: Page,
): Promise<SoakTelemetryCollector> => {
  const ledger = new SoakTelemetryLedger();

  await page.addInitScript(
    ({ maxSamples }: { maxSamples: number }) => {
      const longTaskDurationsMs: number[] = [];
      const frameGapsMs: number[] = [];

      if (typeof PerformanceObserver !== "undefined") {
        try {
          const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (longTaskDurationsMs.length < maxSamples) {
                longTaskDurationsMs.push(entry.duration);
              }
            }
          });
          observer.observe({ type: "longtask", buffered: true });
        } catch {
          // Browsers without longtask observer support still report rAF gaps.
        }
      }

      let lastFrameMs: number | null = null;
      const tick = (nowMs: number) => {
        if (lastFrameMs !== null && document.visibilityState === "visible") {
          const gap = nowMs - lastFrameMs;
          if (gap > 34 && frameGapsMs.length < maxSamples) {
            frameGapsMs.push(gap);
          }
        }
        lastFrameMs = nowMs;
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(tick);
        }
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(tick);
      }

      Object.defineProperty(globalThis, "__stellaSoakTelemetryDrain", {
        configurable: true,
        enumerable: false,
        value: () => ({
          longTaskDurationsMs: longTaskDurationsMs.splice(0),
          frameGapsMs: frameGapsMs.splice(0),
        }),
      });
    },
    { maxSamples: MAX_BUFFERED_SAMPLES },
  );

  const cdpResult = await Result.tryPromise(async () => {
    const session = await page.context().newCDPSession(page);
    await session.send("Performance.enable");
    await session.send("HeapProfiler.enable");
    return session;
  });
  const cdp = Result.isOk(cdpResult) ? cdpResult.value : null;

  const drainWindowMetrics = async (): Promise<void> => {
    const drained = await Result.tryPromise(
      async () =>
        await page.evaluate((): WindowMetricsBatch => {
          type DrainGlobal = typeof globalThis & {
            __stellaSoakTelemetryDrain?: () => WindowMetricsBatch;
          };
          const drain = (globalThis as DrainGlobal).__stellaSoakTelemetryDrain;
          return typeof drain === "function"
            ? drain()
            : { longTaskDurationsMs: [], frameGapsMs: [] };
        }),
    );
    if (Result.isOk(drained)) {
      ledger.recordWindowBatch(drained.value);
    }
  };

  const sampleHeap = async ({
    resetInterval,
    step,
  }: {
    step: number;
    resetInterval: boolean;
  }): Promise<void> => {
    if (cdp === null) {
      return;
    }
    const bytes = await readUsedHeapBytes(cdp);
    if (bytes !== null) {
      ledger.recordHeapSample({ bytes, resetInterval, step });
    }
  };

  const dispose = async (): Promise<void> => {
    if (cdp !== null) {
      await Result.tryPromise(async () => await cdp.detach());
    }
  };

  return {
    drainWindowMetrics,
    sampleHeap,
    summarize: () => ledger.summarize(),
    dispose,
  };
};
