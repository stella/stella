import { expect, test } from "bun:test";

import type { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { createSweepCorpusProjectionRevisionsTask } from "./corpus-projection-revision-sweep";

const RUN_BUDGET_MS = 45_000;

type StepWork = (batch: {
  tx: unknown;
  size: number;
  cursor: string | null;
}) => Promise<{ cursor: string | null; done: boolean; value: unknown }>;

/** A runtime that runs each batch once, outside any checkpoint. */
const directRuntime = asTestRaw<typeof createScriptBackfillRuntime>(() => ({
  step: async (work: StepWork) => ({
    ...(await work({ tx: undefined, size: 8, cursor: null })),
    sleepMs: 0,
  }),
  close: async () => {
    await Promise.resolve();
  },
}));

test("a batch refused the corpus schema lane ends the run as yielded", async () => {
  const laneBudgets: (number | undefined)[] = [];
  const ingestionDb = asTestRaw<IngestionScopedDb>(
    async (_work: unknown, options?: { laneWaitMs?: number }) => {
      laneBudgets.push(options?.laneWaitMs);
      return await Promise.reject(
        new CorpusSchemaLaneUnavailableError({
          message: "The corpus schema lane stayed unavailable",
          waitedMs: options?.laneWaitMs ?? 0,
        }),
      );
    },
  );
  const events: { event: string; fields: unknown }[] = [];
  const record = (event: string, fields?: unknown) => {
    events.push({ event, fields });
  };
  const continuations: Date[] = [];
  const task = createSweepCorpusProjectionRevisionsTask({
    createRuntime: directRuntime,
    getIngestionDb: () => ingestionDb,
  });

  const outcome = await task(
    asTestRaw<SchedulerTaskContext>({
      db: undefined,
      logger: { info: record, warn: record, error: record },
      runId: "run",
      signal: new AbortController().signal,
      scheduleContinuation: (at: Date) => {
        continuations.push(at);
      },
      dueAt: { claimedAtDate: () => new Date(0) },
    }),
  );

  expect(outcome?.isOk()).toBe(true);
  expect(continuations).toEqual([]);
  expect(events).toContainEqual({
    event: "scheduler.corpus_projection_revisions_swept",
    fields: {
      "corpusProjectionRevisions.outcome": "yielded",
      "corpusProjectionRevisions.deleted": 0,
    },
  });
  expect(laneBudgets).toHaveLength(1);
  expect(laneBudgets[0]).toBeLessThanOrEqual(RUN_BUDGET_MS - 5000);
});
