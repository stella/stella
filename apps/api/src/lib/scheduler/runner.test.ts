import { panic, Result } from "better-result";
import { SQL } from "bun";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "bun:test";
import { desc, DrizzleQueryError, eq } from "drizzle-orm";

import {
  BackfillFailedError,
  BackfillHeldError,
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import type { SchedulerSchedule } from "@/api/db/schema";
import { schedulerJobRuns, schedulerJobs } from "@/api/db/schema";
import { MAX_LOGGED_FINDINGS } from "@/api/lib/observability/data-invariants/invariant";
import { schedulerParkedJobsInvariant } from "@/api/lib/observability/data-invariants/scheduler-parked-jobs";
import { exceptionFingerprint } from "@/api/lib/observability/exception-fingerprint";
import { getExceptionScope } from "@/api/lib/observability/exception-scope";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { ReferenceRateFetchError } from "@/api/lib/reference-rates/store";
import { SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK } from "@/api/lib/scheduler/parking-consts";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createIngestionRoleScopedDb } from "@/api/tests/pglite-test-db";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  acquireNextDueJob,
  finishRunFailure,
  finishRunSkipped,
  finishRunSuccess,
  runSchedulerOnce,
  type SchedulerDb,
  startLeaseHeartbeat,
} from "./runner";
import { createCaseLawProvisionStateBackfillTask } from "./tasks/case-law-provision-state-backfill";
import { createLegislationExpressionIdBackfill } from "./tasks/legislation-expression-id-backfill";
import { createRefreshReferenceRatesTask } from "./tasks/reference-rates-refresh";
import {
  type SchedulerTask,
  type SchedulerTaskContext,
  SchedulerTaskDeclined,
  SchedulerTaskFailure,
  type SchedulerTaskRegistry,
} from "./types";

// leaseMs has a hard floor of three poll intervals (3 * 60_000). The runtime
// ceiling is independent, so a tiny ceiling times a job out long before the
// first heartbeat (min interval 60_000ms) could fire.
const LEASE_MS = 3 * 60_000;
const PAST = new Date("2020-01-01T00:00:00.000Z");
const INTERVAL_SCHEDULE = {
  type: "interval",
  everyMs: 60_000,
} as const satisfies SchedulerSchedule;

let testDb: TestDatabase;
// The runner is written against the postgres-role `rootDb`; the PGlite handle
// is structurally identical for these queries (same pattern as the usage-ledger
// and entity-cap-lock DB tests).
let db: SchedulerDb;

beforeAll(async () => {
  testDb = await getTestDb();
  db = asTestRaw<SchedulerDb>(testDb);
});

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  await testDb.delete(schedulerJobRuns);
  await testDb.delete(schedulerJobs);
});

type SeedJobOptions = {
  id?: string;
  task?: string;
  nextRunAt?: Date;
  enabled?: boolean;
  // A held lease is a token and its expiry; the claim time is the fixture's past.
  lease?: { lockedBy: string; lockedUntil: Date };
};

const seedJob = async ({
  enabled = true,
  id = "test.job",
  lease,
  nextRunAt = PAST,
  task = "test.noop",
}: SeedJobOptions = {}): Promise<string> => {
  await testDb.insert(schedulerJobs).values({
    description: "test job",
    enabled,
    id,
    ...(lease === undefined ? {} : { ...lease, lockedAt: PAST }),
    nextRunAt,
    schedule: INTERVAL_SCHEDULE,
    task,
  });
  return id;
};

const readJob = async (id: string) => {
  const [job] = await testDb
    .select()
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, id));
  if (!job) {
    throw new Error(`Expected scheduler job ${id} to exist`);
  }
  return job;
};

const readLatestRun = async (jobId: string) => {
  const [run] = await testDb
    .select()
    .from(schedulerJobRuns)
    .where(eq(schedulerJobRuns.jobId, jobId))
    .orderBy(desc(schedulerJobRuns.startedAt))
    .limit(1);
  if (!run) {
    throw new Error(`Expected a run row for scheduler job ${jobId}`);
  }
  return run;
};

const registryOf = (task: string, fn: SchedulerTask): SchedulerTaskRegistry =>
  new Map([[task, fn]]);

const noopRegistry = registryOf("test.noop", () => {});

test("a panicking job logs where it panicked and never what the panic said", async () => {
  await seedJob({ id: "panic.job", task: "test.panic" });
  const recording = installRecordingLogger();
  try {
    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry: registryOf("test.panic", () => {
        panic("invariant broken for private-value");
      }),
      runnerId: "runner-a",
    });

    expect(result.failed).toBe(1);
    const failure = recording.records.find(
      (record) => record.message === "scheduler.job_failed",
    );
    expect(failure?.attributes?.["error.type"]).toBe("Panic");
    expect(String(failure?.attributes?.["error.frame"])).toContain(
      "runner.test.ts",
    );
    expect(JSON.stringify(failure)).not.toContain("private-value");
  } finally {
    recording.restore();
  }
});

test("scheduler failure logs preserve Bun driver codes and SQLSTATEs", async () => {
  await seedJob({ id: "idle.job", task: "test.pg-failure" });
  await seedJob({ id: "server.job", task: "test.pg-failure" });
  const recording = installRecordingLogger();
  try {
    const registry = registryOf("test.pg-failure", async ({ job }) => {
      const driver = new SQL.PostgresError("database failure", {
        code:
          job.id === "idle.job"
            ? "ERR_POSTGRES_IDLE_TIMEOUT"
            : "ERR_POSTGRES_SERVER_ERROR",
        ...(job.id === "server.job" ? { errno: "57014" } : {}),
      });
      throw new DrizzleQueryError("query failed", [], driver);
    });
    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry,
      runnerId: "runner-a",
    });

    expect(result.failed).toBe(2);
    const failures = recording.records.filter(
      (record) => record.message === "scheduler.job_failed",
    );
    expect(failures).toHaveLength(2);
    const idle = failures.find(
      (record) => record.attributes?.["scheduler.job_id"] === "idle.job",
    );
    const server = failures.find(
      (record) => record.attributes?.["scheduler.job_id"] === "server.job",
    );
    expect(idle?.attributes?.["error.cause.pg_driver_code"]).toBe(
      "ERR_POSTGRES_IDLE_TIMEOUT",
    );
    expect(server?.attributes?.["error.cause.pg_driver_code"]).toBe(
      "ERR_POSTGRES_SERVER_ERROR",
    );
    expect(server?.attributes?.["error.cause.pg_code"]).toBe("57014");
  } finally {
    recording.restore();
  }
});

test.each([
  "completed",
  42,
  null,
  {},
  { status: "err", isErr: () => true, error: { cause: "unexpected result" } },
])(
  "an incidental task return is successful unless it is an actual Result (%j)",
  async (returned) => {
    const taskName = "test.incidental-return";
    const id = await seedJob({ task: taskName });
    const recording = installRecordingLogger();
    try {
      // A void callback may return an incidental value, including an object
      // whose method happens to have the same name as a Result method.
      const result = await runSchedulerOnce({
        db,
        leaseMs: LEASE_MS,
        registry: registryOf(taskName, () => returned),
        runnerId: "runner-incidental-return",
      });
      expect(result).toMatchObject({ acquired: 1, failed: 0, succeeded: 1 });
      const job = await readJob(id);
      expect(job.lastSuccessAt).not.toBeNull();
      expect(job.lastError).toBeNull();
      expect(job.lockedBy).toBeNull();
      expect((await readLatestRun(id)).status).toBe("success");
      expect(
        recording.records.filter(
          (record) => record.message === "scheduler.job_failed",
        ),
      ).toHaveLength(0);
    } finally {
      recording.restore();
    }
  },
);

test("a declined tick is recorded as skipped with its reason and scheduled on", async () => {
  const taskName = "test.declined";
  const id = await seedJob({ task: taskName });
  // A run that times out on a statement, then one that declines: the streak
  // ends, as it does on any outcome but another statement timeout.
  await testDb
    .update(schedulerJobs)
    .set({ consecutiveStatementTimeouts: 1 })
    .where(eq(schedulerJobs.id, id));
  const result = await runSchedulerOnce({
    db,
    leaseMs: LEASE_MS,
    registry: registryOf(taskName, async () =>
      Result.err(
        new SchedulerTaskDeclined({
          message: "declined",
          reason: "ActorTwoFactorSetupRequired",
        }),
      ),
    ),
    runnerId: "runner-declined",
  });
  expect(result).toMatchObject({
    acquired: 1,
    failed: 0,
    skipped: 1,
    succeeded: 0,
  });
  const job = await readJob(id);
  // Not a success, not a failure to retry: the job shows why and moves on.
  expect(job.lastSuccessAt).toBeNull();
  expect(job.lastFailureAt).toBeNull();
  expect(job.lastError).toBe("ActorTwoFactorSetupRequired");
  expect(job.lockedBy).toBeNull();
  expect(job.nextRunAt.getTime()).toBeGreaterThan(PAST.getTime());
  expect(job.parkedReason).toBeNull();
  expect(job.consecutiveStatementTimeouts).toBe(0);
  const run = await readLatestRun(id);
  expect(run.status).toBe("skipped");
  expect(run.error).toBe("ActorTwoFactorSetupRequired");
});

test.each(["expression", "provision"] as const)(
  "%s task timeouts persist failure even when the following decision is held",
  async (taskKind) => {
    const cause = new SQL.PostgresError("statement timeout", {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "57014",
    });
    const failure = new BackfillFailedError({
      message: "backfill batch statement timeout",
      cause,
      holdUntil: 105_000,
      heldSince: 100_000,
    });
    let task: SchedulerTask;
    switch (taskKind) {
      case "expression":
        task = createLegislationExpressionIdBackfill({
          readVerdict: async () => ({ kind: "normal", signals: [] }),
          observeStatus: () => undefined,
          createRuntime: (options) => ({
            ...createScriptBackfillRuntime({
              ...onSuppliedSlot(options, {
                tryAcquire: async () => true,
                release: () => {},
              }),
            }),
            step: async () => {
              throw failure;
            },
          }),
        });
        break;
      case "provision":
        task = createCaseLawProvisionStateBackfillTask({
          withConnection: async () => {
            throw failure;
          },
          observeStatus: () => undefined,
        });
        break;
    }
    const taskName = `test.${taskKind}.backfill`;
    const id = await seedJob({ task: taskName });
    const recording = installRecordingLogger();
    try {
      const result = await runSchedulerOnce({
        db,
        leaseMs: LEASE_MS,
        registry: registryOf(taskName, task),
        runnerId: "runner-backfill",
      });
      expect(result.failed).toBe(1);
      expect(result.succeeded).toBe(0);
      expect((await readLatestRun(id)).status).toBe("failed");
      expect((await readJob(id)).lastError).toBe("BackfillFailedError");
      const failures = recording.records.filter(
        (record) => record.message === "scheduler.job_failed",
      );
      expect(failures).toHaveLength(1);
      expect(
        recording.records.filter(
          (record) =>
            record.message ===
            "scheduler.case_law_provision_state_backfill_failed",
        ),
      ).toHaveLength(0);
      expect(failures.at(0)?.attributes?.["error.cause.pg_code"]).toBe("57014");
      expect(
        recording.records.some((record) => record.message.endsWith("_held")),
      ).toBe(false);
    } finally {
      recording.restore();
    }
  },
);

test("a genuine expression hold keeps success semantics and omits an absent heldSince", async () => {
  const task = createLegislationExpressionIdBackfill({
    createRuntime: (options) => ({
      ...createScriptBackfillRuntime({
        ...onSuppliedSlot(options, {
          tryAcquire: async () => true,
          release: () => {},
        }),
      }),
      step: async () => {
        throw new BackfillHeldError({
          message: "load hold",
          holdUntil: 105_000,
          heldSince: null,
        });
      },
    }),
  });
  const id = await seedJob({ task: "test.expression.held" });
  const recording = installRecordingLogger();
  try {
    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry: registryOf("test.expression.held", task),
      runnerId: "runner-held",
    });
    expect(result.failed).toBe(0);
    expect(result.succeeded).toBe(1);
    expect((await readLatestRun(id)).status).toBe("success");
    const held = recording.records.find(
      (record) =>
        record.message === "scheduler.legislation_expression_ids_held",
    );
    expect(held).toBeDefined();
    expect(held?.attributes).not.toHaveProperty("heldSince");
    expect(
      recording.records.some(
        (record) => record.message === "scheduler.job_failed",
      ),
    ).toBe(false);
  } finally {
    recording.restore();
  }
});

// Wraps a db handle so inserting a scheduler run row fires a side effect. Used to
// abort a parent signal exactly while runJob awaits createRun(), reproducing an
// abort that a listener attached after that await would miss.
const abortSignalWhenRunInserted = (
  base: SchedulerDb,
  onRunInsert: () => void,
): SchedulerDb =>
  new Proxy(base, {
    get(target, prop) {
      if (prop === "insert") {
        return (table: Parameters<SchedulerDb["insert"]>[0]) => {
          if (table === schedulerJobRuns) {
            onRunInsert();
          }
          return target.insert(table);
        };
      }
      // Bind delegated methods to the real handle so drizzle's query builders
      // run with `this` pointing at the underlying db, not the proxy.
      const value: unknown = Reflect.get(target, prop);
      return typeof value === "function"
        ? (...args: unknown[]): unknown => Reflect.apply(value, target, args)
        : value;
    },
  });

describe("acquireNextDueJob claim exclusivity", () => {
  test("two interleaved passes never claim the same job", async () => {
    await seedJob();

    const first = await acquireNextDueJob({
      db,
      leaseMs: LEASE_MS,
      registry: noopRegistry,
      runnerId: "runner-a",
    });
    const second = await acquireNextDueJob({
      db,
      leaseMs: LEASE_MS,
      registry: noopRegistry,
      runnerId: "runner-b",
    });

    expect(first?.id).toBe("test.job");
    expect(second).toBeNull();

    const job = await readJob("test.job");
    // lockedBy carries the per-acquisition lease token (runnerId prefix plus a
    // unique suffix), not the bare runnerId.
    expect(job.lockedBy).toMatch(/^runner-a#/u);
    expect(first?.lockedBy).toBe(job.lockedBy);
  });
});

describe("acquireNextDueJob task registration", () => {
  test("leaves a due job this build has no handler for untouched", async () => {
    await seedJob({ id: "foreign.job", task: "test.unregistered" });

    const claimed = await acquireNextDueJob({
      db,
      leaseMs: LEASE_MS,
      registry: noopRegistry,
      runnerId: "runner-a",
    });

    expect(claimed).toBeNull();
    // Unlocked and still due, so a replica that registers the task can run it
    // on its own schedule rather than inheriting a pushed-out nextRunAt.
    const job = await readJob("foreign.job");
    expect(job.lockedBy).toBeNull();
    expect(job.lockedUntil).toBeNull();
    expect(job.nextRunAt).toEqual(PAST);
    expect(job.lastError).toBeNull();
  });

  test("an unrunnable job does not shadow a runnable one behind it", async () => {
    await seedJob({
      id: "foreign.job",
      nextRunAt: new Date(PAST.getTime() - 60_000),
      task: "test.unregistered",
    });
    await seedJob({ id: "own.job", task: "test.noop" });

    const claimed = await acquireNextDueJob({
      db,
      leaseMs: LEASE_MS,
      registry: noopRegistry,
      runnerId: "runner-a",
    });

    expect(claimed?.id).toBe("own.job");
  });

  test("a sweep names each due job it cannot execute once, and records no run for it", async () => {
    await seedJob({ id: "foreign.job", task: "test.unregistered" });
    await seedJob({
      id: "foreign.later",
      nextRunAt: new Date("2100-01-01T00:00:00.000Z"),
      task: "test.unregistered",
    });
    await seedJob({ id: "own.job", task: "test.noop" });

    const recording = installRecordingLogger();
    const sweep = async () =>
      await runSchedulerOnce({
        db,
        leaseMs: LEASE_MS,
        registry: noopRegistry,
        runnerId: "runner-a",
      });
    const result = await sweep().finally(recording.restore);

    expect(
      recording.records
        .filter(({ message }) => message === "scheduler.job_without_handler")
        .map(({ severityText, attributes }) => ({
          severityText,
          jobId: attributes?.["scheduler.job_id"],
          task: attributes?.["scheduler.task"],
        })),
    ).toEqual([
      {
        severityText: "WARN",
        jobId: "foreign.job",
        task: "test.unregistered",
      },
    ]);
    expect(result.acquired).toBe(1);
    expect(result.failed).toBe(0);
    expect(
      await testDb
        .select()
        .from(schedulerJobRuns)
        .where(eq(schedulerJobRuns.jobId, "foreign.job")),
    ).toHaveLength(0);
  });
});

describe("bounded scheduler sweeps", () => {
  test("claims each job immediately before execution", async () => {
    await seedJob({ id: "a.job", task: "test.observe" });
    await seedJob({ id: "b.job", task: "test.observe" });

    let secondJobWasUnlocked = false;
    const registry = registryOf("test.observe", async ({ job }) => {
      if (job.id !== "a.job") {
        return;
      }
      secondJobWasUnlocked = (await readJob("b.job")).lockedBy === null;
    });

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry,
      runnerId: "runner-a",
    });

    expect(result).toMatchObject({ acquired: 2, succeeded: 2 });
    expect(secondJobWasUnlocked).toBe(true);
  });

  test("runs every due job, however many come due at once", async () => {
    // More jobs than a sweep ever capped: a runner whose declared jobs
    // outnumber a count cap falls behind every one of them.
    const ids = Array.from(
      { length: 25 },
      (_, index) => `job.${String(index).padStart(2, "0")}`,
    );
    for (const id of ids) {
      // db-await-in-loop: seeds rows one at a time so each insert stays a plain values() call
      await seedJob({ id });
    }

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry: noopRegistry,
      runnerId: "runner-a",
    });

    expect(result).toEqual({
      acquired: ids.length,
      failed: 0,
      skipped: 0,
      stoppedBecause: "drained",
      succeeded: ids.length,
    });
  });

  test("caps the reruns of a job that continues at once and reports that work may remain", async () => {
    await seedJob({ id: "a.job", task: "test.continue-now" });
    await seedJob({ id: "b.job" });
    const registry: SchedulerTaskRegistry = new Map([
      [
        "test.continue-now",
        ({ scheduleContinuation }: SchedulerTaskContext) => {
          scheduleContinuation(PAST);
        },
      ],
      ["test.noop", () => {}],
    ]);

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry,
      rerunLimit: 2,
      runnerId: "runner-a",
    });

    // The continuing job runs once plus two reruns; the other due job still
    // runs in the same sweep instead of waiting behind it.
    expect(result).toEqual({
      acquired: 4,
      failed: 0,
      skipped: 0,
      stoppedBecause: "limitReached",
      succeeded: 4,
    });
    expect((await readJob("a.job")).nextRunAt).toEqual(PAST);
    expect((await readJob("a.job")).lockedBy).toBeNull();
    expect((await readLatestRun("b.job")).status).toBe("success");
  });

  test("stops claiming at the sweep deadline", async () => {
    await seedJob({ id: "a.job", task: "test.advance-clock" });
    await seedJob({ id: "b.job", task: "test.advance-clock" });

    let currentTime = 0;
    const registry = registryOf("test.advance-clock", () => {
      currentTime = 100;
    });
    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      maxSweepDurationMs: 50,
      now: () => currentTime,
      registry,
      runnerId: "runner-a",
    });

    expect(result).toEqual({
      acquired: 1,
      failed: 0,
      skipped: 0,
      stoppedBecause: "deadlineReached",
      succeeded: 1,
    });
    expect((await readJob("b.job")).lockedBy).toBeNull();
  });

  test("reports a fully drained sweep", async () => {
    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry: noopRegistry,
      runnerId: "runner-a",
    });

    expect(result).toEqual({
      acquired: 0,
      failed: 0,
      skipped: 0,
      stoppedBecause: "drained",
      succeeded: 0,
    });
  });
});

describe("lease expiry", () => {
  test("a job whose lease has expired is reclaimable by another runner", async () => {
    await seedJob({ lease: { lockedBy: "dead-runner", lockedUntil: PAST } });

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry: noopRegistry,
      runnerId: "fresh-runner",
    });

    expect(result).toMatchObject({ acquired: 1, succeeded: 1, failed: 0 });

    const job = await readJob("test.job");
    expect(job.lockedBy).toBeNull();
    expect(job.lastSuccessAt).not.toBeNull();
  });

  test("a job with a live lease is not reclaimed", async () => {
    const future = new Date(Date.now() + LEASE_MS);
    await seedJob({ lease: { lockedBy: "live-runner", lockedUntil: future } });

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry: noopRegistry,
      runnerId: "fresh-runner",
    });

    expect(result.acquired).toBe(0);
  });
});

describe("failure accounting", () => {
  test("a throwing task is recorded as failed and rescheduled, not wedged", async () => {
    await seedJob({ task: "test.throws" });
    const registry = registryOf("test.throws", () => {
      throw new Error("boom");
    });

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry,
      runnerId: "runner-a",
    });

    expect(result).toMatchObject({ acquired: 1, failed: 1, succeeded: 0 });

    const job = await readJob("test.job");
    expect(job.lockedBy).toBeNull();
    expect(job.lastError).not.toBeNull();
    expect(job.lastFailureAt).not.toBeNull();
    // Rescheduled forward off the interval, so the runner is not wedged.
    expect(job.nextRunAt.getTime()).toBeGreaterThan(PAST.getTime());

    const run = await readLatestRun("test.job");
    expect(run.status).toBe("failed");
  });
});

/** What the driver throws when the server's statement_timeout fires. */
const statementTimeout = () =>
  new DrizzleQueryError(
    "query failed",
    [],
    new SQL.PostgresError("canceling statement due to statement timeout", {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "57014",
    }),
  );

describe("statement timeout parking", () => {
  const TASK = "test.statement-timeout";
  const timingOut = registryOf(TASK, () => {
    throw statementTimeout();
  });

  /**
   * One sweep on `release`, with the job due again first: the backoff is a
   * wait, and what is asserted here is whether the job runs at all.
   */
  const sweep = async (release: string, registry = timingOut) => {
    await testDb
      .update(schedulerJobs)
      .set({ nextRunAt: PAST })
      .where(eq(schedulerJobs.id, "test.job"));
    return await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry,
      release,
      rerunLimit: 0,
      runnerId: "runner-a",
    });
  };

  /** Sweeps until the job parks on `release`, checking each step. */
  const timeOutUntilParked = async (release: string, from: number) => {
    for (let run = from; run <= SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK; run++) {
      expect(await sweep(release)).toMatchObject({ acquired: 1, failed: 1 });
      const parks = run === SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK;
      expect(await readJob("test.job")).toMatchObject({
        consecutiveStatementTimeouts: run,
        parkedReason: parks ? "statement-timeout" : null,
        parkedRelease: parks ? release : null,
      });
    }
  };

  test("parks after five timeouts in a row, stays parked on its release, and parks again five timeouts after a new release runs it", async () => {
    await seedJob({ task: TASK });
    await timeOutUntilParked("release-a", 1);
    // Due by its time, but parked on this release.
    expect(await sweep("release-a")).toMatchObject({ acquired: 0 });

    const recording = installRecordingLogger();
    try {
      expect(await sweep("release-b")).toMatchObject({
        acquired: 1,
        failed: 1,
      });
      expect(
        recording.records.filter(
          ({ message }) => message === "scheduler.job_unparked",
        ),
      ).toHaveLength(1);
    } finally {
      recording.restore();
    }
    // The new release started the count over: that run was its first.
    expect(await readJob("test.job")).toMatchObject({
      consecutiveStatementTimeouts: 1,
      parkedReason: null,
      parkedRelease: null,
    });
    await timeOutUntilParked("release-b", 2);
    expect(await sweep("release-b")).toMatchObject({ acquired: 0 });
  });

  test("a parked job is a parked-jobs invariant finding until another release runs it", async () => {
    await seedJob({ task: TASK });
    await seedJob({
      id: "other.job",
      // Never due: only the parked job runs.
      nextRunAt: new Date("2100-01-01T00:00:00.000Z"),
    });
    const invariant = schedulerParkedJobsInvariant({
      db: async (read) => await read(db),
    });
    const check = async () =>
      await invariant.check({
        now: PAST,
        signal: new AbortController().signal,
      });
    expect(await check()).toEqual({ status: "held", checked: 2 });

    await timeOutUntilParked("release-a", 1);
    expect(await check()).toEqual({
      status: "violated",
      checked: 2,
      findings: [
        {
          target: "test.job",
          reason: "statement-timeout",
          observed: SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK,
          expected: "no scheduler job parked",
        },
      ],
    });

    // A disabled job runs on no release: its park is not a finding.
    const setEnabled = async (enabled: boolean) => {
      await testDb
        .update(schedulerJobs)
        .set({ enabled })
        .where(eq(schedulerJobs.id, "test.job"));
    };
    await setEnabled(false);
    expect(await check()).toEqual({ status: "held", checked: 1 });
    await setEnabled(true);

    await sweep(
      "release-b",
      registryOf(TASK, () => {}),
    );
    expect(await check()).toEqual({ status: "held", checked: 2 });
  });

  test("more parked jobs than a run lists are one overflow finding", async () => {
    const ids = Array.from(
      { length: MAX_LOGGED_FINDINGS + 1 },
      (_, index) => `parked.job.${String(index).padStart(2, "0")}`,
    );
    await testDb.insert(schedulerJobs).values(
      ids.map((id) => ({
        id,
        task: TASK,
        description: "parked job",
        nextRunAt: PAST,
        schedule: INTERVAL_SCHEDULE,
        consecutiveStatementTimeouts: SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK,
        parkedReason: "statement-timeout" as const,
        parkedRelease: "release-a",
      })),
    );
    const invariant = schedulerParkedJobsInvariant({
      db: async (read) => await read(db),
    });
    expect(
      await invariant.check({
        now: PAST,
        signal: new AbortController().signal,
      }),
    ).toEqual({
      status: "violated",
      checked: ids.length,
      findings: [
        {
          target: "scheduler_jobs",
          reason: "parked-jobs-overflow",
          observed: ids.length,
          expected: `no scheduler job parked; more than ${MAX_LOGGED_FINDINGS} are`,
        },
      ],
    });

    // At the cap, every parked job is still a finding of its own.
    await testDb
      .update(schedulerJobs)
      .set({ enabled: false })
      .where(eq(schedulerJobs.id, ids.at(-1) ?? panic("Missing parked job")));
    const atCap = await invariant.check({
      now: PAST,
      signal: new AbortController().signal,
    });
    expect(atCap.status).toBe("violated");
    expect(atCap.status === "violated" ? atCap.checked : null).toBe(
      MAX_LOGGED_FINDINGS,
    );
    expect(atCap.status === "violated" ? [...atCap.findings] : null).toEqual(
      ids.slice(0, MAX_LOGGED_FINDINGS).map((id) => ({
        target: id,
        reason: "statement-timeout" as const,
        observed: SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK,
        expected: "no scheduler job parked",
      })),
    );
  });

  test("a task's failure result caused by a backfill timeout counts", async () => {
    await seedJob({ task: TASK });
    const failing = registryOf(TASK, () =>
      Result.err(
        new SchedulerTaskFailure({
          message: "backfill batch failed",
          cause: new BackfillFailedError({
            message: "Backfill test batch failed (statement timeout)",
            cause: statementTimeout(),
            holdUntil: null,
            heldSince: null,
          }),
        }),
      ),
    );
    expect(await sweep("release-a", failing)).toMatchObject({ failed: 1 });
    const job = await readJob("test.job");
    expect(job.consecutiveStatementTimeouts).toBe(1);
    const lastFailureAt =
      job.lastFailureAt ?? panic("a failed run records its end");
    expect(job.nextRunAt.getTime() - lastFailureAt.getTime()).toBe(
      2 * INTERVAL_SCHEDULE.everyMs,
    );
  });

  test("a run stopped at the runtime ceiling is no statement timeout and clears the count", async () => {
    await seedJob({ task: TASK });
    await sweep("release-a");
    expect((await readJob("test.job")).consecutiveStatementTimeouts).toBe(1);

    let releaseHangingTask = () => {};
    const hangingTask = new Promise<void>((resolve) => {
      releaseHangingTask = resolve;
    });
    await testDb
      .update(schedulerJobs)
      .set({ nextRunAt: PAST })
      .where(eq(schedulerJobs.id, "test.job"));
    try {
      expect(
        await runSchedulerOnce({
          db,
          leaseMs: LEASE_MS,
          maxRuntimeMs: 25,
          registry: registryOf(TASK, async () => await hangingTask),
          release: "release-a",
          rerunLimit: 0,
          runnerId: "runner-a",
        }),
      ).toMatchObject({ failed: 1 });
    } finally {
      releaseHangingTask();
    }
    expect(await readJob("test.job")).toMatchObject({
      lastError: "SchedulerJobTimeoutError",
      consecutiveStatementTimeouts: 0,
      parkedReason: null,
    });
  });

  test("backs off from the run's end, and a success clears the count", async () => {
    await seedJob({ task: TASK });
    await sweep("release-a");
    await sweep("release-a");
    const backedOff = await readJob("test.job");
    expect(backedOff.consecutiveStatementTimeouts).toBe(2);
    const lastFailureAt =
      backedOff.lastFailureAt ?? panic("a failed run records its end");
    expect(backedOff.nextRunAt.getTime() - lastFailureAt.getTime()).toBe(
      4 * INTERVAL_SCHEDULE.everyMs,
    );

    expect(
      await sweep(
        "release-a",
        registryOf(TASK, () => {}),
      ),
    ).toMatchObject({ succeeded: 1 });
    expect((await readJob("test.job")).consecutiveStatementTimeouts).toBe(0);
  });

  test("another failure clears the count and keeps the schedule", async () => {
    await seedJob({ task: TASK });
    await sweep("release-a");
    await sweep(
      "release-a",
      registryOf(TASK, () => {
        throw new Error("boom");
      }),
    );
    const job = await readJob("test.job");
    expect(job.consecutiveStatementTimeouts).toBe(0);
    const lastFailureAt =
      job.lastFailureAt ?? panic("a failed run records its end");
    expect(job.nextRunAt.getTime() - lastFailureAt.getTime()).toBe(
      INTERVAL_SCHEDULE.everyMs,
    );
  });
});

describe("task-requested continuation", () => {
  test("schedules the requested continuation instead of the configured interval", async () => {
    const continuationAt = new Date("2030-01-01T00:00:00.000Z");
    await seedJob({ task: "test.continue" });
    const registry = registryOf("test.continue", ({ scheduleContinuation }) => {
      scheduleContinuation(continuationAt);
    });

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      registry,
      runnerId: "runner-a",
    });

    expect(result).toMatchObject({ acquired: 1, failed: 0, succeeded: 1 });
    expect((await readJob("test.job")).nextRunAt).toEqual(continuationAt);
  });

  const KEEPS = { nextRun: "continuation" } as const;
  test.each([
    { ends: "keeps it", failure: KEEPS, cause: "item", continued: true },
    { ends: "names nothing", failure: {}, cause: "item", continued: false },
    { ends: "timed out", failure: KEEPS, cause: "timeout", continued: false },
    { ends: "throws", failure: null, cause: "item", continued: false },
  ] as const)(
    "a failed run that $ends: continued=$continued",
    async ({ failure, cause, continued }) => {
      const continuationAt = new Date("2030-01-01T00:00:00.000Z");
      await seedJob({ task: "test.continue" });
      const error =
        cause === "timeout" ? statementTimeout() : new TypeError("one item");
      const registry = registryOf(
        "test.continue",
        ({ scheduleContinuation }) => {
          scheduleContinuation(continuationAt);
          if (failure === null) {
            throw error;
          }
          return Result.err(
            new SchedulerTaskFailure({
              message: "An item failed",
              cause: error,
              ...failure,
            }),
          );
        },
      );

      const result = await runSchedulerOnce({
        db,
        leaseMs: LEASE_MS,
        registry,
        runnerId: "runner-a",
      });

      expect(result).toMatchObject({ acquired: 1, failed: 1, succeeded: 0 });
      const { nextRunAt } = await readJob("test.job");
      expect(nextRunAt.getTime() === continuationAt.getTime()).toBe(continued);
    },
  );
});

describe("per-job runtime ceiling", () => {
  test("a task exceeding the ceiling is timed out, the runner continues, and a late zombie completion does not overwrite the timeout", async () => {
    await seedJob({ id: "hanging.job", task: "test.hangs" });
    await seedJob({ id: "healthy.job", task: "test.hangs" });

    // A task that never resolves within the ceiling; resolved manually later to
    // simulate the zombie finally completing.
    let releaseHangingTask = () => {};
    const hangingTask = new Promise<void>((resolve) => {
      releaseHangingTask = resolve;
    });
    const registry = registryOf(
      "test.hangs",
      ({ job }): Promise<void> | undefined => {
        if (job.id === "hanging.job") {
          return hangingTask;
        }
        return undefined;
      },
    );

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      maxRuntimeMs: 25,
      registry,
      runnerId: "runner-a",
    });

    // One job timed out (counted as failed), the other still ran to success:
    // the hung job did not starve the rest of the pass.
    expect(result).toMatchObject({ acquired: 2, failed: 1, succeeded: 1 });

    const timedOutJob = await readJob("hanging.job");
    expect(timedOutJob.lockedBy).toBeNull();
    expect(timedOutJob.lastError).toBe("SchedulerJobTimeoutError");
    expect(timedOutJob.lastSuccessAt).toBeNull();
    expect(timedOutJob.nextRunAt.getTime()).toBeGreaterThan(PAST.getTime());

    const timedOutRun = await readLatestRun("hanging.job");
    expect(timedOutRun.status).toBe("failed");
    expect(timedOutRun.error).toBe("SchedulerJobTimeoutError");

    // The zombie task finishes late and attempts to record success. The
    // lease-token (lockedBy) and run-generation (status) guards must reject it.
    releaseHangingTask();
    await finishRunSuccess({
      db,
      job: timedOutJob,
      leaseToken: "runner-a",
      runId: timedOutRun.id,
      startedAt: timedOutRun.startedAt,
    });

    const jobAfterZombie = await readJob("hanging.job");
    expect(jobAfterZombie.lastSuccessAt).toBeNull();
    expect(jobAfterZombie.lastError).toBe("SchedulerJobTimeoutError");

    const runAfterZombie = await readLatestRun("hanging.job");
    expect(runAfterZombie.status).toBe("failed");
    expect(runAfterZombie.error).toBe("SchedulerJobTimeoutError");
  });

  test("aborts the task's signal on timeout so a cooperative task can stop", async () => {
    await seedJob({ id: "cooperative.job", task: "test.cooperative" });

    let signalAborted = false;
    // The task hangs past the ceiling; a cooperative task observes the abort on
    // its signal instead of running blind past its lease release. The promise
    // stays pending so the timeout (not a synchronous resolve) settles the race.
    const registry = registryOf("test.cooperative", async ({ signal }) => {
      signal.addEventListener("abort", () => {
        signalAborted = true;
      });
      await new Promise<void>(() => {});
    });

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      maxRuntimeMs: 25,
      registry,
      runnerId: "runner-a",
    });

    expect(result).toMatchObject({ acquired: 1, failed: 1 });
    expect(signalAborted).toBe(true);

    // A ceiling expiry is still accounted as a failure, not a cooperative skip,
    // even though aborting the controller also flips `signal.aborted`.
    const run = await readLatestRun("cooperative.job");
    expect(run.status).toBe("failed");
    expect(run.error).toBe("SchedulerJobTimeoutError");
  });

  test("a task rejecting from its own abort handler at the ceiling is still a timeout failure", async () => {
    await seedJob({ id: "abort-reject.job", task: "test.abort-reject" });

    // Emulates a resource bound to the signal (e.g. an aborted fetch): when the
    // ceiling aborts the signal, the task rejects with an AbortError that can win
    // the race ahead of our own timeout rejection.
    const registry = registryOf("test.abort-reject", async ({ signal }) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted", "AbortError"));
        });
      });
    });

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      maxRuntimeMs: 25,
      registry,
      runnerId: "runner-a",
    });

    // Classified as a timeout failure (rescheduled), not a cooperative skip that
    // would leave the over-ceiling job due and retried every poll.
    expect(result).toMatchObject({ acquired: 1, failed: 1, skipped: 0 });

    const job = await readJob("abort-reject.job");
    expect(job.lastError).toBe("SchedulerJobTimeoutError");
    expect(job.lockedBy).toBeNull();
    expect(job.nextRunAt.getTime()).toBeGreaterThan(PAST.getTime());

    const run = await readLatestRun("abort-reject.job");
    expect(run.status).toBe("failed");
    expect(run.error).toBe("SchedulerJobTimeoutError");
  });

  test("a task resolving from its own abort handler at the ceiling is still a timeout failure", async () => {
    await seedJob({ id: "abort-resolve.job", task: "test.abort-resolve" });

    // A cooperative task that returns cleanly the instant its signal aborts: it
    // fulfills the Promise.race even though the ceiling already fired, so the
    // fulfillment must be treated as a zombie result, not a success.
    const registry = registryOf("test.abort-resolve", async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          resolve();
        });
      });
    });

    const result = await runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      maxRuntimeMs: 25,
      registry,
      runnerId: "runner-a",
    });

    // The race fulfilled, but the ceiling fired first: recorded as a timeout
    // failure (rescheduled), never a success that clears the lease and advances
    // nextRunAt on an over-ceiling job.
    expect(result).toMatchObject({
      acquired: 1,
      failed: 1,
      skipped: 0,
      succeeded: 0,
    });

    const job = await readJob("abort-resolve.job");
    expect(job.lastError).toBe("SchedulerJobTimeoutError");
    expect(job.lastSuccessAt).toBeNull();
    expect(job.lockedBy).toBeNull();
    expect(job.nextRunAt.getTime()).toBeGreaterThan(PAST.getTime());

    const run = await readLatestRun("abort-resolve.job");
    expect(run.status).toBe("failed");
    expect(run.error).toBe("SchedulerJobTimeoutError");
  });

  test("a signal-ignoring task that completes while the parent aborts records success", async () => {
    await seedJob({ id: "ignores-abort.job", task: "test.ignores-abort" });

    const parentController = new AbortController();
    let startTask = () => {};
    const started = new Promise<void>((resolve) => {
      startTask = resolve;
    });
    let releaseTask = () => {};
    // Ignores its signal entirely, mirroring an await that never threads the
    // AbortSignal (e.g. a queue.add during graceful shutdown).
    const registry = registryOf("test.ignores-abort", async () => {
      startTask();
      await new Promise<void>((resolve) => {
        releaseTask = resolve;
      });
    });

    const runPromise = runSchedulerOnce({
      db,
      leaseMs: LEASE_MS,
      maxRuntimeMs: 60_000,
      registry,
      runnerId: "runner-a",
      signal: parentController.signal,
    });

    await started;
    // The parent aborts mid-run; the task ignores it and finishes its work.
    parentController.abort();
    releaseTask();

    const result = await runPromise;

    // The finished unit of work is recorded, not skipped-and-left-due (which
    // would re-dispatch the completed occurrence after a restart or later poll).
    expect(result).toMatchObject({
      acquired: 1,
      failed: 0,
      skipped: 0,
      stoppedBecause: "aborted",
      succeeded: 1,
    });

    const job = await readJob("ignores-abort.job");
    expect(job.lastSuccessAt).not.toBeNull();
    expect(job.lastError).toBeNull();
    expect(job.lockedBy).toBeNull();
    expect(job.nextRunAt.getTime()).toBeGreaterThan(PAST.getTime());

    const run = await readLatestRun("ignores-abort.job");
    expect(run.status).toBe("success");
  });

  test("a parent abort during run creation skips the job without starting the task", async () => {
    await seedJob({ id: "abort-on-create.job", task: "test.tracked" });

    let taskRan = false;
    const registry = registryOf("test.tracked", () => {
      taskRan = true;
    });

    // Abort the parent signal at the instant the run row is inserted, i.e. while
    // runJob awaits createRun(); a listener attached after that await misses it.
    const controller = new AbortController();
    const abortingDb = abortSignalWhenRunInserted(db, () => {
      controller.abort();
    });

    const result = await runSchedulerOnce({
      db: abortingDb,
      leaseMs: LEASE_MS,
      registry,
      runnerId: "runner-a",
      signal: controller.signal,
    });

    expect(result).toMatchObject({
      acquired: 1,
      failed: 0,
      skipped: 1,
      stoppedBecause: "aborted",
      succeeded: 0,
    });
    // The task never started, and the lease was released cleanly.
    expect(taskRan).toBe(false);

    const job = await readJob("abort-on-create.job");
    expect(job.lockedBy).toBeNull();

    const run = await readLatestRun("abort-on-create.job");
    expect(run.status).toBe("skipped");
  });
});

// The two-layer zombie guard (run-status precondition + lease-token check) is
// funnelled through one writer, so every completion path must reject a late
// write once its run row has already reached a terminal state, even if the same
// runner has re-acquired the job under a fresh lease.
describe("zombie completion guard holds on every write path", () => {
  // Keep the run duration inside the int32 `duration_ms` column; the job's
  // nextRunAt still uses PAST (seedJob default) to prove it is left untouched.
  const RUN_STARTED_AT = new Date(Date.now() - 1000);

  const seedReacquiredJobWithTerminalRun = async () => {
    const freshLease = new Date(Date.now() + LEASE_MS);
    await seedJob({
      id: "zombie.job",
      lease: { lockedBy: "runner-a", lockedUntil: freshLease },
    });
    const [terminalRun] = await testDb
      .insert(schedulerJobRuns)
      .values({
        error: "SchedulerJobTimeoutError",
        finishedAt: new Date(),
        jobId: "zombie.job",
        runnerId: "runner-a",
        startedAt: RUN_STARTED_AT,
        status: "failed",
        task: "test.noop",
      })
      .returning();
    if (!terminalRun) {
      throw new Error("Expected terminal run row to be seeded");
    }
    return terminalRun;
  };

  const expectJobAndRunUntouched = async () => {
    const job = await readJob("zombie.job");
    // The re-acquired lease token survives: the zombie never cleared the lock.
    expect(job.lockedBy).toBe("runner-a");
    expect(job.nextRunAt.getTime()).toBe(PAST.getTime());
    expect(job.lastSuccessAt).toBeNull();

    const run = await readLatestRun("zombie.job");
    expect(run.status).toBe("failed");
    expect(run.error).toBe("SchedulerJobTimeoutError");
  };

  test("finishRunSuccess", async () => {
    const terminalRun = await seedReacquiredJobWithTerminalRun();
    const job = await readJob("zombie.job");

    await finishRunSuccess({
      db,
      job,
      runId: terminalRun.id,
      leaseToken: "runner-a",
      startedAt: RUN_STARTED_AT,
    });

    await expectJobAndRunUntouched();
  });

  test("finishRunSkipped", async () => {
    const terminalRun = await seedReacquiredJobWithTerminalRun();
    const job = await readJob("zombie.job");

    await finishRunSkipped({
      db,
      job,
      reason: "SchedulerAborted",
      runId: terminalRun.id,
      leaseToken: "runner-a",
      startedAt: RUN_STARTED_AT,
    });

    await expectJobAndRunUntouched();
  });

  test("finishRunFailure", async () => {
    const terminalRun = await seedReacquiredJobWithTerminalRun();
    const job = await readJob("zombie.job");

    await finishRunFailure({
      db,
      error: new Error("late zombie failure"),
      job,
      runId: terminalRun.id,
      leaseToken: "runner-a",
      startedAt: RUN_STARTED_AT,
    });

    await expectJobAndRunUntouched();
  });
});

// The lease token is unique per acquisition: when the same runner re-acquires a
// job while a prior execution is still running, a stale completion arriving with
// the OLD token must leave the fresh lease untouched, even though its run row is
// still `running` (so the generation check alone would let it through).
describe("stale-token completion preserves a same-runner re-acquired lease", () => {
  const RUN_STARTED_AT = new Date(Date.now() - 1000);
  const FRESH_TOKEN = "runner-a#fresh";
  const STALE_TOKEN = "runner-a#stale";

  const seedReacquiredJobWithStaleRunningRun = async () => {
    const freshLease = new Date(Date.now() + LEASE_MS);
    await seedJob({
      id: "reacquired.job",
      lease: { lockedBy: FRESH_TOKEN, lockedUntil: freshLease },
    });
    const [staleRun] = await testDb
      .insert(schedulerJobRuns)
      .values({
        jobId: "reacquired.job",
        runnerId: "runner-a",
        startedAt: RUN_STARTED_AT,
        status: "running",
        task: "test.noop",
      })
      .returning();
    if (!staleRun) {
      throw new Error("Expected stale running run row to be seeded");
    }
    return { freshLease, staleRun };
  };

  const expectFreshLeaseIntact = async (freshLease: Date) => {
    const job = await readJob("reacquired.job");
    expect(job.lockedBy).toBe(FRESH_TOKEN);
    expect(job.lockedUntil?.getTime()).toBe(freshLease.getTime());
    expect(job.nextRunAt.getTime()).toBe(PAST.getTime());
    expect(job.lastSuccessAt).toBeNull();
  };

  test("finishRunSuccess", async () => {
    const { freshLease, staleRun } =
      await seedReacquiredJobWithStaleRunningRun();
    const job = await readJob("reacquired.job");

    await finishRunSuccess({
      db,
      job,
      leaseToken: STALE_TOKEN,
      runId: staleRun.id,
      startedAt: RUN_STARTED_AT,
    });

    await expectFreshLeaseIntact(freshLease);
  });

  test("finishRunSkipped", async () => {
    const { freshLease, staleRun } =
      await seedReacquiredJobWithStaleRunningRun();
    const job = await readJob("reacquired.job");

    await finishRunSkipped({
      db,
      job,
      reason: "SchedulerAborted",
      leaseToken: STALE_TOKEN,
      runId: staleRun.id,
      startedAt: RUN_STARTED_AT,
    });

    await expectFreshLeaseIntact(freshLease);
  });

  test("finishRunFailure", async () => {
    const { freshLease, staleRun } =
      await seedReacquiredJobWithStaleRunningRun();
    const job = await readJob("reacquired.job");

    await finishRunFailure({
      db,
      error: new Error("late zombie failure"),
      job,
      leaseToken: STALE_TOKEN,
      runId: staleRun.id,
      startedAt: RUN_STARTED_AT,
    });

    await expectFreshLeaseIntact(freshLease);
  });
});

describe("lease heartbeat", () => {
  // A database the runner cannot reach: every renewal rejects.
  const unreachableDb = asTestRaw<SchedulerDb>({
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () =>
            await Promise.reject(new Error("connection refused")),
        }),
      }),
    }),
  });

  test("stops the task once renewals have failed for a whole lease", async () => {
    const { promise: lost, resolve: onLeaseLost } =
      Promise.withResolvers<undefined>();
    jest.useFakeTimers();
    let lostCount = 0;
    const heartbeat = startLeaseHeartbeat({
      db: unreachableDb,
      intervalMs: 5,
      jobId: "job",
      leaseMs: 40,
      leaseToken: "token",
      onLeaseLost: () => {
        lostCount += 1;
        onLeaseLost(undefined);
      },
      runnerId: "runner",
      signal: new AbortController().signal,
    });

    try {
      for (let step = 0; step < 10; step += 1) {
        jest.advanceTimersByTime(5);
        for (let turn = 0; turn < 10; turn += 1) {
          await Promise.resolve();
        }
      }
      await lost;
      for (let step = 0; step < 6; step += 1) {
        jest.advanceTimersByTime(5);
        for (let turn = 0; turn < 10; turn += 1) {
          await Promise.resolve();
        }
      }
      expect(lostCount).toBe(1);
    } finally {
      heartbeat.stop();
      jest.useRealTimers();
    }
  });

  test("keeps the task while failed renewals are still within the lease", async () => {
    jest.useFakeTimers();
    let lostCount = 0;
    const heartbeat = startLeaseHeartbeat({
      db: unreachableDb,
      intervalMs: 5,
      jobId: "job",
      leaseMs: 60_000,
      leaseToken: "token",
      onLeaseLost: () => {
        lostCount += 1;
      },
      runnerId: "runner",
      signal: new AbortController().signal,
    });

    try {
      for (let step = 0; step < 10; step += 1) {
        jest.advanceTimersByTime(5);
        for (let turn = 0; turn < 10; turn += 1) {
          await Promise.resolve();
        }
      }
      expect(lostCount).toBe(0);
    } finally {
      heartbeat.stop();
      jest.useRealTimers();
    }
  });
});

test("scheduled job ownership scopes the same nested failure by persisted definition", async () => {
  await seedJob({ id: "scope.first", task: "test.scoped" });
  await seedJob({ id: "scope.second", task: "test.scoped" });
  const fingerprints = new Map<string, string>();
  const registry = registryOf("test.scoped", async ({ job }) => {
    await Promise.resolve();
    const scope = getExceptionScope();
    expect(scope).toEqual({ type: "job", jobId: job.id, task: job.task });
    if (scope !== undefined) {
      fingerprints.set(
        job.id,
        exceptionFingerprint(readEvidence(new Error("private")), {
          fingerprintKey: "shared.recordNestedFailure",
          scope,
        }),
      );
    }
  });
  const result = await runSchedulerOnce({
    db,
    leaseMs: LEASE_MS,
    registry,
    runnerId: "scope.runner",
  });
  expect(result.succeeded).toBe(2);
  expect(fingerprints.size).toBe(2);
  expect(new Set(fingerprints.values()).size).toBe(2);
  expect(getExceptionScope()).toBeUndefined();
});

/** No decoder accepts this byte, so only a served history may be decoded. */
const NOT_UTF_8 = new Uint8Array([0xff]).buffer;

test.each([
  {
    publisher: "does not answer",
    answer: () =>
      Result.err(
        new ReferenceRateFetchError({
          message: "Outbound request failed",
          kind: "unreachable",
          cause: new Error("connect ECONNREFUSED"),
        }),
      ),
    expected: {
      "error.class": "ReferenceRatePublisherUnavailable",
      "failure.shadow_grade": "transient",
      "failure.shadow_reason": "upstream_unavailable",
    },
  },
  {
    publisher: "redirects elsewhere",
    answer: () =>
      Result.err(
        new ReferenceRateFetchError({
          message: "Redirects are not allowed",
          kind: "refused",
        }),
      ),
    expected: {
      "error.class": "SchedulerItemsFailed",
      "failure.shadow_grade": "defect",
      "failure.shadow_reason": "tagged_failure",
    },
  },
  {
    publisher: "answers with something that is not text",
    answer: () => Result.ok({ status: 200, body: NOT_UTF_8 }),
    expected: {
      "error.class": "SchedulerItemsFailed",
      "failure.shadow_grade": "defect",
      "failure.shadow_reason": "tagged_failure",
    },
  },
  {
    publisher: "cannot serve now",
    answer: () => Result.ok({ status: 503, body: NOT_UTF_8 }),
    expected: {
      "error.class": "ReferenceRatePublisherUnavailable",
      "failure.shadow_grade": "transient",
      "failure.shadow_reason": "upstream_unavailable",
    },
  },
  {
    publisher: "no longer has the document",
    answer: () => Result.ok({ status: 404, body: NOT_UTF_8 }),
    expected: {
      "error.class": "SchedulerItemsFailed",
      "failure.shadow_grade": "defect",
      "failure.shadow_reason": "tagged_failure",
    },
  },
])(
  "a reference-rate run whose publisher $publisher logs a typed failure with its grade",
  async ({ answer, expected }) => {
    const task = "referenceRates.refresh";
    await seedJob({ id: "referenceRates.refresh.test", task });
    const recording = installRecordingLogger();
    try {
      const result = await runSchedulerOnce({
        db,
        leaseMs: LEASE_MS,
        registry: registryOf(
          task,
          createRefreshReferenceRatesTask({
            database: () => createIngestionRoleScopedDb(testDb),
            transport: () => async () => await Promise.resolve(answer()),
          }),
        ),
        runnerId: "runner-reference-rates",
      });

      expect(result.failed).toBe(1);
      const failure = recording.records.find(
        (record) => record.message === "scheduler.job_failed",
      );
      expect(failure?.severityText).toBe(
        expected["failure.shadow_grade"] === "defect" ? "ERROR" : "WARN",
      );
      expect(failure?.attributes).toMatchObject({
        ...expected,
        "scheduler.failure_summary":
          "Reference-rate refresh failed for cz-cnb-repo, ecb-mro, de-bundesbank-base",
      });
    } finally {
      recording.restore();
    }
  },
);
