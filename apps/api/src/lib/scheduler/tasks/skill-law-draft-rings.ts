import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import { schedulerJobs } from "@/api/db/schema";
import { ringDueLawSuggestions } from "@/api/lib/agent-skills/law-suggestion-queue";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  schedulerFailureCause,
  type SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

/** The job payload field that holds when a lasting refusal was last reported. */
const REFUSAL_KEY = "draftQueueRefusal";
const refusalSchema = v.object({
  reportedAt: v.pipe(v.string(), v.isoTimestamp()),
});

/** A refusal that lasts is reported again after this long. */
const REFUSAL_REPORT_INTERVAL_MS = 24 * 60 * 60_000;

const QUEUE_REFUSED_SINK = failureSink({
  event: "scheduler.skill_law_draft_queue_refused",
  expected: [],
});

type RingContext = Pick<
  SchedulerTaskContext,
  "db" | "job" | "logger" | "runId"
> & {
  now: Date;
  ring?: Parameters<typeof ringDueLawSuggestions>[0]["ring"];
};

/** The job row holds the state, so every instance and release reads the same. */
const storeRefusal = async (
  { db, job, runId }: RingContext,
  refusal: v.InferOutput<typeof refusalSchema> | null,
) => {
  const leaseToken =
    job.lockedBy ?? panic("The law watch requires a scheduler lease");
  await withAggregateTransaction(db, async (tx) => {
    const stored = await tx
      .update(schedulerJobs)
      .set({ payload: { ...job.payload, [REFUSAL_KEY]: refusal } })
      .where(
        and(
          eq(schedulerJobs.id, job.id),
          eq(schedulerJobs.lockedBy, leaseToken),
        ),
      )
      .returning({ id: schedulerJobs.id });
    await recordSystemAudit(tx, "system:skill-law-queue-access", {
      subject: runId,
      counts: { storedStates: stored.length },
    });
  });
};

/**
 * Rings the waiting drafts. A queue the store's access list refuses leaves
 * them due and the run done: only a new grant changes it, so it is reported
 * when it starts and once a day while it lasts, not by every run. Any other
 * error fails the run.
 */
export const ringWaitingLawDrafts = async (
  context: RingContext,
): Promise<Result<void, SchedulerTaskFailure>> => {
  const { db, job, logger, now, ring } = context;
  const stored = v.safeParse(refusalSchema, job.payload?.[REFUSAL_KEY]);
  const reportedAt = stored.success
    ? Temporal.Instant.from(stored.output.reportedAt).epochMilliseconds
    : null;
  const rings = await ringDueLawSuggestions({
    db,
    now,
    ...(ring === undefined ? {} : { ring }),
  });
  if (rings.isErr()) {
    return Result.err(
      new SchedulerTaskFailure({
        message: "Waiting law drafts could not be rung",
        cause: schedulerFailureCause(rings.error),
      }),
    );
  }
  const result = rings.value;
  logger.info("scheduler.skill_law_drafts_rung", {
    outcome: result.outcome,
    rung: result.rung,
    beyondPage: result.beyondPage,
  });
  if (result.outcome === "waiting_for_queue_access") {
    if (
      reportedAt === null ||
      now.getTime() - reportedAt >= REFUSAL_REPORT_INTERVAL_MS
    ) {
      await storeRefusal(context, { reportedAt: now.toISOString() });
      observeFailure(result.error, { sink: QUEUE_REFUSED_SINK });
    }
    return Result.ok();
  }
  // Without a due draft the run did not ask the queue anything.
  if (reportedAt !== null && result.rung > 0) {
    logger.info("scheduler.skill_law_draft_queue_available", {
      rung: result.rung,
    });
    await storeRefusal(context, null);
  }
  return Result.ok();
};
