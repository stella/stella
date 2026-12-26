/**
 * Drafts of law change proposals, each taken by a worker of its own. The job
 * row in `agent_skill_law_jobs` owns the work, its tries and its lease; a
 * message only names a signal, so a lost or doubled one changes nothing. The
 * watch rings the due rows again every minute.
 */
import { Result } from "better-result";
import { asc, min, sql } from "drizzle-orm";

import { agentSkillLawJobs as jobs } from "@/api/db/schema";
import { runSkillLawDraft } from "@/api/lib/agent-skills/law-proposals";
import {
  dropUnwantedDrafts,
  startableDraft,
} from "@/api/lib/agent-skills/law-suggestions";
import type { SafeId } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { BullMqWorker, createLazyBullMqQueue } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import { requeueDeterministicJob } from "@/api/lib/bullmq-requeue";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { isRedisAccessDeniedError } from "@/api/lib/redis-error-classification";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

const LAW_SUGGESTION_QUEUE_NAME = "skill-law-suggestions";
const LAW_SUGGESTION_JOB_NAME = "draft-law-proposal";

/** Drafts one API process runs at a time; each is one bounded model call. */
const LAW_SUGGESTION_WORKER_CONCURRENCY = 4;

/** Organizations one watch rings, the longest waiting first. */
const RING_PAGE = 64;

const DRAFT_FAILED_SINK = failureSink({
  event: "skill_law_suggestion.failed",
  expected: [],
});

type LawSuggestionJobData = { signalId: SafeId<"signal"> };

const getLawSuggestionQueue = createLazyBullMqQueue<LawSuggestionJobData>({
  name: LAW_SUGGESTION_QUEUE_NAME,
  connectionOptions: { connectionTimeout: 2000, enableOfflineQueue: false },
  defaultJobOptions: {
    // The job row owns the tries; the queue delivers each ring once.
    attempts: 1,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
});

/** One deterministic message per signal: a ring still waiting is not doubled. */
const ringLawSuggestion = async (signalId: SafeId<"signal">): Promise<void> => {
  await requeueDeterministicJob({
    data: { signalId },
    jobId: createBullMqJobId(LAW_SUGGESTION_QUEUE_NAME, signalId),
    name: LAW_SUGGESTION_JOB_NAME,
    queue: getLawSuggestionQueue(),
  });
};

type RingDueLawSuggestionsOptions = {
  db: SchedulerDb;
  now: Date;
  ring?: typeof ringLawSuggestion;
};

/** What one watch's rings came to, and how many reached the queue. */
type RingDueLawSuggestionsResult =
  | { outcome: "rung"; rung: number }
  | { outcome: "waiting_for_queue_access"; rung: number; error: unknown };

/**
 * Rings the oldest due draft of each organization that may start one, and
 * says how many. An organization's next draft is rung only once a worker took
 * this one, so however many it has, one of them waits in the queue at a time.
 * A queue the store's access list refuses is refused for every draft, so the
 * first refusal ends the rings; the drafts stay due for the next watch.
 */
export const ringDueLawSuggestions = async ({
  db,
  now,
  ring = ringLawSuggestion,
}: RingDueLawSuggestionsOptions): Promise<RingDueLawSuggestionsResult> => {
  const due = await withAggregateTransaction(db, async (tx) => {
    await dropUnwantedDrafts(tx, "all");
    return await tx
      .select({
        signalId:
          sql`(array_agg(${jobs.signalId} ORDER BY ${jobs.runAt}, ${jobs.signalId}))[1]`.mapWith(
            jobs.signalId,
          ),
      })
      .from(jobs)
      .where(startableDraft(tx, now))
      .groupBy(jobs.organizationId)
      .orderBy(asc(min(jobs.runAt)), asc(jobs.organizationId))
      .limit(RING_PAGE);
  });
  for (const [rung, { signalId }] of due.entries()) {
    const sent = await Result.tryPromise({
      try: async () => await ring(signalId),
      catch: (error) => error,
    });
    if (sent.isOk()) {
      continue;
    }
    if (!isRedisAccessDeniedError(sent.error)) {
      throw sent.error;
    }
    return { outcome: "waiting_for_queue_access", rung, error: sent.error };
  }
  return { outcome: "rung", rung: due.length };
};

export const initLawSuggestionWorker = ({ db }: BullMqWorkerContext) => {
  const worker = new BullMqWorker<LawSuggestionJobData>(
    LAW_SUGGESTION_QUEUE_NAME,
    async ({ data: { signalId } }, _token, signal) => {
      const outcome = await runSkillLawDraft({
        db,
        signalId,
        signal,
        now: () => new Date(),
      });
      logger.info("skill_law_suggestion.settled", { outcome });
    },
    {
      errorLog: { event: "skill_law_suggestion.worker_error" },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency: LAW_SUGGESTION_WORKER_CONCURRENCY,
    },
  );
  // The job row owns the retry; a failed message is only observed.
  worker.on("failed", (_job, error) => {
    observeFailure(error, { sink: DRAFT_FAILED_SINK });
  });
  return {
    queues: [LAW_SUGGESTION_QUEUE_NAME] as const,
    close: async (): Promise<void> => {
      await worker.close();
    },
  };
};
