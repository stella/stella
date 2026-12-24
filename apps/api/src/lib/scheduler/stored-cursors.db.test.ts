import { panic } from "better-result";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { eq, getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import type { RegisteredPublisherGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { initialBatchState } from "@stll/db-load-gate/health";
import { createTestState } from "@stll/test-state";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  caseLawDecisions,
  caseLawIndexJobs,
  caseLawSources,
  caseLawWithdrawalHolds,
  databaseBackfillStates,
  entities,
  fields,
  legislationDocuments,
  legislationIndexJobs,
  schedulerJobs,
  workObligations,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import {
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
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
const EXPRESSION_IDS_BACKFILL = SCHEDULER_BACKFILL_IDS.expressionIds;

const testState = createTestState({ file: import.meta.path, config: env });
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
/** What the last run sent to the database. */
let statements: { query: string; params: unknown[] }[] = [];

testState.beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({
    client,
    logger: {
      logQuery: (query, params) => {
        statements.push({ query, params });
      },
    },
  });
});

beforeEach(async () => {
  testState.setConfig("FEATURE_GOVERNED_WORKFLOW", true);
  await db.delete(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID));
  await db
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, EXPRESSION_IDS_BACKFILL));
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
  /** The table a lap goes through, read from its first row. */
  lapOver: PgTable;
  /** Rows the job needs to have work left on both runs. */
  seed?: () => Promise<void>;
  /** `own-checkpoint`: only the first run ever reads the payload. */
  progress: "payload" | "own-checkpoint";
};

const expressionIdBackfill = () =>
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
  });

const CASES: readonly StoredCursorCase[] = [
  {
    name: "file derivative repair",
    payload: { cursor: UNREADABLE },
    task: () => createRepairFileDerivativesTask(),
    lapOver: fields,
    progress: "payload",
  },
  {
    name: "work obligation backfill",
    payload: { cursor: UNREADABLE },
    task: () => backfillWorkObligations,
    lapOver: entities,
    progress: "payload",
  },
  {
    name: "work attention scout",
    payload: { cursor: UNREADABLE },
    task: () => runWorkAttentionScoutTask,
    lapOver: workObligations,
    progress: "payload",
  },
  {
    name: "raw storage rows",
    payload: { cursor: UNREADABLE },
    task: () => createReconcileCaseLawRawRowsTask({ scopedDb }),
    lapOver: caseLawDecisions,
    progress: "payload",
  },
  {
    name: "raw storage objects",
    payload: { sourceId: UNREADABLE, startAfter: null },
    task: () => createCensusCaseLawRawObjectsTask({ scopedDb }),
    lapOver: caseLawSources,
    progress: "payload",
  },
  {
    name: "absorption holds",
    payload: { walkCursor: UNREADABLE },
    task: () =>
      createReconcileAbsorptionHoldsTask({
        scopedDb,
        createRuntime: oneSessionRuntime,
      }),
    lapOver: caseLawWithdrawalHolds,
    progress: "payload",
  },
  {
    name: "claimed erasures",
    payload: { walkCursor: UNREADABLE },
    task: () =>
      createReconcileClaimedErasuresTask({
        publisherGate: asTestRaw<RegisteredPublisherGate>({}),
        scopedDb,
        createRuntime: oneSessionRuntime,
      }),
    lapOver: caseLawSources,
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
    lapOver: caseLawIndexJobs,
    progress: "payload",
  },
  {
    name: "legislation expression ids",
    payload: { cursor: UNREADABLE },
    task: expressionIdBackfill,
    lapOver: legislationDocuments,
    progress: "own-checkpoint",
  },
  {
    name: "legislation expression ids, at their own checkpoint",
    payload: {},
    seed: async () => {
      await db.insert(databaseBackfillStates).values({
        name: EXPRESSION_IDS_BACKFILL,
        cursor: UNREADABLE,
        batch: initialBatchState(schedulerBackfillConfig()),
      });
    },
    task: expressionIdBackfill,
    lapOver: legislationDocuments,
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

/** Where the job stands, in its payload or in a checkpoint of its own. */
const storedPosition = async (progress: StoredCursorCase["progress"]) =>
  progress === "payload"
    ? (await storedJob()).payload
    : await db
        .select({ cursor: databaseBackfillStates.cursor })
        .from(databaseBackfillStates)
        .where(eq(databaseBackfillStates.name, EXPRESSION_IDS_BACKFILL));

/** The last run's reads of a table. */
const readsOf = (table: PgTable) => {
  const from = `from "${getTableName(table)}"`;
  return statements.filter(({ query }) => query.includes(from));
};

/** One run of the stored job: the ids of the jobs it warned about. */
const run = async (
  task: SchedulerTask,
  scheduleContinuation: (at: Date) => void = () => {},
): Promise<unknown[]> => {
  const job = await storedJob();
  const warned: unknown[] = [];
  statements = [];
  const result = await task(
    asTestRaw<SchedulerTaskContext>({
      db,
      dueAt: DueSlot.of(job),
      job,
      logger: {
        ...logger,
        warn: (event: string, attributes?: Record<string, unknown>) => {
          if (event === "scheduler.due_row_cursor_unreadable") {
            warned.push(attributes?.["scheduler.job_id"]);
          }
        },
      },
      payload: job.payload,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation,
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
  async ({ payload, task, lapOver, progress, seed }) => {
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

    const lap = readsOf(lapOver);
    expect(lap.length).toBeGreaterThan(0);
    expect(JSON.stringify(lap)).not.toContain(UNREADABLE);
    expect(JSON.stringify(await storedPosition(progress))).not.toContain(
      UNREADABLE,
    );
    if (progress === "payload") {
      expect(await run(task())).toEqual([]);
    }
  },
);

test.each([{ payload: null }, { payload: { cursor: null } }])(
  "file derivative repair: an idle run at the start of a lap writes nothing ($payload)",
  async ({ payload }) => {
    await db.insert(schedulerJobs).values(
      createLeasedSchedulerJobFixture({
        id: JOB_ID,
        task: JOB_ID,
        nextRunAt: DUE_AT,
        payload,
      }),
    );

    await run(createRepairFileDerivativesTask());

    expect(readsOf(fields).length).toBeGreaterThan(0);
    expect(
      statements.filter(({ query }) => query.startsWith("update")),
    ).toEqual([]);
  },
);

test("raw storage rows: the pause before the next page counts from the end of this one", async () => {
  const pageTookMs = 5 * 60_000;
  let elapsedMs = 0;
  const continuations: Date[] = [];
  await db.insert(schedulerJobs).values(
    createLeasedSchedulerJobFixture({
      id: JOB_ID,
      task: JOB_ID,
      nextRunAt: DUE_AT,
    }),
  );

  await run(
    createReconcileCaseLawRawRowsTask({
      scopedDb,
      clock: () => elapsedMs,
      reconcilePage: async () => {
        elapsedMs += pageTookMs;
        return await Promise.resolve({
          resumeAfter: createSafeId<"caseLawDecision">(),
          counts: {
            current: 0,
            packed: 0,
            migrated: 1,
            overtaken: 0,
            unmovable: 0,
            dangling: 0,
            retry: 0,
            copies: 0,
          },
          reported: [],
        });
      },
    }),
    (at) => {
      continuations.push(at);
    },
  );

  expect(continuations).toHaveLength(1);
  expect(continuations.at(0)?.getTime()).toBeGreaterThan(
    DUE_AT.getTime() + pageTookMs,
  );
});
