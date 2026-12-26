/**
 * Drafts of law change proposals, each taken by a worker of its own. The job
 * row in `agent_skill_law_jobs` owns the work, its tries and its lease; a
 * message only names a signal, so a lost or doubled one changes nothing. The
 * watch rings the due rows again every minute.
 */
import { Result } from "better-result";
import type { BackendFactory, RedisQueueBackend } from "bullmq";
import { asc, min, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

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
import { readCapped } from "@/api/lib/db/read-bounded";
import { connectionErrorFields } from "@/api/lib/errors/utils";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { isRedisGrantMissingError } from "@/api/lib/redis-error-classification";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

const LAW_SUGGESTION_QUEUE_NAME = "skill-law-suggestions";
const LAW_SUGGESTION_JOB_NAME = "draft-law-proposal";

/** Drafts one API process runs at a time; each is one bounded model call. */
const LAW_SUGGESTION_WORKER_CONCURRENCY = 4;

/** Organizations one watch rings, the longest waiting first. */
const RING_PAGE = 64;

/** How long a worker whose queue is not granted waits to say so again. */
const WORKER_REFUSAL_LOG_INTERVAL_MS = 24 * 60 * 60_000;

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
  /** Organizations this watch rings at most. */
  page?: number;
};

/**
 * What one watch's rings came to, and how many reached the queue. `beyondPage`
 * says whether organizations past this watch's page had a due draft too.
 */
type RingDueLawSuggestionsResult = {
  rung: number;
  beyondPage: "none" | "left_to_next_watch";
} & (
  { outcome: "rung" } | { outcome: "waiting_for_queue_access"; error: unknown }
);

/**
 * Rings the oldest due draft of each organization that may start one, and
 * says how many. An organization's next draft is rung only once a worker took
 * this one, so however many it has, one of them waits in the queue at a time.
 * Organizations past the page are left to the next watches: a draft a worker
 * took is no longer due, so the ones that waited behind it move up.
 * A queue the store's access list refuses is refused for every draft, so the
 * first refusal ends the rings; the drafts stay due for the next watch. Any
 * other error ends them too and is returned.
 */
export const ringDueLawSuggestions = async ({
  db,
  now,
  ring = ringLawSuggestion,
  page = RING_PAGE,
}: RingDueLawSuggestionsOptions): Promise<
  Result<RingDueLawSuggestionsResult, unknown>
> => {
  const due = await withAggregateTransaction(db, async (tx) => {
    await dropUnwantedDrafts(tx, "all");
    return await readCapped(
      tx
        .select({
          signalId:
            sql`(array_agg(${jobs.signalId} ORDER BY ${jobs.runAt}, ${jobs.signalId}))[1]`.mapWith(
              jobs.signalId,
            ),
        })
        .from(jobs)
        .where(startableDraft(tx, now))
        .groupBy(jobs.organizationId)
        .orderBy(asc(min(jobs.runAt)), asc(jobs.organizationId)),
      page,
    );
  });
  const { rows, beyondPage } =
    due.type === "partial"
      ? { rows: due.shown, beyondPage: "left_to_next_watch" as const }
      : { rows: due.rows, beyondPage: "none" as const };
  for (const [rung, { signalId }] of rows.entries()) {
    const sent = await Result.tryPromise({
      try: async () => await ring(signalId),
      catch: (error) => error,
    });
    if (sent.isOk()) {
      continue;
    }
    if (!isRedisGrantMissingError(sent.error)) {
      return Result.err(sent.error);
    }
    return Result.ok({
      outcome: "waiting_for_queue_access",
      rung,
      beyondPage,
      error: sent.error,
    });
  }
  return Result.ok({ outcome: "rung", rung: rows.length, beyondPage });
};

/**
 * Claims the worker's errors for a missing grant: only a new grant ends them,
 * so they are logged once and again after a day. Every other error, a refused
 * login included, stays with the shared worker log.
 */
const createMissingGrantClaim = () => {
  let loggedAtMs: number | null = null;
  return (error: Error): boolean => {
    if (!isRedisGrantMissingError(error)) {
      return false;
    }
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    if (
      loggedAtMs === null ||
      nowMs - loggedAtMs >= WORKER_REFUSAL_LOG_INTERVAL_MS
    ) {
      loggedAtMs = nowMs;
      logger.error("skill_law_suggestion.worker_waiting_for_queue_access", {
        ...connectionErrorFields(error),
      });
    }
    return true;
  };
};

export const initLawSuggestionWorker = (
  { db }: BullMqWorkerContext,
  backendFactory?: BackendFactory<RedisQueueBackend>,
) => {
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
      errorLog: {
        event: "skill_law_suggestion.worker_error",
        claim: createMissingGrantClaim(),
      },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency: LAW_SUGGESTION_WORKER_CONCURRENCY,
    },
    backendFactory,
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
