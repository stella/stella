import { expect, test } from "bun:test";

import type { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import type { CorpusChangeLogPrunePage } from "@/api/lib/legal-search/corpus-change-log";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";

import { createPruneCorpusChangeLogTask } from "./corpus-change-log-prune";

const PAGE_SIZE = 8;

type Step = { cursor: string | null; done: boolean; value: unknown };

type StepWork = (batch: {
  tx: unknown;
  size: number;
  cursor: string | null;
}) => Promise<Step>;

/**
 * A runtime that runs each batch once, outside any checkpoint, and feeds
 * each step's cursor to the next as the stored position.
 */
const recordingRuntime = (initial: string | null = null) => {
  const offered: (string | null)[] = [];
  const returned: Step[] = [];
  let stored = initial;
  const runtime = asTestRaw<typeof createScriptBackfillRuntime>(() => ({
    step: async (work: StepWork) => {
      offered.push(stored);
      const step = await work({
        tx: undefined,
        size: PAGE_SIZE,
        cursor: stored,
      });
      returned.push(step);
      stored = step.cursor;
      return { ...step, sleepMs: 0 };
    },
    close: async () => {
      await Promise.resolve();
    },
  }));
  return { runtime, offered, returned };
};

const runTask = async (
  ingestionDb: IngestionScopedDb,
  runtime: typeof createScriptBackfillRuntime,
) => {
  const events: { event: string; fields: unknown }[] = [];
  const record = (event: string, fields?: unknown) => {
    events.push({ event, fields });
  };
  const continuations: Date[] = [];
  const task = createPruneCorpusChangeLogTask({
    createRuntime: runtime,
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
  return { outcome, events, continuations };
};

test("the prune never reports its pass done: the stored position is the xid pruned through", async () => {
  const pages: CorpusChangeLogPrunePage[] = [
    { horizon: "50", deleted: PAGE_SIZE, prunedThrough: "41" },
    { horizon: "50", deleted: 2, prunedThrough: "45" },
  ];
  const ingestionDb = scopedDbDouble(
    async () => pages.shift() ?? Promise.reject(new Error("no page left")),
  );
  const { runtime, offered, returned } = recordingRuntime();

  const { outcome, events, continuations } = await runTask(
    ingestionDb,
    runtime,
  );

  expect(outcome?.isOk()).toBe(true);
  // A short page drains the log below the horizon and ends the run.
  expect(pages).toEqual([]);
  expect(continuations).toEqual([]);
  expect(offered).toEqual([null, "41"]);
  expect(returned.map(({ cursor, done }) => ({ cursor, done }))).toEqual([
    { cursor: "41", done: false },
    { cursor: "45", done: false },
  ]);
  expect(events.map(({ fields }) => fields)).toEqual([
    { "corpusChangeLog.outcome": "pruned", "corpusChangeLog.deleted": 8 },
    { "corpusChangeLog.outcome": "pruned", "corpusChangeLog.deleted": 2 },
  ]);
});

test("a page without a horizon keeps the stored position and ends the run", async () => {
  // The page reports the position it was given, as the page query does when
  // it deletes nothing.
  const ingestionDb = scopedDbDouble(
    async (): Promise<CorpusChangeLogPrunePage> => ({
      horizon: null,
      deleted: 0,
      prunedThrough: "41",
    }),
  );
  const { runtime, offered, returned } = recordingRuntime("41");

  const { outcome, events } = await runTask(ingestionDb, runtime);

  expect(outcome?.isOk()).toBe(true);
  expect(offered).toEqual(["41"]);
  expect(returned.map(({ cursor, done }) => ({ cursor, done }))).toEqual([
    { cursor: "41", done: false },
  ]);
  expect(events).toEqual([
    {
      event: "scheduler.corpus_change_log_pruned",
      fields: {
        "corpusChangeLog.outcome": "no-horizon",
        "corpusChangeLog.deleted": 0,
      },
    },
  ]);
});

test("a page refused the corpus schema lane ends the run as yielded", async () => {
  const laneBudgets: (number | undefined)[] = [];
  const ingestionDb = scopedDbDouble(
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
  const { runtime, returned } = recordingRuntime();

  const { outcome, events, continuations } = await runTask(
    ingestionDb,
    runtime,
  );

  expect(outcome?.isOk()).toBe(true);
  expect(returned).toEqual([]);
  expect(continuations).toEqual([]);
  expect(events).toEqual([
    {
      event: "scheduler.corpus_change_log_pruned",
      fields: {
        "corpusChangeLog.outcome": "yielded",
        "corpusChangeLog.deleted": 0,
      },
    },
  ]);
  expect(laneBudgets).toHaveLength(1);
});
