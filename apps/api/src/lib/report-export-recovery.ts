/**
 * Recovery janitor for report exports orphaned by a hard worker death.
 *
 * Job-level failures self-heal via the worker `failed` event + the in-job
 * catch. A `kill -9` / OOM emits no `failed` event, and BullMQ's own stalled
 * recovery re-delivers the job — but the queue's idempotency guard (only
 * `queued` rows run) makes that re-delivery a no-op, so the row would sit
 * `running` forever. A scheduled sweep closes that gap.
 *
 * The two states age at different rates, and neither is decided by age alone.
 *
 * A `running` row is set once, at the start of a fill that legitimately runs
 * for a long time: a large view draws a metered AI draft per contract and
 * nothing heartbeats the row, so its `updated_at` says when the work started,
 * not whether it is still going. Age therefore only nominates a candidate; the
 * queue settles it. A job still `active` is a worker mid-fill and the row is
 * left alone. Only a job the queue no longer has, or one it has already
 * finished, proves the row outlived its worker.
 *
 * A `queued` row is still processable — its job persists in the queue across
 * restarts, and the reconciler hands it back whenever no job owns it — so
 * failing it on the short threshold would kill a backlogged-but-alive export.
 * A queued row still sitting after a day has outlived every requeue the
 * reconciler could give it; a day of silence is the conservative proxy, far
 * beyond any real backlog at the worker's concurrency.
 *
 * Owner-level, cross-workspace DB access lives here (a narrow lib helper) so the
 * report handler slice never imports the RLS-exempt root db directly, mirroring
 * the workflow orphan reconciler.
 */

import { Result, TaggedError } from "better-result";
import { and, asc, eq, inArray, lt } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { DAY_IN_MS } from "@stll/time";

import type { ReportExportStatus } from "@/api/db/schema";
import { reportExports } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import type { TimestampIdCursor } from "@/api/lib/db-pagination";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { logger } from "@/api/lib/observability/logger";
import { brandPersistedReportExportId } from "@/api/lib/safe-id-boundaries";
import { walkDueRows } from "@/api/lib/scheduler/due-row-walk";
import type { DueRowWalkContext } from "@/api/lib/scheduler/due-row-walk";
import { withTimeout } from "@/api/lib/with-timeout";

/** A `running` row this old lost its worker to a hard death. */
const STUCK_RUNNING_MS = 30 * 60 * 1000;
/** A `queued` row this old lost its job to queue data loss; anything younger
 *  may simply be backlogged and must be left for the worker.
 *  Fixed-duration threshold, not calendar math — `addDays` would make the
 *  threshold drift across a DST transition. */
const STUCK_QUEUED_MS = DAY_IN_MS;
const STUCK_EXPORT_ERROR =
  "Report export did not complete in time and was marked failed. Please try again.";

/**
 * Rows the janitor inspects per tick. A `running` export past its cutoff is an
 * exceptional population, and each one costs a queue lookup, so the sweep
 * takes a bounded batch and starts the next tick behind it: a live fill stays
 * a candidate and must not keep the rows behind it waiting.
 */
const STUCK_RUNNING_SCAN_MAX = 25;

const updatedCursor = createTimestampIdCursorCodec({
  column: reportExports.updatedAt,
  brandId: brandPersistedReportExportId,
});

type RunningCandidatesOptions = {
  after: TimestampIdCursor<SafeId<"reportExport">> | null;
  cutoff: Date;
};

const readRunningCandidates = async (
  db: DueRowWalkContext["db"],
  { after, cutoff }: RunningCandidatesOptions,
) =>
  await readCursorPage(
    db
      .select({
        id: reportExports.id,
        updatedAt: updatedCursor.cursorValue.as("updated_at_cursor"),
        workspaceId: reportExports.workspaceId,
      })
      .from(reportExports)
      .where(
        and(
          eq(reportExports.status, "running"),
          // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
          lt(reportExports.updatedAt, cutoff),
          after === null
            ? undefined
            : updatedCursor.keysetAfter({
                cursor: after,
                idColumn: reportExports.id,
                direction: "ascending",
              }),
        ),
      )
      .orderBy(asc(reportExports.updatedAt), asc(reportExports.id)),
    {
      limit: STUCK_RUNNING_SCAN_MAX,
      cursorForItem: ({ id, updatedAt }) => updatedCursor.encode(updatedAt, id),
    },
  );

type RunningCandidate = Awaited<
  ReturnType<typeof readRunningCandidates>
>["items"][number];

/** Deadline on one queue command, matching the bound the handoffs use: an
 *  unanswered lookup must not hold the whole tick. */
const QUEUE_OPERATION_TIMEOUT_MS = 2000;

/**
 * Whether an export row is old enough to be *considered* abandoned. Pure so
 * the per-status staleness thresholds are unit-testable;
 * {@link recoverStuckReportExports} mirrors this in SQL. For `running` rows it
 * is a nomination, not a verdict: age alone cannot tell a dead worker from a
 * long fill, so the queue decides those.
 */
export const isStuckReportExport = (
  row: { status: ReportExportStatus; updatedAt: Date },
  now: Date,
): boolean => {
  const age = now.getTime() - row.updatedAt.getTime();
  if (row.status === "running") {
    return age > STUCK_RUNNING_MS;
  }
  if (row.status === "queued") {
    return age > STUCK_QUEUED_MS;
  }
  return false;
};

/** The queue surface the janitor needs to tell a live fill from a dead one,
 *  structural so a test can pass a plain fake. */
export type StuckExportJobQueue = {
  getJob: (
    jobId: string,
  ) => Promise<{ getState: () => Promise<string> } | null | undefined>;
};

type RecoverStuckReportExportsOptions = {
  context: DueRowWalkContext;
  now?: Date;
  queue: StuckExportJobQueue;
};

type RecoverStuckReportExportsResult = {
  failed: number;
  recovered: number;
};

export class ReportExportInspectionError extends TaggedError(
  "ReportExportInspectionError",
)<{
  cause: unknown;
  message: string;
  summary: RecoverStuckReportExportsResult;
}> {}

/** BullMQ states a job is finished in. Anything else is work in progress. */
const TERMINAL_JOB_STATES = new Set(["completed", "failed"]);

/**
 * Whether the queue has stopped driving this export.
 *
 * Only a job that is absent, or one the queue has already finished, proves the
 * row outlived its worker. A lookup that errors or never answers proves
 * nothing, so the row is left for the next tick and the inspection failure
 * propagates: failing a healthy export and emailing its requester is far
 * worse than recovering it five minutes later.
 */
const hasLostItsJob = async (
  queue: StuckExportJobQueue,
  jobId: string,
): Promise<Result<boolean, unknown>> => {
  const inspected = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () => {
          const job = await queue.getJob(jobId);
          return job === null || job === undefined
            ? null
            : await job.getState();
        },
        {
          label: "report-export-janitor.get-job",
          timeoutMs: QUEUE_OPERATION_TIMEOUT_MS,
        },
      ),
    catch: (cause) => cause,
  });
  if (Result.isError(inspected)) {
    return inspected;
  }
  return Result.ok(
    inspected.value === null || TERMINAL_JOB_STATES.has(inspected.value),
  );
};

const failExports = async (
  db: DueRowWalkContext["db"],
  abandoned: SQL | undefined,
): Promise<number> => {
  // audit: skip — janitor bookkeeping on already-audited export rows; flips
  // abandoned exports to failed so the status endpoint can surface them
  // instead of polling a stuck row forever.
  const failed = await db
    .update(reportExports)
    .set({ status: "failed", error: STUCK_EXPORT_ERROR })
    .where(abandoned)
    .returning({ id: reportExports.id });
  return failed.length;
};

/**
 * Janitor: mark every abandoned export failed. Runs cross-workspace on the
 * scheduler's owner connection (RLS-exempt internal infrastructure, like the
 * workflow orphan reconciler). Idempotent and safe to call repeatedly. Returns how many rows
 * it recovered, or a typed partial failure retaining that count.
 */
export const recoverStuckReportExports = async ({
  context,
  now = new Date(),
  queue,
}: RecoverStuckReportExportsOptions): Promise<
  Result<RecoverStuckReportExportsResult, ReportExportInspectionError>
> => {
  const { db } = context;
  const runningCutoff = new Date(now.getTime() - STUCK_RUNNING_MS);
  const queuedCutoff = new Date(now.getTime() - STUCK_QUEUED_MS);

  const recoveredQueued = await failExports(
    db,
    and(
      eq(reportExports.status, "queued"),
      // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
      lt(reportExports.updatedAt, queuedCutoff),
    ),
  );

  let recoveredRunning = 0;
  const failures: unknown[] = [];
  const settleCandidates = async (candidates: RunningCandidate[]) => {
    const verdicts = await Promise.all(
      candidates.map(async (row) => ({
        row,
        verdict: await hasLostItsJob(
          queue,
          createBullMqJobId(row.workspaceId, row.id),
        ),
      })),
    );
    const abandoned: RunningCandidate["id"][] = [];
    for (const { row, verdict } of verdicts) {
      if (Result.isError(verdict)) {
        failures.push(verdict.error);
        // The scheduler runner captures the aggregate failure once per tick.
        logger.warn("report_export.inspection_failed", {
          exportId: row.id,
          stage: "inspect",
          workspaceId: row.workspaceId,
        });
        continue;
      }
      if (verdict.value) {
        abandoned.push(row.id);
      }
    }
    if (abandoned.length === 0) {
      return;
    }
    // Still guarded on `running`: the queue lookups above are the window in
    // which the worker can finish and write its own terminal state.
    const recovered = await failExports(
      db,
      and(
        inArray(reportExports.id, abandoned),
        eq(reportExports.status, "running"),
      ),
    );
    recoveredRunning += recovered;
  };
  await walkDueRows({
    context,
    decodeCursor: updatedCursor.decode,
    readPage: async (after) =>
      await readRunningCandidates(db, { after, cutoff: runningCutoff }),
    maxPages: 1,
    work: settleCandidates,
  });

  const summary = {
    failed: failures.length,
    recovered: recoveredQueued + recoveredRunning,
  };
  if (failures.length > 0) {
    return Result.err(
      new ReportExportInspectionError({
        cause: failures.at(0),
        message: "Inspecting report export ownership did not complete",
        summary,
      }),
    );
  }
  return Result.ok(summary);
};
