import { panic } from "better-result";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { RegisteredPublisherGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { createTestState } from "@stll/test-state";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import { legislationIndexJobs, schedulerJobs } from "@/api/db/schema";
import { env } from "@/api/env";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { createReconcileAbsorptionHoldsTask } from "@/api/lib/scheduler/tasks/case-law-absorption-holds";
import { createReconcileClaimedErasuresTask } from "@/api/lib/scheduler/tasks/case-law-publisher-removals";
import {
  createCensusCaseLawRawObjectsTask,
  createReconcileCaseLawRawRowsTask,
} from "@/api/lib/scheduler/tasks/case-law-raw-storage";
import { backfillCorpusIndexJobDetail } from "@/api/lib/scheduler/tasks/corpus-index-job-detail-backfill";
import { createRepairFileDerivativesTask } from "@/api/lib/scheduler/tasks/file-derivative-repair";
import { createLegislationExpressionIdBackfill } from "@/api/lib/scheduler/tasks/legislation-expression-id-backfill";
import { runWorkAttentionScoutTask } from "@/api/lib/scheduler/tasks/work-attention-scout";
import { backfillWorkObligations } from "@/api/lib/scheduler/tasks/work-obligation-backfill";
import type {
  SchedulerTask,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

const JOB_ID = "test.storedCursor";
const DUE_AT = new Date("2026-12-23T00:00:00Z");
const UNREADABLE = "not-a-cursor";

const testState = createTestState({ file: import.meta.path, config: env });
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

testState.beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

beforeEach(async () => {
  testState.setConfig("FEATURE_GOVERNED_WORKFLOW", true);
  await db.delete(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID));
});

afterAll(async () => {
  await client.close();
});

const scopedDb: ReturnType<typeof createIngestionRoleScopedDb> = async (
  callback,
) => await createIngestionRoleScopedDb(db)(callback);

/** The in-process database has one session, so a step shares its handle. */
const oneSessionRuntime = () =>
  asTestRaw<ReturnType<typeof createScriptBackfillRuntime>>({
    step: async (
      work: (options: {
        tx: typeof db;
        size: number;
      }) => Promise<{ value: unknown }>,
    ) => ({ value: (await work({ tx: db, size: 1 })).value }),
    close: async () => await Promise.resolve(),
  });

type StoredCursorCase = {
  name: string;
  payload: Record<string, unknown>;
  task: () => SchedulerTask;
  /** Rows the job needs to have work left on both runs. */
  seed?: () => Promise<void>;
  /** `own-checkpoint`: only the first run ever reads the payload. */
  progress: "payload" | "own-checkpoint";
};

const CASES: readonly StoredCursorCase[] = [
  {
    name: "file derivative repair",
    payload: { cursor: UNREADABLE },
    task: () => createRepairFileDerivativesTask(),
    progress: "payload",
  },
  {
    name: "work obligation backfill",
    payload: { cursor: UNREADABLE },
    task: () => backfillWorkObligations,
    progress: "payload",
  },
  {
    name: "work attention scout",
    payload: { cursor: UNREADABLE },
    task: () => runWorkAttentionScoutTask,
    progress: "payload",
  },
  {
    name: "raw storage rows",
    payload: { cursor: UNREADABLE },
    task: () => createReconcileCaseLawRawRowsTask({ scopedDb }),
    progress: "payload",
  },
  {
    name: "raw storage objects",
    payload: { sourceId: UNREADABLE, startAfter: null },
    task: () => createCensusCaseLawRawObjectsTask({ scopedDb }),
    progress: "payload",
  },
  {
    name: "absorption holds",
    payload: { cursor: UNREADABLE },
    task: () =>
      createReconcileAbsorptionHoldsTask({
        scopedDb,
        createRuntime: oneSessionRuntime,
      }),
    progress: "payload",
  },
  {
    name: "claimed erasures",
    payload: { cursor: UNREADABLE },
    task: () =>
      createReconcileClaimedErasuresTask({
        publisherGate: asTestRaw<RegisteredPublisherGate>({}),
        scopedDb,
        createRuntime: oneSessionRuntime,
      }),
    progress: "payload",
  },
  {
    name: "index job details",
    payload: { cursor: UNREADABLE, family: "legislation" },
    // With both trails walked the run goes on to its last step, the
    // validation on a connection of its own: a row leaves the second trail
    // unfinished.
    seed: async () => {
      await db.insert(legislationIndexJobs).values({
        id: createSafeId<"legislationIndexJob">(),
        generation: "legislation_v2",
        operation: "withdraw",
        status: "succeeded",
      });
    },
    task: () => backfillCorpusIndexJobDetail,
    progress: "payload",
  },
  {
    name: "legislation expression ids",
    payload: { cursor: UNREADABLE },
    task: () =>
      createLegislationExpressionIdBackfill({
        readVerdict: async () =>
          await Promise.resolve({ kind: "normal", signals: [] }),
        createRuntime: (options) =>
          createScriptBackfillRuntime({
            ...onSuppliedSlot(options, {
              tryAcquire: async () => await Promise.resolve(true),
              release: () => {},
            }),
          }),
      }),
    progress: "own-checkpoint",
  },
];

const storedJob = async () => {
  const [job] = await db
    .select()
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, JOB_ID));
  return job ?? panic("The job row is missing");
};

/** One run of the stored job: the ids of the jobs it warned about. */
const run = async (task: SchedulerTask): Promise<unknown[]> => {
  const job = await storedJob();
  const warned: unknown[] = [];
  const result = await task(
    asTestRaw<SchedulerTaskContext>({
      db,
      dueAt: DueSlot.of(job),
      job,
      logger: {
        ...logger,
        warn: (event: string, fields?: Record<string, unknown>) => {
          if (event === "scheduler.due_row_cursor_unreadable") {
            warned.push(fields?.["scheduler.job_id"]);
          }
        },
      },
      payload: job.payload,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => {},
      signal: new AbortController().signal,
    }),
  );
  if (result?.isErr()) {
    throw result.error;
  }
  return warned;
};

test.each([...CASES])(
  "$name: a stored cursor it cannot read starts a new lap",
  async ({ payload, task, progress, seed }) => {
    await seed?.();
    await db.insert(schedulerJobs).values(
      createLeasedSchedulerJobFixture({
        id: JOB_ID,
        task: JOB_ID,
        nextRunAt: DUE_AT,
        payload,
      }),
    );

    expect(await run(task())).toEqual([JOB_ID]);

    if (progress === "payload") {
      expect(JSON.stringify((await storedJob()).payload)).not.toContain(
        UNREADABLE,
      );
      expect(await run(task())).toEqual([]);
    }
  },
);
