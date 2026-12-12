import { expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as v from "valibot";

import type { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import { env } from "@/api/env";
import { envApiServerSchema } from "@/api/env-schema";
import {
  CORPUS_PROJECTION_INTENT_RETENTION_REST_MS,
  formatCorpusProjectionIntentRetentionCursor,
} from "@/api/lib/legal-search/corpus-index-projection-intent-retention";
import { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";

import {
  createRetainCorpusProjectionIntentsTask,
  RETAIN_CORPUS_PROJECTION_INTENTS_TASK,
} from "./corpus-projection-intent-retention";

const NOW = new Date("2026-12-11T12:00:00.000Z");

type StepWork = (batch: {
  tx: unknown;
  size: number;
  cursor: string | null;
}) => Promise<{ cursor: string | null; done: boolean; value: unknown }>;

/** A runtime that keeps the cursor each batch returns, as the checkpoint would. */
const checkpointRuntime = (start: string | null) => {
  const stored: (string | null)[] = [start];
  const opened: number[] = [];
  const runtime = asTestRaw<typeof createScriptBackfillRuntime>(() => {
    opened.push(opened.length);
    return {
      step: async (work: StepWork) => {
        const result = await work({
          tx: undefined,
          size: 10,
          cursor: stored.at(-1) ?? null,
        });
        stored.push(result.cursor);
        return { ...result, sleepMs: 0 };
      },
      close: async () => {
        await Promise.resolve();
      },
    };
  });
  return { runtime, stored, opened };
};

/** The ingestion boundary answering each page with the heap size given. */
const pagesOf = (relationPages: number, calls: number[]) =>
  scopedDbDouble(async (work: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      execute: async (query: SQL) => {
        const text = new PgDialect().sqlToQuery(query).sql;
        if (text.includes("prune_cancelled_corpus_index_projection_intents")) {
          calls.push(calls.length);
          // Nothing to delete keeps the audit write out of the double.
          return [{ deleted_count: 0, relation_pages: relationPages }];
        }
        return [];
      },
    };
    return await work(tx);
  });

const run = async (
  start: string | null,
  relationPages: number,
  enabled = true,
): Promise<{
  stored: (string | null)[];
  calls: number[];
  opened: number[];
  reads: number[];
  continuations: Date[];
  events: { event: string; fields: unknown }[];
}> => {
  const { runtime, stored, opened } = checkpointRuntime(start);
  const reads: number[] = [];
  const calls: number[] = [];
  const continuations: Date[] = [];
  const events: { event: string; fields: unknown }[] = [];
  const record = (event: string, fields?: unknown) => {
    events.push({ event, fields });
  };
  const task = createRetainCorpusProjectionIntentsTask({
    createRuntime: runtime,
    getIngestionDb: () => pagesOf(relationPages, calls),
    readCursor: async () => {
      reads.push(reads.length);
      return await Promise.resolve(start);
    },
    enabled: () => enabled,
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
      dueAt: { claimedAtDate: () => NOW },
    }),
  );
  expect(outcome?.isOk()).toBe(true);
  return { stored, calls, opened, reads, continuations, events };
};

test("a run walks page ranges to the end of the heap, then stores a day's rest and stops", async () => {
  const { stored, calls, continuations } = await run(null, 25);
  // Pages 0-9, 10-19, 20-29: the third reaches the end.
  expect(calls).toHaveLength(3);
  expect(stored.slice(1)).toEqual([
    formatCorpusProjectionIntentRetentionCursor({ page: 10, restUntil: null }),
    formatCorpusProjectionIntentRetentionCursor({ page: 20, restUntil: null }),
    formatCorpusProjectionIntentRetentionCursor({
      page: 0,
      restUntil: new Date(
        NOW.getTime() + CORPUS_PROJECTION_INTENT_RETENTION_REST_MS,
      ).toISOString(),
    }),
  ]);
  expect(continuations).toEqual([]);
});

test("a resting walk deletes nothing until its rest ends, and resumes where it stood", async () => {
  const resting = formatCorpusProjectionIntentRetentionCursor({
    page: 0,
    restUntil: new Date(NOW.getTime() + 1).toISOString(),
  });
  const rested = await run(resting, 25);
  expect(rested.calls).toEqual([]);
  // No slot, no load reading: nothing can record a hold while resting.
  expect(rested.opened).toEqual([]);
  expect(rested.continuations).toEqual([]);
  expect(rested.events).toContainEqual({
    event: "scheduler.corpus_projection_intents_retained",
    fields: {
      "corpusProjectionIntents.outcome": "resting",
      "corpusProjectionIntents.deleted": 0,
    },
  });

  const due = formatCorpusProjectionIntentRetentionCursor({
    page: 0,
    restUntil: NOW.toISOString(),
  });
  expect((await run(due, 25)).calls).toHaveLength(3);
  const midway = formatCorpusProjectionIntentRetentionCursor({
    page: 20,
    restUntil: null,
  });
  expect((await run(midway, 25)).calls).toHaveLength(1);
});

test("switched off, a run reads nothing, takes no slot and deletes nothing", async () => {
  const off = await run(null, 25, false);
  expect(off.reads).toEqual([]);
  expect(off.opened).toEqual([]);
  expect(off.calls).toEqual([]);
  expect(off.stored).toEqual([null]);
  expect(off.continuations).toEqual([]);
  expect(off.events).toEqual([
    {
      event: "scheduler.corpus_projection_intents_retained",
      fields: {
        "corpusProjectionIntents.outcome": "disabled",
        "corpusProjectionIntents.deleted": 0,
      },
    },
  ]);
});

test("the scheduled job stays off unless the flag is set", () => {
  const job = DECLARED_SCHEDULER_JOBS.find(
    ({ task }) => task === RETAIN_CORPUS_PROJECTION_INTENTS_TASK,
  );
  if (job === undefined || !("enabled" in job)) {
    throw new Error("The retention job must name the flag it runs under");
  }
  expect(job.enabled).toBe(env.CORPUS_PROJECTION_INTENT_RETENTION_ENABLED);
  // Unset, the flag reads false.
  expect(
    v.parse(
      envApiServerSchema.CORPUS_PROJECTION_INTENT_RETENTION_ENABLED,
      undefined,
    ),
  ).toBe(false);
});
