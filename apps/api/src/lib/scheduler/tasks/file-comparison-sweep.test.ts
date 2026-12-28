import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import type { SafeDb } from "@/api/db/safe-db";
import {
  fileComparisonUploads,
  schedulerJobRuns,
  schedulerJobs,
  systemAuditRuns,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { DeleteOrganizationFileError } from "@/api/lib/files/delete-organization-file";
import { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { runJob } from "@/api/lib/scheduler/runner";
import {
  createSweepFileComparisonUploadsTask,
  SWEEP_FILE_COMPARISON_UPLOADS_TASK,
} from "@/api/lib/scheduler/tasks/file-comparison-sweep";
import type {
  SchedulerDb,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import { FileComparisonSweepError } from "@/api/lib/uploads/file-comparison/sweep";
import type { DeleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import type {
  RecordingAnalytics,
  RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const { testDb, ids } = await getRlsFixture();
const JOB_ID = "test.comparisonSweep.reporting";
const uploadIds = Array.from({ length: 3 }, () =>
  createSafeId<"fileComparisonUpload">(),
);
const safeDb: SafeDb = async (run) =>
  await Result.tryPromise(
    async () =>
      await testDb.transaction(async (tx) => await run(testTransaction(tx))),
  );

type SweepTaskOptions = NonNullable<
  Parameters<typeof createSweepFileComparisonUploadsTask>[0]
>;

const sweepJob = async () =>
  (await testDb.query.schedulerJobs.findFirst({
    where: { id: { eq: JOB_ID } },
  })) ?? panic("Expected comparison sweep job");

const deleted: DeleteStagedObject = async () =>
  await Promise.resolve(Result.ok(undefined));

/** One run from the job row the last one left. */
const runOnce = async (
  options: SweepTaskOptions,
  db = asTestRaw<SchedulerDb>(testDb),
) => {
  const job = await sweepJob();
  const runId = createSafeId<"schedulerJobRun">();
  const continuations: Date[] = [];
  const outcome = await createSweepFileComparisonUploadsTask({
    deleteObject: deleted,
    ...options,
  })(
    asTestRaw<SchedulerTaskContext>({
      db,
      dueAt: DueSlot.of(job),
      job,
      logger,
      payload: job.payload,
      runId,
      scheduleContinuation: (nextRunAt: Date) => {
        continuations.push(nextRunAt);
      },
      signal: new AbortController().signal,
    }),
  );
  const audited = await testDb
    .select({ counts: systemAuditRuns.counts })
    .from(systemAuditRuns)
    .where(
      and(
        eq(systemAuditRuns.subject, runId),
        eq(systemAuditRuns.actor, "system:file-comparison-sweep"),
      ),
    );
  return { audited, continuations, outcome };
};

const runInRunner = async (
  task: ReturnType<typeof createSweepFileComparisonUploadsTask>,
) => {
  const job = await sweepJob();
  return await runJob({
    db: asTestRaw<SchedulerDb>(testDb),
    heartbeatIntervalMs: 60_000,
    job,
    leaseMs: 120_000,
    maxRuntimeMs: 30_000,
    registry: new Map([[SWEEP_FILE_COMPARISON_UPLOADS_TASK, task]]),
    runnerId: "test-comparison-sweep-runner",
    signal: undefined,
  });
};

const remainingIds = async () =>
  (
    await testDb
      .select({ id: fileComparisonUploads.id })
      .from(fileComparisonUploads)
      .where(inArray(fileComparisonUploads.id, uploadIds))
      .orderBy(fileComparisonUploads.id)
  ).map(({ id }) => id);

describe("comparison sweep replay and runner capture", () => {
  let analytics: RecordingAnalytics;
  let logs: RecordingLogger;
  beforeEach(async () => {
    analytics = installRecordingAnalytics();
    logs = installRecordingLogger();
    await testDb.insert(fileComparisonUploads).values(
      uploadIds.map((id) => ({
        id,
        organizationId: ids.orgA,
        userId: ids.userA1,
        kind: "input" as const,
        declaredName: "Draft.docx",
        declaredSize: 1,
        declaredSha256: "a".repeat(64),
        expiresAt: new Date(Date.now() - 60_000),
      })),
    );
    // Due now: a runner never claims a job whose slot is still to come, and
    // an earlier test's run has moved the slot on.
    const nextRunAt = dbClock.now();
    await testDb
      .insert(schedulerJobs)
      .values({
        id: JOB_ID,
        task: SWEEP_FILE_COMPARISON_UPLOADS_TASK,
        schedule: { type: "interval", everyMs: 300_000 },
        nextRunAt,
        ...heldSchedulerLease("test-lease"),
      })
      .onConflictDoUpdate({
        target: schedulerJobs.id,
        set: {
          ...heldSchedulerLease("test-lease"),
          nextRunAt,
          payload: null,
        },
      });
  });
  afterEach(async () => {
    analytics.restore();
    logs.restore();
    await testDb
      .delete(fileComparisonUploads)
      .where(inArray(fileComparisonUploads.id, uploadIds));
    await testDb
      .delete(schedulerJobRuns)
      .where(eq(schedulerJobRuns.jobId, JOB_ID));
    await testDb
      .delete(systemAuditRuns)
      .where(eq(systemAuditRuns.actor, "system:file-comparison-sweep"));
  });
  afterAll(async () => {
    await testDb.delete(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID));
    await releaseRlsFixture();
  });

  test.each(
    ["read", "remove", "objects", "ledger"].flatMap((stage) => [
      {
        stage,
        grade: "defect",
        reason: "tagged_failure",
        cause: new TypeError("Sweep dependency failed"),
      },
      {
        stage,
        grade: "transient",
        reason: "network_reset",
        cause: Object.assign(new Error("Connection reset"), {
          code: "ECONNRESET",
        }),
      },
    ]),
  )(
    "$stage: a $grade failure, retained rows and replay",
    async ({ stage, cause, grade, reason }) => {
      let calls = 0;
      const rootSafeDb: SafeDb = async (run) => {
        calls += 1;
        if (
          (stage === "read" && calls === 1) ||
          (stage === "remove" && calls === 2)
        ) {
          return await Result.tryPromise(async () => {
            throw cause;
          });
        }
        return await safeDb(run);
      };
      // The first and last uploads fail; the middle one stays healthy.
      const failedIds = uploadIds.filter((_, index) => index !== 1);
      const task = createSweepFileComparisonUploadsTask({
        rootSafeDb,
        deleteObject: async (key) => {
          if (
            (stage === "objects" || stage === "ledger") &&
            failedIds.some((id) => key.endsWith(id))
          ) {
            if (stage === "ledger") {
              return Result.err(
                new DeleteOrganizationFileError({
                  message: "Ledger unavailable",
                  stage: "usage_removal",
                  cause: new OrganizationFileUsageError({
                    message: "Ledger unavailable",
                    reason: "storage_unavailable",
                    cause,
                  }),
                }),
              );
            }
            throw cause;
          }
          return Result.ok(undefined);
        },
      });
      expect(await runInRunner(task)).toBe("failed");
      expect(analytics.exceptions()).toHaveLength(grade === "defect" ? 1 : 0);
      if (grade === "defect") {
        expect(analytics.exceptions().at(0)?.properties).toMatchObject({
          "error.class": "FileComparisonSweepError",
          "failure.grade": grade,
          "failure.reason": reason,
        });
      }
      expect(
        logs.records.find(({ message }) => message === "scheduler.job_failed")
          ?.attributes,
      ).toMatchObject({
        "failure.shadow_grade": grade,
        "failure.shadow_reason": reason,
      });
      expect(
        logs.records.filter(
          ({ message }) => message === "scheduler.job_failed",
        ),
      ).toHaveLength(1);
      const rowWarnings = logs.records.filter(
        ({ message, attributes }) =>
          message === "file_comparison.sweep_delete_failed" &&
          attributes?.["sweep.stage"] === "object",
      );
      expect(rowWarnings).toHaveLength(
        stage === "objects" || stage === "ledger" ? 2 : 0,
      );
      expect(
        rowWarnings.every(({ severityText }) => severityText === "WARN"),
      ).toBe(true);
      const counts = {
        read: { scanned: 0, swept: 0, failed: 0 },
        remove: { scanned: 3, swept: 0, failed: 3 },
      }[stage] ?? { scanned: 3, swept: 1, failed: 2 };
      expect(
        logs.records.find(
          ({ message }) =>
            message === "scheduler.file_comparison_uploads_swept",
        )?.attributes,
      ).toMatchObject({
        "fileComparisonUploads.failed": counts.failed,
        "fileComparisonUploads.scanned": counts.scanned,
        "fileComparisonUploads.swept": counts.swept,
      });
      const retained =
        stage === "objects" || stage === "ledger" ? failedIds : uploadIds;
      expect(await remainingIds()).toEqual(retained.toSorted());
      expect(
        await testDb
          .select({ status: schedulerJobRuns.status })
          .from(schedulerJobRuns)
          .where(eq(schedulerJobRuns.jobId, JOB_ID)),
      ).toEqual([{ status: "failed" }]);
      const replay = await runOnce({ rootSafeDb: safeDb });
      expect(replay.outcome).toEqual(Result.ok(undefined));
      expect(replay.audited).toEqual([
        { counts: { sweptUploads: retained.length } },
      ]);
      expect(await remainingIds()).toEqual([]);
      const empty = await runOnce({ rootSafeDb: safeDb });
      expect(empty.outcome).toEqual(Result.ok(undefined));
      expect(empty.audited).toEqual([]);
      expect(analytics.exceptions()).toHaveLength(grade === "defect" ? 1 : 0);
    },
  );

  test("reports the longest expired upload's failure, though another failed sooner", async () => {
    const [firstId, secondId] = uploadIds;
    if (firstId === undefined || secondId === undefined) {
      panic("Expected two uploads");
    }
    await testDb
      .update(fileComparisonUploads)
      .set({ expiresAt: dbClock.ago(120_000) })
      .where(eq(fileComparisonUploads.id, firstId));
    const keyOf = (id: string) => `${ids.orgA}/tmp/comparisons/${id}`;
    const firstCause = new TypeError("First object failed");
    const secondFailed = Promise.withResolvers<undefined>();
    const failed: string[] = [];
    let calls = 0;

    const { outcome } = await runOnce({
      rootSafeDb: async (run) => {
        calls += 1;
        // The first call reads the uploads, the second removes their rows.
        return calls === 2
          ? await Result.tryPromise(async () => {
              throw new TypeError("Row removal failed");
            })
          : await safeDb(run);
      },
      deleteObject: async (key) => {
        if (key === keyOf(firstId)) {
          await secondFailed.promise;
          failed.push(key);
          throw firstCause;
        }
        if (key === keyOf(secondId)) {
          failed.push(key);
          secondFailed.resolve(undefined);
          throw new TypeError("Second object failed");
        }
        return Result.ok(undefined);
      },
    });

    expect(failed).toEqual([keyOf(secondId), keyOf(firstId)]);
    if (!outcome || Result.isOk(outcome)) {
      panic("Expected task failure");
    }
    const failure = outcome.error.cause;
    if (!FileComparisonSweepError.is(failure)) {
      panic("Expected a sweep failure");
    }
    expect(failure.cause).toBe(firstCause);
    expect(failure.summary).toEqual({ failed: 3, scanned: 3, sweptUploads: 0 });
    expect(await remainingIds()).toEqual(uploadIds.toSorted());
  });

  test("counts only rows still expired at the removal fence", async () => {
    const renewedId = uploadIds.at(0) ?? panic("Expected a renewed upload");
    const { audited, outcome } = await runOnce({
      deleteObject: async (key) => {
        if (key.endsWith(renewedId)) {
          await testDb
            .update(fileComparisonUploads)
            .set({ expiresAt: new Date(Date.now() + 60_000) })
            .where(eq(fileComparisonUploads.id, renewedId));
        }
        return Result.ok(undefined);
      },
    });
    expect(outcome).toEqual(Result.ok(undefined));
    expect(audited).toEqual([{ counts: { sweptUploads: 2 } }]);
    expect(await remainingIds()).toEqual([renewedId]);
    expect(analytics.exceptions()).toHaveLength(0);
  });

  test("keeps an active comparison claim and sweeps it after the lease expires", async () => {
    const claimedId = uploadIds.at(0) ?? panic("Expected a claimed upload");
    await testDb
      .update(fileComparisonUploads)
      .set({
        claimId: Bun.randomUUIDv7(),
        claimExpiresAt: dbClock.fromNow(60_000),
        status: "processing",
      })
      .where(eq(fileComparisonUploads.id, claimedId));

    expect((await runOnce({})).audited).toEqual([
      { counts: { sweptUploads: 2 } },
    ]);
    expect(await remainingIds()).toEqual([claimedId]);

    await testDb
      .update(fileComparisonUploads)
      .set({ claimExpiresAt: dbClock.ago(60_000) })
      .where(eq(fileComparisonUploads.id, claimedId));
    expect((await runOnce({})).audited).toEqual([
      { counts: { sweptUploads: 1 } },
    ]);
    expect(await remainingIds()).toEqual([]);
  });

  test("each run sweeps one page, records it and asks for the next", async () => {
    const claimedAt = DueSlot.of(await sweepJob()).claimedAtDate();
    const onePage = [{ counts: { sweptUploads: 1 } }];

    const first = await runOnce({ pageSize: 1 });
    expect(await remainingIds()).toHaveLength(2);
    expect(first.audited).toEqual(onePage);
    // Due at once, so the runner goes on in the same sweep.
    expect(first.continuations).toEqual([claimedAt]);

    const second = await runOnce({ pageSize: 1 });
    expect(await remainingIds()).toHaveLength(1);
    expect(second.audited).toEqual(onePage);
    expect(second.continuations).toEqual([claimedAt]);

    const last = await runOnce({ pageSize: 1 });
    expect(await remainingIds()).toEqual([]);
    expect(last.audited).toEqual(onePage);
    expect(last.continuations).toEqual([]);
  });

  test("an upload that cannot be deleted keeps no other waiting", async () => {
    const refusedKeys: string[] = [];
    const refuseFirst: DeleteStagedObject = async (key) => {
      if (refusedKeys.length === 0) {
        refusedKeys.push(key);
      }
      if (refusedKeys.includes(key)) {
        throw new TypeError("storage unavailable");
      }
      return await Promise.resolve(Result.ok(undefined));
    };
    const oneRow = { deleteObject: refuseFirst, pageSize: 1 };

    const first = await runOnce(oneRow);
    // The failed page keeps the continuation of its lap.
    expect(first.outcome).toMatchObject({
      status: "error",
      error: { nextRun: "continuation" },
    });
    expect(first.continuations).toHaveLength(1);
    expect(await remainingIds()).toHaveLength(3);

    expect((await runOnce(oneRow)).outcome).toEqual(Result.ok(undefined));
    expect((await runOnce(oneRow)).continuations).toEqual([]);
    const [refusedId, ...others] = await remainingIds();
    expect(others).toEqual([]);
    expect(refusedKeys.at(0)?.endsWith(refusedId ?? "none")).toBe(true);

    // The lap is complete, so the next run meets the refused upload again.
    expect((await runOnce({ pageSize: 1 })).audited).toEqual([
      { counts: { sweptUploads: 1 } },
    ]);
    expect(await remainingIds()).toEqual([]);
  });

  test.each(["healthy", "partial"] as const)(
    "%s sweep propagates audit failure without replacing the first cause",
    async (mode) => {
      const auditCause = new TypeError("Audit insert failed");
      const failedId = uploadIds.at(0) ?? panic("Expected an upload");
      const { outcome } = await runOnce(
        {
          rootSafeDb: safeDb,
          deleteObject: async (key) => {
            if (mode === "partial" && key.endsWith(failedId)) {
              throw new TypeError("Object failed");
            }
            return await Promise.resolve(Result.ok(undefined));
          },
        },
        asTestRaw<SchedulerDb>({
          insert: () => ({
            values: async () => await Promise.reject(auditCause),
          }),
        }),
      );
      if (!outcome || Result.isOk(outcome)) {
        panic("Expected task failure");
      }
      if (mode === "healthy") {
        expect(outcome.error.cause).toBe(auditCause);
      } else {
        expect(outcome.error.cause).toBeInstanceOf(FileComparisonSweepError);
      }
      expect(
        logs.records.filter(
          ({ message }) => message === "file_comparison.sweep_audit_failed",
        ),
      ).toHaveLength(mode === "partial" ? 1 : 0);
    },
  );
});
