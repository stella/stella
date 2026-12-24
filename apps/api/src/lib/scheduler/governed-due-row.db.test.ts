import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  getPublisherRequestGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  caseLawDecisions,
  caseLawRemovalReconciliationItems,
  caseLawSources,
  caseLawWithdrawalHolds,
  databaseBackfillStates,
  schedulerJobs,
} from "@/api/db/schema";
import {
  reconcilePublisherRemovals,
  REMOVAL_RETRY_PER_KIND_BUDGET,
} from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { escapeLike } from "@/api/lib/escape-like";
import {
  REMOVAL_PENDING_REASON,
  REMOVAL_RETRY_KIND,
} from "@/api/lib/legal-search/removal-reconciliation-state";
import { logger } from "@/api/lib/observability/logger";
import { isPgStatementTimeout } from "@/api/lib/pg-error";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { createReconcileAbsorptionHoldsTask } from "@/api/lib/scheduler/tasks/case-law-absorption-holds";
import { createReconcileClaimedErasuresTask } from "@/api/lib/scheduler/tasks/case-law-publisher-removals";
import {
  SchedulerItemsFailed,
  type SchedulerTask,
  type SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

const JOB_ID = "test.governedDueRow";
const ADAPTER_KEY_PREFIX = "governed-due-row-";
const CLAIMED_AT = new Date("2026-12-24T00:00:00Z");
const DUE_SINCE = new Date("2026-12-23T00:00:00Z");
/** Past any hold the governor puts on a job between two runs. */
const BETWEEN_RUNS_MS = 60 * 60_000;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

beforeEach(async () => {
  await db
    .delete(caseLawSources)
    .where(
      like(caseLawSources.adapterKey, `${escapeLike(ADAPTER_KEY_PREFIX)}%`),
    );
  await db.delete(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID));
  // The governor stores its holds here; one test's hold is not the next one's.
  await db
    .delete(databaseBackfillStates)
    .where(
      inArray(
        databaseBackfillStates.name,
        Object.values(SCHEDULER_BACKFILL_IDS),
      ),
    );
  await db.insert(schedulerJobs).values(
    createLeasedSchedulerJobFixture({
      id: JOB_ID,
      task: JOB_ID,
      nextRunAt: CLAIMED_AT,
    }),
  );
});

afterAll(async () => {
  await client.close();
});

const scopedDb: ReturnType<typeof createIngestionRoleScopedDb> = async (
  callback,
) => await createIngestionRoleScopedDb(db)(callback);

/** The scheduler's pool with one connection: a second one is refused. */
const oneConnection = () => {
  let inUse = false;
  return {
    execute: db.execute.bind(db),
    transaction: async (...args: Parameters<typeof db.transaction>) => {
      if (inUse) {
        return panic("A second connection while the first is in use");
      }
      inUse = true;
      try {
        return await db.transaction(...args);
      } finally {
        inUse = false;
      }
    },
  };
};

/** "abort" admits the step and stops the run as the step begins. */
type Admission = "admit" | "hold" | "abort";

type GovernedRunOptions = {
  task: (options: {
    createRuntime: typeof createScriptBackfillRuntime;
  }) => SchedulerTask;
  /** What the load governor answers each step of the run, in order. */
  steps?: readonly Admission[];
  /** The number of this run: its clock is past the holds of the one before. */
  nth?: number;
};

/** One run of the stored job through the real governor. */
const runTask = async ({
  task,
  steps = ["admit", "admit"],
  nth = 0,
}: GovernedRunOptions) => {
  const [job] = await db
    .select()
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, JOB_ID));
  if (job === undefined) {
    return panic("The job row is missing");
  }
  const answers = [...steps];
  const stop = new AbortController();
  const counted: Record<string, unknown>[] = [];
  const continuations: Date[] = [];
  const result = await task({
    createRuntime: (options) =>
      createScriptBackfillRuntime({
        ...onSuppliedSlot(options, {
          tryAcquire: async () => await Promise.resolve(true),
          release: () => {},
        }),
        clock: () => CLAIMED_AT.getTime() + nth * BETWEEN_RUNS_MS,
        readVerdict: async () => {
          const answer = answers.shift() ?? "hold";
          if (answer === "abort") {
            stop.abort();
          }
          return await Promise.resolve({
            kind: answer === "hold" ? "stop" : "normal",
            signals: [],
          });
        },
      }),
  })(
    asTestRaw<SchedulerTaskContext>({
      db: oneConnection(),
      dueAt: DueSlot.of(job),
      job,
      logger: {
        ...logger,
        info: (event: string, fields: Record<string, unknown>) => {
          if (event === "scheduler.governed_due_row") {
            counted.push(fields);
          }
        },
      },
      payload: job.payload,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: (at: Date) => {
        continuations.push(at);
      },
      signal: stop.signal,
    }),
  );
  return {
    result: result ?? panic("The task returned no result"),
    counted,
    continuations,
  };
};

const counts = (
  end: "worked" | "movedBack" | "failed" | "passedOver",
): Record<string, unknown> => ({
  "scheduler.job_id": JOB_ID,
  "dueRows.worked": 0,
  "dueRows.movedBack": 0,
  "dueRows.failed": 0,
  "dueRows.passedOver": 0,
  [`dueRows.${end}`]: 1,
});

const storedCursor = async () =>
  (
    await db
      .select({ payload: schedulerJobs.payload })
      .from(schedulerJobs)
      .where(eq(schedulerJobs.id, JOB_ID))
  ).at(0)?.payload?.["walkCursor"];

const insertDecision = async (sourceId: SafeId<"caseLawSource">) => {
  const decisionId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    sourceDocumentId: `document-${decisionId}`,
    caseNumber: `case-${decisionId}`,
    country: "GBR",
    court: "UKSC",
    language: "en",
    redactedAt: DUE_SINCE,
  });
  return { sourceId, decisionId };
};

const insertSourceWithDecision = async (
  sourceId = createSafeId<"caseLawSource">(),
) => {
  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: sourceId,
      adapterKey: `${ADAPTER_KEY_PREFIX}${sourceId}`,
    }),
  );
  return await insertDecision(sourceId);
};

/** The accepted erasure of a decision, with its retry due. */
const insertDueErasure = async ({
  sourceId,
  decisionId,
}: Awaited<ReturnType<typeof insertDecision>>) => {
  await db.insert(caseLawRemovalReconciliationItems).values({
    sourceId,
    decisionId,
    kind: REMOVAL_RETRY_KIND.ERASURE,
    payload: {
      type: "pending",
      operation: "erase",
      claim: "accepted",
      decisionId,
      reason: REMOVAL_PENDING_REASON.STORES_PENDING,
      evidence: {
        type: "existing-redaction",
        decisionId,
        sourceId,
        sourceDocumentId: `document-${decisionId}`,
        sourceObservedAt: null,
        sourceObservationOrder: null,
        observedAt: DUE_SINCE.toISOString(),
      },
    },
    nextAttemptAt: DUE_SINCE,
    lastAttemptAt: DUE_SINCE,
    lastError: REMOVAL_PENDING_REASON.STORES_PENDING,
  });
};

/** Due holds, in the order the walk meets them. */
const insertHolds = async (count: number) => {
  const ids = Array.from({ length: count }, () =>
    createSafeId<"caseLawWithdrawalHold">(),
  ).toSorted();
  for (const id of ids) {
    const { sourceId, decisionId } = await insertSourceWithDecision();
    await db.insert(caseLawWithdrawalHolds).values({
      id,
      sourceId,
      decisionId,
      ownerKind: "absorption",
      ownerDecisionId: decisionId,
      since: DUE_SINCE,
      state: "pending",
      nextAttemptAt: DUE_SINCE,
    });
  }
  return ids;
};

const holdRow = async (id: SafeId<"caseLawWithdrawalHold">) =>
  (
    await db
      .select()
      .from(caseLawWithdrawalHolds)
      .where(eq(caseLawWithdrawalHolds.id, id))
  ).at(0) ?? panic("The hold is gone");

type SettleHold = NonNullable<
  NonNullable<
    Parameters<typeof createReconcileAbsorptionHoldsTask>[0]
  >["settle"]
>;

/** The hold task with its attempts recorded, in place of the absorption. */
const holdTask = (settle?: SettleHold) => {
  const attempted: string[] = [];
  return {
    attempted,
    task: ({
      createRuntime,
    }: {
      createRuntime: typeof createScriptBackfillRuntime;
    }) =>
      createReconcileAbsorptionHoldsTask({
        scopedDb,
        createRuntime,
        settle: async (options) => {
          attempted.push(options.hold.decisionId);
          return settle === undefined
            ? await Promise.resolve({ type: "absorbed" })
            : await settle(options);
        },
      }),
  };
};

/**
 * The in-process database has one session, so an attempt that writes cannot
 * run beside the step's own transaction.
 */
const oneSessionRuntime: typeof createScriptBackfillRuntime = () =>
  asTestRaw<ReturnType<typeof createScriptBackfillRuntime>>({
    step: async (work: () => Promise<{ value: unknown }>) => ({
      value: (await work()).value,
    }),
    close: async () => await Promise.resolve(),
  });

const statementTimeout = () =>
  Object.assign(new Error("canceling statement due to statement timeout"), {
    errno: "57014",
    code: "ERR_POSTGRES_SERVER_ERROR",
  });

test("a run finishes on one connection of the scheduler's pool", async () => {
  const [first = panic("No hold"), second = panic("No hold")] =
    await insertHolds(2);
  const holds = holdTask();

  const run = await runTask({ task: holds.task });

  expect(run.result.isOk()).toBe(true);
  expect(run.counted).toEqual([counts("worked")]);
  expect(run.continuations).toHaveLength(1);
  expect(await storedCursor()).toBe(first);

  await runTask({ task: holds.task, nth: 1 });

  expect(holds.attempted).toEqual([
    (await holdRow(first)).decisionId,
    (await holdRow(second)).decisionId,
  ]);
  expect(await storedCursor()).toBeNull();
});

test("a row the governor passes over stays due as it was, is counted once and is tried on the next lap", async () => {
  const [first = panic("No hold"), second = panic("No hold")] =
    await insertHolds(2);
  const before = await holdRow(first);
  const holds = holdTask();

  const held = await runTask({ task: holds.task, steps: ["admit", "hold"] });

  expect(held.result.isOk()).toBe(true);
  expect(holds.attempted).toEqual([]);
  expect(held.counted).toEqual([counts("passedOver")]);
  expect(await storedCursor()).toBe(first);
  expect(await holdRow(first)).toEqual(before);

  await runTask({ task: holds.task, nth: 1 });
  await runTask({ task: holds.task, nth: 2 });

  expect(holds.attempted).toEqual([
    (await holdRow(second)).decisionId,
    before.decisionId,
  ]);
});

test("a row whose step breaks off before the attempt counts as failed", async () => {
  await insertHolds(2);
  const holds = holdTask();

  const run = await runTask({ task: holds.task, steps: ["admit", "abort"] });

  expect(run.result.isErr()).toBe(true);
  expect(holds.attempted).toEqual([]);
  expect(run.counted).toEqual([counts("failed")]);
});

test("a run the governor holds leaves the cursor where it was", async () => {
  await insertHolds(2);
  const holds = holdTask();

  const held = await runTask({ task: holds.task, steps: ["hold"] });

  expect(held.result.isOk()).toBe(true);
  expect(held.counted).toEqual([]);
  expect(held.continuations).toEqual([]);
  expect(holds.attempted).toEqual([]);
  expect(await storedCursor()).toBeUndefined();
});

test("a source whose erasures end on a statement timeout keeps no other source waiting", async () => {
  const sourceIds = [
    createSafeId<"caseLawSource">(),
    createSafeId<"caseLawSource">(),
  ].toSorted();
  for (const id of sourceIds) {
    await insertDueErasure(await insertSourceWithDecision(id));
  }
  const attempted: string[] = [];
  const task: GovernedRunOptions["task"] = ({ createRuntime }) =>
    createReconcileClaimedErasuresTask({
      publisherGate: asTestRaw<RegisteredPublisherGate>({}),
      scopedDb,
      createRuntime,
      reconcile: async ({ sourceId }) => {
        attempted.push(sourceId);
        return await Promise.resolve(
          Result.err(
            new DatabaseError({
              message: "The source's retries did not complete",
              cause: statementTimeout(),
            }),
          ),
        );
      },
    });

  const run = await runTask({ task });
  await runTask({ task, nth: 1 });

  expect(attempted).toEqual(sourceIds);
  expect(run.counted).toEqual([counts("failed")]);
  expect(run.continuations).toHaveLength(1);
  const failure =
    run.result.isErr() && run.result.error instanceof SchedulerTaskFailure
      ? run.result.error
      : panic("The run did not fail");
  expect(failure.nextRun).toBe("continuation");
  // Five statement timeouts in a row would park the job.
  expect(isPgStatementTimeout(statementTimeout())).toBe(true);
  expect(isPgStatementTimeout(failure)).toBe(false);
  expect(
    failure.cause instanceof SchedulerItemsFailed && failure.cause.items,
  ).toEqual(sourceIds.slice(0, 1));
});

test("a source with more due erasures than one run takes goes on at once, until none is due", async () => {
  const first = await insertSourceWithDecision();
  await insertDueErasure(first);
  for (let count = 0; count < REMOVAL_RETRY_PER_KIND_BUDGET; count += 1) {
    await insertDueErasure(await insertDecision(first.sourceId));
  }
  const erased: string[] = [];
  const task = () =>
    createReconcileClaimedErasuresTask({
      publisherGate: getPublisherRequestGate(),
      scopedDb,
      createRuntime: oneSessionRuntime,
      reconcile: async (options) =>
        await reconcilePublisherRemovals({
          ...options,
          now: () => CLAIMED_AT,
          clock: () => 0,
          remove: async ({ decisionId }) => {
            erased.push(decisionId);
            return await Promise.resolve(Result.ok({ type: "removed" }));
          },
        }),
    });

  const full = await runTask({ task });

  expect(erased).toHaveLength(REMOVAL_RETRY_PER_KIND_BUDGET);
  expect(full.continuations).toEqual([CLAIMED_AT]);

  const rest = await runTask({ task, nth: 1 });

  expect(new Set(erased).size).toBe(REMOVAL_RETRY_PER_KIND_BUDGET + 1);
  expect(rest.continuations).toEqual([]);
});

test.each([
  { left: "none", retried: 1, nextRetryAt: null, goesOn: false },
  {
    left: "one that is due",
    retried: 1,
    nextRetryAt: CLAIMED_AT,
    goesOn: true,
  },
  {
    left: "one that is due later",
    retried: 1,
    nextRetryAt: new Date(CLAIMED_AT.getTime() + 1),
    goesOn: false,
  },
  {
    left: "one that is due and that the run could not try",
    retried: 0,
    nextRetryAt: DUE_SINCE,
    goesOn: false,
  },
])(
  "after a run that leaves $left, the source goes on at once: $goesOn",
  async ({ retried, nextRetryAt, goesOn }) => {
    await insertDueErasure(await insertSourceWithDecision());

    const run = await runTask({
      task: ({ createRuntime }) =>
        createReconcileClaimedErasuresTask({
          publisherGate: asTestRaw<RegisteredPublisherGate>({}),
          scopedDb,
          createRuntime,
          reconcile: async () =>
            await Promise.resolve(
              Result.ok({ type: "complete", checked: 0, retried, nextRetryAt }),
            ),
        }),
    });

    expect(run.counted).toEqual([counts("worked")]);
    expect(run.continuations).toEqual(goesOn ? [CLAIMED_AT] : []);
  },
);

test("a hold whose attempt throws is moved back, and the next one is worked on", async () => {
  const [first = panic("No hold"), second = panic("No hold")] =
    await insertHolds(2);
  const before = await holdRow(first);
  const holds = holdTask(async ({ hold }) => {
    if (hold.decisionId === before.decisionId) {
      throw statementTimeout();
    }
    return await Promise.resolve({ type: "absorbed" });
  });
  const task = () => holds.task({ createRuntime: oneSessionRuntime });

  const run = await runTask({ task });

  expect(run.counted).toEqual([counts("failed")]);
  expect(run.result.isErr() && isPgStatementTimeout(run.result.error)).toBe(
    false,
  );
  expect(await holdRow(first)).toEqual({
    ...before,
    attempts: before.attempts + 1,
    lastError: "Error",
    nextAttemptAt: expect.any(Date),
  });
  expect((await holdRow(first)).nextAttemptAt.getTime()).toBeGreaterThan(
    CLAIMED_AT.getTime(),
  );

  await runTask({ task, nth: 1 });

  expect(holds.attempted).toEqual([
    before.decisionId,
    (await holdRow(second)).decisionId,
  ]);
});
