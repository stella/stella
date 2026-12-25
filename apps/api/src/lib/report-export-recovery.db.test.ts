/**
 * The janitor's `running` branch cannot decide on age alone. The worker sets
 * `running` once and never heartbeats, so a large export that legitimately
 * takes hours looks exactly like one whose worker died half an hour ago. What
 * is asserted here is that the queue, not the clock, settles it: a row whose
 * job is still active survives its cutoff, and only a row the queue has no job
 * for is failed. Driven against a real (PGlite) database with a stubbed queue.
 */

import { panic, Result } from "better-result";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { reportExports, schedulerJobs } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { recoverStuckReportExports } from "@/api/lib/report-export-recovery";
import type { StuckExportJobQueue } from "@/api/lib/report-export-recovery";
import type { DueRowWalkContext } from "@/api/lib/scheduler/due-row-walk";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { ViewLayout } from "@/api/lib/views-schema";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const { testDb, ids } = await getRlsFixture();

const JOB_ID = "test.reportExports.recovery";
const clock = createTestClock();
const HOUR_IN_MS = 60 * 60 * 1000;

const LAYOUT: ViewLayout = {
  type: "table",
  version: 1,
  calculations: [],
  columnOrder: [],
  columnPinning: [],
  filters: [],
  hiddenProperties: [],
  sorts: [],
};

/** A job the queue reports in the given state; `null` means the queue has no
 *  record of it at all. */
const queueHolding = (
  jobs: ReadonlyMap<string, string | null>,
): StuckExportJobQueue => ({
  getJob: async (jobId: string) => {
    const state = jobs.get(jobId);
    if (state === undefined || state === null) {
      return undefined;
    }
    return { getState: async () => state };
  },
});

/** `updated_at` is `$onUpdate`-managed, so the age has to be written in a
 *  second statement that sets it explicitly. */
const seedRunningExport = async (
  updatedAt: Date,
): Promise<SafeId<"reportExport">> => {
  const exportId = createSafeId<"reportExport">();
  await testDb.insert(reportExports).values({
    id: exportId,
    workspaceId: ids.wsA1,
    requestedBy: ids.userA1,
    templateRef: { type: "builtin", key: "due-diligence" },
    layout: LAYOUT,
    mode: "download",
    format: "docx",
    aiNarrative: true,
    status: "running",
  });
  await testDb
    .update(reportExports)
    .set({ updatedAt })
    .where(eq(reportExports.id, exportId));
  return exportId;
};

const statusOf = async (exportId: SafeId<"reportExport">) => {
  const [row] = await testDb
    .select({ error: reportExports.error, status: reportExports.status })
    .from(reportExports)
    .where(eq(reportExports.id, exportId));
  return row;
};

const recover = async (queue: StuckExportJobQueue) => {
  const outcome = await recoverStuckReportExports({
    context: asTestRaw<DueRowWalkContext>({
      db: testDb,
      payload: null,
      signal: new AbortController().signal,
    }),
    queue,
  });
  if (Result.isError(outcome)) {
    throw outcome.error;
  }
  expect(outcome.value.failed).toBe(0);
  return outcome.value.recovered;
};

describe("stuck report export recovery", () => {
  beforeEach(async () => {
    await testDb.delete(reportExports);
  });

  afterAll(async () => {
    await releaseRlsFixture();
  });

  test("leaves a long-running export alone while its job is active", async () => {
    const exportId = await seedRunningExport(new Date(Date.now() - HOUR_IN_MS));

    const recovered = await recover(
      queueHolding(
        new Map([[createBullMqJobId(ids.wsA1, exportId), "active"]]),
      ),
    );

    expect(recovered).toBe(0);
    // A 500-row export draws a metered draft per contract; the row's age says
    // when the fill started, not that it stopped.
    expect((await statusOf(exportId))?.status).toBe("running");
  });

  test("live fills past the cutoff keep no abandoned export waiting", async () => {
    const now = clock.now();
    const live: SafeId<"reportExport">[] = [];
    for (let index = 0; index < 25; index += 1) {
      live.push(
        await seedRunningExport(new Date(now - 2 * HOUR_IN_MS + index)),
      );
    }
    const abandoned = await seedRunningExport(new Date(now - HOUR_IN_MS));
    const queue = queueHolding(
      new Map(live.map((id) => [createBullMqJobId(ids.wsA1, id), "active"])),
    );
    const nextRunAt = new Date(now);
    await testDb.insert(schedulerJobs).values(
      createLeasedSchedulerJobFixture({
        id: JOB_ID,
        task: "reportExports.reconcileQueued",
        nextRunAt,
      }),
    );
    const continuations: Date[] = [];
    const run = async () => {
      const [job] = await testDb
        .select()
        .from(schedulerJobs)
        .where(eq(schedulerJobs.id, JOB_ID));
      if (job === undefined) {
        return panic("The recovery job row is missing");
      }
      return await recoverStuckReportExports({
        context: asTestRaw<DueRowWalkContext>({
          db: testDb,
          dueAt: DueSlot.of(job),
          job,
          payload: job.payload,
          runId: createSafeId<"schedulerJobRun">(),
          scheduleContinuation: (at: Date) => {
            continuations.push(at);
          },
          signal: new AbortController().signal,
        }),
        queue,
      });
    };

    try {
      expect(await run()).toEqual(Result.ok({ failed: 0, recovered: 0 }));
      expect(continuations).toEqual([nextRunAt]);
      expect(await run()).toEqual(Result.ok({ failed: 0, recovered: 1 }));
      expect(continuations).toHaveLength(1);
      expect((await statusOf(abandoned))?.status).toBe("failed");
    } finally {
      await testDb.delete(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID));
    }
  });

  test("fails an export past its cutoff that the queue has no job for", async () => {
    const exportId = await seedRunningExport(new Date(Date.now() - HOUR_IN_MS));

    const recovered = await recover(queueHolding(new Map()));

    expect(recovered).toBe(1);
    const row = await statusOf(exportId);
    expect(row?.status).toBe("failed");
    expect(row?.error).toContain("Please try again");
  });

  test("fails an export whose job the queue has already finished", async () => {
    const exportId = await seedRunningExport(new Date(Date.now() - HOUR_IN_MS));

    const recovered = await recover(
      queueHolding(
        new Map([[createBullMqJobId(ids.wsA1, exportId), "completed"]]),
      ),
    );

    expect(recovered).toBe(1);
    expect((await statusOf(exportId))?.status).toBe("failed");
  });

  test("leaves an export inside its cutoff alone whatever the queue says", async () => {
    const exportId = await seedRunningExport(new Date());

    const recovered = await recover(queueHolding(new Map()));

    expect(recovered).toBe(0);
    expect((await statusOf(exportId))?.status).toBe("running");
  });
});
