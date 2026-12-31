import { Result } from "better-result";
import { afterEach, expect, expectTypeOf, mock, spyOn, test } from "bun:test";

import {
  type LogRecord,
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";

import {
  type AdmittedWork,
  admitWork,
  assertWorkAdmission,
  createWorkAdmission,
  resetWorkAdmissionForTesting,
  type WorkAdmission,
  WorkDeadlineError,
  WorkRefusal,
} from "./work-admission";
import { WORK_POOLS } from "./work-pools";

afterEach(() => {
  mock.restore();
  resetLogSinkForTesting();
});

test("a pool admits a test's work whatever the test process holds", async () => {
  spyOn(process.memoryUsage, "rss").mockReturnValue(Number.MAX_SAFE_INTEGER);
  const admitted = await Promise.all(
    WORK_POOLS.map(
      async (pool) =>
        await admitWork({
          pool,
          kind: "crowded-process",
          run: async () => await Promise.resolve(pool),
        }),
    ),
  );
  expect(admitted).toEqual(WORK_POOLS.map((pool) => Result.ok(pool)));
});

test("process admission uses the scoped memory reader and restores its default", async () => {
  let rssBytes = Number.MAX_SAFE_INTEGER;
  let readings = 0;
  resetWorkAdmissionForTesting({
    readRssBytes: () => {
      readings += 1;
      return rssBytes;
    },
  });
  const refused = await admitWork({
    pool: "heavy-sidecar",
    kind: "memory-fixture",
    run: async () => "admitted",
  });
  expect(
    Result.isError(refused) &&
      WorkRefusal.is(refused.error) &&
      refused.error.reason === "memory",
  ).toBe(true);

  rssBytes = 0;
  const admitted = await admitWork({
    pool: "heavy-sidecar",
    kind: "memory-fixture",
    run: async () => "admitted",
  });
  expect(Result.isOk(admitted) && admitted.value).toBe("admitted");

  resetWorkAdmissionForTesting();
  const previousReadings = readings;
  await admitWork({
    pool: "heavy-sidecar",
    kind: "default-memory-reader",
    run: async () => "restored",
  });
  expect(readings).toBe(previousReadings);
});

test("the process pool resets only after admitted work settles", async () => {
  let release: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    started = resolve;
  });
  const running = admitWork({
    pool: "heavy-sidecar",
    kind: "test-reset",
    run: async () => {
      started();
      await blocked;
    },
  });
  await reached;

  expect(resetWorkAdmissionForTesting).toThrow(
    "Cannot reset work admission while work is active",
  );
  release();
  await running;
  expect(resetWorkAdmissionForTesting).not.toThrow();
});

test("memory pressure refuses new work", async () => {
  const records: LogRecord[] = [];
  setLogSinkForTesting((record) => {
    records.push(record);
  });
  const admission = createWorkAdmission({
    readRssBytes: () => Number.MAX_SAFE_INTEGER,
  });
  const result = await admission.admit({
    pool: "heavy-sidecar",
    kind: "test",
    run: async () => 1,
  });
  expect(Result.isError(result)).toBe(true);
  if (Result.isError(result)) {
    expect(result.error).toBeInstanceOf(WorkRefusal);
    if (!WorkRefusal.is(result.error)) {
      throw new Error("expected work refusal");
    }
    expect(result.error.reason).toBe("memory");
  }
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    message: "work.refused",
    attributes: {
      pool: "heavy-sidecar",
      kind: "test",
      reason: "memory",
      retryAfterMs: expect.any(Number),
      waitedMs: expect.any(Number),
      bytes: 0,
    },
  });
});

test("admission emits no refusal event", async () => {
  const records: LogRecord[] = [];
  setLogSinkForTesting((record) => {
    records.push(record);
  });
  const admission = createWorkAdmission({ readRssBytes: () => 0 });
  await admission.admit({
    pool: "heavy-sidecar",
    kind: "test",
    bytes: 42,
    run: async () => undefined,
  });
  expect(records.filter(({ message }) => message === "work.refused")).toEqual(
    [],
  );
});

type AcceptedAsWork<Run, T> = Run extends AdmittedWork<T> ? true : false;

test("generator work is rejected by the admission contract", () => {
  expectTypeOf<
    AcceptedAsWork<() => Promise<number>, number>
  >().toEqualTypeOf<true>();
  expectTypeOf<
    AcceptedAsWork<
      () => Promise<AsyncGenerator<never, number>>,
      AsyncGenerator<never, number>
    >
  >().toEqualTypeOf<false>();
  expectTypeOf<
    AcceptedAsWork<
      () => Promise<Generator<never, number>>,
      Generator<never, number>
    >
  >().toEqualTypeOf<false>();
});

test("deadline aborts with a typed reason but holds the slot until run settles", async () => {
  const admission = createWorkAdmission({ readRssBytes: () => 0 });
  const aborted = Promise.withResolvers<undefined>();
  let proof: WorkAdmission | undefined;
  let settle: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const running = admission.admit({
    pool: "heavy-sidecar",
    kind: "test",
    deadlineMs: 5,
    run: async (value) => {
      proof = value;
      await new Promise<void>((resolve) => {
        value.signal.addEventListener(
          "abort",
          () => {
            expect(value.signal.reason).toBeInstanceOf(WorkDeadlineError);
            aborted.resolve(undefined);
            resolve();
          },
          { once: true },
        );
      });
      await blocked;
    },
  });
  await aborted.promise;
  const refused = await admission.admit({
    pool: "heavy-sidecar",
    kind: "next",
    run: async () => undefined,
  });
  expect(Result.isError(refused)).toBe(true);
  settle();
  await running;
  const settledProof = proof;
  if (settledProof === undefined) {
    throw new Error("expected proof");
  }
  expect(() => assertWorkAdmission(settledProof)).toThrow("outlived");
});

test("shared child-worker RSS budget allows heavy + pdf-render together but never exceeds the container ceiling", async () => {
  const admission = createWorkAdmission({ readRssBytes: () => 0 });
  const releaseHeavy = Promise.withResolvers<undefined>();
  const releasePdf = Promise.withResolvers<undefined>();
  const heavyEntered = Promise.withResolvers<undefined>();
  const pdfEntered = Promise.withResolvers<undefined>();
  const maskEntered = Promise.withResolvers<undefined>();

  let peakChildRssBytes = 0;
  const trackPeak = () => {
    const active = admission.childWorkerStats().bytesInFlight;
    if (active > peakChildRssBytes) {
      peakChildRssBytes = active;
    }
  };

  const heavy = admission.admit({
    pool: "docx-heavy",
    kind: "compare",
    run: async () => {
      trackPeak();
      heavyEntered.resolve(undefined);
      await releaseHeavy.promise;
      return "heavy";
    },
  });
  await heavyEntered.promise;

  // pdf-render (512 MiB) enters immediately alongside docx-heavy (896 MiB):
  // 896 + 512 = 1408 MiB == childWorkerRssBudgetBytes.
  const pdf = admission.admit({
    pool: "pdf-render",
    kind: "pdf",
    run: async () => {
      trackPeak();
      pdfEntered.resolve(undefined);
      await releasePdf.promise;
      return "pdf";
    },
  });
  await pdfEntered.promise;
  expect(admission.childWorkerStats().bytesInFlight).toBe(1408 * 1024 * 1024);

  // A 3rd child (document-mask, 384 MiB) would exceed 1408 MiB, so it waits
  // until one of the active children releases.
  let maskStarted = false;
  const mask = admission.admit({
    pool: "document-mask",
    kind: "mask",
    run: async () => {
      maskStarted = true;
      trackPeak();
      maskEntered.resolve(undefined);
      return "mask";
    },
  });
  await Promise.resolve();
  expect(maskStarted).toBe(false);
  expect(admission.childWorkerStats().queued).toBe(1);

  releasePdf.resolve(undefined);
  await pdf;
  await maskEntered.promise;
  expect(maskStarted).toBe(true);
  releaseHeavy.resolve(undefined);
  await Promise.all([heavy, mask]);

  expect(peakChildRssBytes).toBeLessThanOrEqual(1408 * 1024 * 1024);
  expect(admission.childWorkerStats().bytesInFlight).toBe(0);
});
