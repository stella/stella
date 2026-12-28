import { Panic, TaggedError, UnhandledException } from "better-result";
import {
  DelayedError,
  getDefaultBackendFactory,
  Queue,
  UnrecoverableError,
} from "bullmq";
import type { BackendFactory, RedisQueueBackend, WorkerListener } from "bullmq";
import { RedisClient } from "bun";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { withTimeout } from "@stll/concurrency/with-timeout";
import { assertProperty } from "@stll/property-testing";

import { rootDb } from "@/api/db/root";
import {
  BULLMQ_QUEUE_HOSTS,
  BullMqWorker,
  clearRetiredBullMqQueues,
  createBullMqWorkerHost,
} from "@/api/lib/bullmq-queue";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { REDIS_REPLY_BACKOFF_INITIAL_MS } from "@/api/lib/redis-error-classification";

class QueueProbeError extends TaggedError("QueueProbeError")<{
  message: string;
  cause: unknown;
}> {}

const redisUrl = process.env["REDIS_URL"];
const enabled = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
const SETTLE_TIMEOUT_MS = 5000;

describe.skipIf(!enabled)("retired queues", () => {
  test("a start clears every job they hold and leaves other queues alone", async () => {
    const suffix = Bun.randomUUIDv7();
    const retired = `retired-${suffix}`;
    const other = `other-${suffix}`;
    const connection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const retiredQueue = new Queue(retired, { connection });
    const otherQueue = new Queue(other, { connection });
    // Never runs: it only takes a job, as a worker stopped in the middle does.
    const interrupted = new BullMqWorker(retired, async () => {}, {
      autorun: false,
      connection,
      errorLog: { event: "test.worker_error" },
    });
    const store = new RedisClient(redisUrl);
    const keysOf = async (name: string) => await store.keys(`bull:${name}:*`);
    try {
      await retiredQueue.add("step", { stepIndex: 0 });
      expect(
        await interrupted.getNextJob("interrupted", { block: false }),
      ).toBeDefined();
      await retiredQueue.add("step", { stepIndex: 1 });
      await retiredQueue.add("step", { stepIndex: 2 }, { delay: 3_600_000 });
      await otherQueue.add("step", { stepIndex: 3 });
      expect(
        await retiredQueue.getJobCounts("active", "wait", "delayed"),
      ).toEqual({ active: 1, wait: 1, delayed: 1 });

      await clearRetiredBullMqQueues([retired]);

      expect(await keysOf(retired)).toEqual([]);
      expect(await otherQueue.getJobCounts("wait")).toEqual({ wait: 1 });

      // The next start finds nothing and leaves nothing.
      await clearRetiredBullMqQueues([retired]);
      expect(await keysOf(retired)).toEqual([]);
    } finally {
      await interrupted.close(true);
      await otherQueue.obliterate({ force: true });
      await otherQueue.close();
      await retiredQueue.close();
      connection.disconnect();
      store.close();
    }
  });
});
// Three refused fetches in a row open a 4 s window; a handed-over job must
// start well inside it.
const REFUSED_FETCHES = 3;
const HANDOVER_DEADLINE_MS = 2000;
const ATTEMPTS = 3;

const failureCases = (marker: string) => {
  const failures = [
    {
      type: "tagged",
      error: new QueueProbeError({
        message: "Application failure",
        cause: new Error(marker),
      }),
    },
    { type: "panic", error: new Panic({ message: marker }) },
    {
      type: "unhandled",
      error: new UnhandledException({ cause: new Error(marker) }),
    },
    { type: "library", error: new Error(marker) },
    { type: "terminal", error: new UnrecoverableError(marker) },
  ] as const;
  for (const { error } of failures) {
    // Bun's native stack formatting can omit the message. The probe owns its
    // sensitive trace so it tests queue sanitization independently of that.
    error.stack = `${error.name}: ${marker}\n    at queueFailureProbe (${marker}:1:1)`;
  }
  return failures;
};

type ProbeData = { failure: ReturnType<typeof failureCases>[number]["type"] };

describe.skipIf(!enabled)("queue failure records over Valkey", () => {
  test("the derivative host consumes API-enqueued work and retains failed work for retry", async () => {
    const prefix = `derivative-host-probe-${Bun.randomUUIDv7()}`;
    const queueConnection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const workerConnection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const queue = new Queue<{ crash: boolean }>("file-derivatives", {
      connection: queueConnection,
      prefix,
    });
    const completed = Promise.withResolvers<undefined>();
    const failed = Promise.withResolvers<undefined>();
    const host = createBullMqWorkerHost(
      "file-derivative-worker",
      { db: rootDb },
      "enabled",
      [
        () => {
          const worker = new BullMqWorker<{ crash: boolean }>(
            "file-derivatives",
            async ({ data }) => {
              if (data.crash) {
                throw new Error("simulated process loss");
              }
              completed.resolve(undefined);
            },
            {
              errorLog: { event: "test.worker_error" },
              connection: workerConnection,
              prefix,
            },
          );
          worker.on("failed", () => failed.resolve(undefined));
          return {
            queues: ["file-derivatives"] as const,
            close: async () => await worker.close(),
          };
        },
      ],
    );
    try {
      await queue.add("api-produced", { crash: false });
      await withTimeout(async () => await completed.promise, {
        label: "derivative host completion",
        timeoutMs: SETTLE_TIMEOUT_MS,
      });
      const retryable = await queue.add(
        "crash",
        { crash: true },
        { attempts: 2, backoff: { type: "fixed", delay: 60_000 } },
      );
      await withTimeout(async () => await failed.promise, {
        label: "derivative host failure",
        timeoutMs: SETTLE_TIMEOUT_MS,
      });
      if (retryable.id === undefined) {
        throw new TypeError("Retryable derivative job must have an id");
      }
      const stored = await queue.getJob(retryable.id);
      expect(await stored?.getState()).toBe("delayed");
      expect(stored?.attemptsMade).toBe(1);
    } finally {
      await host.close();
      await queue.obliterate({ force: true });
      await queue.close();
      queueConnection.disconnect();
      workerConnection.disconnect();
    }
  });

  test("every registered queue stores fixed failure records", async () => {
    await assertProperty(
      "every registered queue stores fixed failure records",
      fc.asyncProperty(fc.string({ maxLength: 64 }), async (suffix) => {
        const marker = `SENTINEL_QUEUE_TEXT_${suffix}`;
        const failures = failureCases(marker);
        for (const queueName of Object.keys(BULLMQ_QUEUE_HOSTS)) {
          const prefix = `queue-failure-probe-${Bun.randomUUIDv7()}`;
          const queueConnection = createBullMqConnection({
            storeClass: "durable-coordination",
          });
          const workerConnection = createBullMqConnection({
            storeClass: "durable-coordination",
          });
          const queue = new Queue<ProbeData>(queueName, {
            connection: queueConnection,
            prefix,
          });
          const worker = new BullMqWorker<ProbeData>(
            queueName,
            async ({ data }) => {
              const selected = failures.find(
                ({ type }) => type === data.failure,
              );
              if (selected === undefined) {
                throw new TypeError("Unknown probe failure");
              }
              throw selected.error;
            },
            {
              errorLog: { event: "test.worker_error" },
              connection: workerConnection,
              prefix,
            },
          );
          const workerErrors: Error[] = [];
          worker.on("error", (error) => {
            workerErrors.push(error);
          });
          queue.on("error", (error) => {
            workerErrors.push(error);
          });
          try {
            await Promise.all([
              queue.waitUntilReady(),
              worker.waitUntilReady(),
            ]);
            for (const { type: failure, error: original } of failures) {
              const originalStack = original.stack;
              const originalMessage = original.message;
              expect(originalStack).toContain(marker);
              let nextFailure = Promise.withResolvers<Error>();
              const observed: Error[] = [];
              const onFailed: WorkerListener<ProbeData, void>["failed"] = (
                job,
                error,
              ) => {
                if (job?.name !== failure) {
                  return;
                }
                observed.push(error);
                nextFailure.resolve(error);
              };
              worker.on("failed", onFailed);
              await queue.add(
                failure,
                { failure },
                {
                  attempts: ATTEMPTS,
                  jobId: failure,
                  backoff: { type: "fixed", delay: 60_000 },
                },
              );
              const expectedAttempts =
                original instanceof UnrecoverableError ? 1 : ATTEMPTS;
              for (let attempt = 1; attempt <= expectedAttempts; attempt += 1) {
                const pendingFailure = nextFailure.promise;
                const eventError = await withTimeout(
                  async () => await pendingFailure,
                  {
                    label: "queue failure probe",
                    timeoutMs: SETTLE_TIMEOUT_MS,
                  },
                );
                expect(eventError).toBe(original);
                expect(eventError.message).toBe(originalMessage);
                expect(eventError.stack).toBe(originalStack);
                const stored = await queue.getJob(failure);
                if (stored === undefined) {
                  throw new TypeError("Probe job must be retained");
                }
                expect(stored.attemptsMade).toBe(attempt);
                expect(stored.failedReason).toBe("Queue job failed");
                expect(stored.stacktrace).toEqual([]);
                expect(
                  JSON.stringify({
                    failedReason: stored.failedReason,
                    stacktrace: stored.stacktrace,
                  }),
                ).not.toContain(marker);
                if (attempt === expectedAttempts) {
                  expect(await stored.getState()).toBe("failed");
                  continue;
                }
                // Inspect each persisted attempt before explicitly releasing its retry.
                expect(await stored.getState()).toBe("delayed");
                nextFailure = Promise.withResolvers<Error>();
                await stored.promote();
              }
              worker.off("failed", onFailed);
              expect(observed).toHaveLength(
                original instanceof UnrecoverableError ? 1 : ATTEMPTS,
              );
              expect(observed.every((error) => error === original)).toBe(true);
            }
            expect(workerErrors).toEqual([]);
          } finally {
            await worker.close();
            await queue.obliterate({ force: true });
            await queue.close();
            queueConnection.disconnect();
            workerConnection.disconnect();
          }
        }
      }),
      { numRuns: 3 },
    );
  }, 120_000);

  test("a delayed processor keeps its scheduling transition", async () => {
    const prefix = `queue-delay-probe-${Bun.randomUUIDv7()}`;
    const queueConnection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const workerConnection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const queue = new Queue("report-exports", {
      connection: queueConnection,
      prefix,
    });
    const delayed = Promise.withResolvers<undefined>();
    const worker = new BullMqWorker(
      queue.name,
      async (job, token) => {
        await job.moveToDelayed(Date.now() + 60_000, token);
        delayed.resolve(undefined);
        throw new DelayedError();
      },
      {
        errorLog: { event: "test.worker_error" },
        connection: workerConnection,
        prefix,
      },
    );
    const errors: Error[] = [];
    worker.on("error", (error) => {
      errors.push(error);
    });
    const failed: Error[] = [];
    worker.on("failed", (_job, error) => {
      failed.push(error);
    });
    try {
      const job = await queue.add("delayed", {});
      await withTimeout(async () => await delayed.promise, {
        label: "delay probe",
        timeoutMs: SETTLE_TIMEOUT_MS,
      });
      await worker.close();
      if (job.id === undefined) {
        throw new TypeError("Probe job must have an id");
      }
      const stored = await queue.getJob(job.id);
      expect(await stored?.getState()).toBe("delayed");
      expect(stored?.failedReason).toBeUndefined();
      expect(failed).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
      queueConnection.disconnect();
      workerConnection.disconnect();
    }
  });

  // timeout: the 1 s and 2 s backoff windows run in real time before the handover.
  test("a job handed over on completion starts without waiting out a fetch backoff", async () => {
    const prefix = `queue-handover-probe-${Bun.randomUUIDv7()}`;
    const queueConnection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const workerConnection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const queue = new Queue("report-exports", {
      connection: queueConnection,
      prefix,
    });
    // The fetches for the free slot, sent while the first job is active, get
    // the error reply Bun's Valkey client raises for a refused grant until
    // the window is 4 s long. Every other command reaches Valkey.
    const refused = Promise.withResolvers<undefined>();
    const lastRefusedFetch = 1 + REFUSED_FETCHES;
    let fetches = 0;
    const defaultFactory = getDefaultBackendFactory<RedisQueueBackend>();
    const refusingFactory: BackendFactory<RedisQueueBackend> = (
      name,
      opts,
      options,
    ) => {
      const backend = defaultFactory(name, opts, options);
      const moveToActive = backend.moveToActive.bind(backend);
      backend.moveToActive = async (
        token: string,
        jobName?: string,
      ): Promise<unknown[]> => {
        fetches += 1;
        if (fetches > 1 && fetches <= lastRefusedFetch) {
          if (fetches === lastRefusedFetch) {
            refused.resolve(undefined);
          }
          throw Object.assign(
            new Error("NOPERM No permissions to access a key"),
            { code: "ERR_REDIS_SERVER_ERROR" },
          );
        }
        return await moveToActive(token, jobName);
      };
      return backend;
    };
    const secondStarted = Promise.withResolvers<undefined>();
    await queue.addBulk([
      { name: "first", data: {} },
      { name: "second", data: {} },
    ]);
    const worker = new BullMqWorker(
      queue.name,
      async (job) => {
        if (job.name === "first") {
          await refused.promise;
          return;
        }
        secondStarted.resolve(undefined);
      },
      {
        errorLog: { event: "test.worker_error" },
        connection: workerConnection,
        prefix,
        concurrency: 2,
      },
      refusingFactory,
    );
    const errors: Error[] = [];
    worker.on("error", (error) => {
      errors.push(error);
    });
    try {
      // The refusals come after the 1 s and 2 s windows of the ones before.
      await withTimeout(async () => await refused.promise, {
        label: "refused fetches",
        timeoutMs: 3 * REDIS_REPLY_BACKOFF_INITIAL_MS + SETTLE_TIMEOUT_MS, // timeout: the 1 s and 2 s backoff windows plus settle time
      });
      // Completing the first job hands the second over. It starts at once,
      // well inside the 4 s window the last refusal opened, rather than when
      // that window ends.
      await withTimeout(async () => await secondStarted.promise, {
        label: "handed-over job",
        timeoutMs: HANDOVER_DEADLINE_MS, // timeout: the handover must land well inside the 4 s window
      });
      expect(errors.map((error) => error.message)).toEqual(
        Array.from(
          { length: REFUSED_FETCHES },
          () => "NOPERM No permissions to access a key",
        ),
      );
    } finally {
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
      queueConnection.disconnect();
      workerConnection.disconnect();
    }
  }, 30_000);
});
