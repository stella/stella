import { panic } from "better-result";
import { setSystemTime, test } from "bun:test";

import type { BullMqQueueName } from "@/api/bullmq-queue-hosts";
import { rootDb } from "@/api/db/root";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";

const TEST_TIMEOUT_MS = 60_000;
/** How far from the end of the wait the worker looks, on either side. */
const MARGIN_MS = 1000;

type DelayedWorker = (context: BullMqWorkerContext) => {
  queues: readonly BullMqQueueName[];
  close: () => Promise<void>;
};

type DelayedScenario = (
  /** Runs `during` with the worker on, just before or just after the wait ends. */
  workerAt: (
    moment: "before" | "after",
    during: () => Promise<void>,
  ) => Promise<void>,
  databaseUrl: string,
) => Promise<void>;

/**
 * Registers a queue whose job waits longer than a browser journey may: a write
 * through its handler, the real queue and worker, and a stand-in clock that
 * ends the wait. `scripts/journey-free-surfaces.ts` reads which queue such a
 * file covers.
 */
export const testDelayedJob = (
  queue: BullMqQueueName,
  title: string,
  startWorker: DelayedWorker,
  scenario: DelayedScenario,
  delayMs: number,
  gate: "STELLA_RUN_POSTGRES_TESTS",
) => {
  if (process.env[gate] !== "true") {
    test.skip(title, () => panic("Postgres test requires the gated runner"));
    return;
  }
  const databaseUrl =
    process.env["DATABASE_URL"] || panic("Missing Postgres test database");
  test(
    title,
    async () => {
      const start = Date.now();
      setSystemTime(start);
      try {
        await scenario(async (moment, during) => {
          setSystemTime(
            start + delayMs + (moment === "before" ? -MARGIN_MS : MARGIN_MS),
          );
          const worker = startWorker({ db: rootDb });
          try {
            if (!worker.queues.includes(queue)) {
              panic(`The worker does not drain ${queue}`);
            }
            await during();
          } finally {
            await worker.close();
          }
        }, databaseUrl);
      } finally {
        setSystemTime();
      }
    },
    TEST_TIMEOUT_MS,
  );
};
