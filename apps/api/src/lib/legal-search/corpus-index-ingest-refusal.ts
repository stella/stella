import { panic, Result } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { sleep } from "@stll/concurrency/sleep";

import type { CorpusIndexError } from "@/api/lib/legal-search/corpus-index-client";
import { isRecord } from "@/api/lib/type-guards";

/**
 * What the pinned engine (Quickwit at 5f83b0bf, ingest v2) answers when its
 * router gives up without persisting anything: no shard could take the
 * request, either because none is open or because every open shard's rate
 * limiter refused its bytes (`quickwit-ingest/src/error.rs`,
 * `IngestServiceError::Unavailable("no shards available")`). The refusal
 * suite (`corpus-index-ingest-refusal.contract.test.ts`) binds this text to
 * the engine, so an image that changes it fails CI instead of drifting.
 */
export const CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE =
  "ingest service is unavailable (no shards available)";

/**
 * The ingester's persist timeout (`ingest_v2/ingester.rs`). A refusal
 * answered sooner cannot have followed a persist attempt that timed out and
 * may have written, so only such an answer reads as "nothing persisted".
 */
export const CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS = 6000;

/** Why the engine turned an ingest away before persisting any of it. */
export const CORPUS_INDEX_INGEST_REFUSAL_REASONS = {
  /** 503 with `CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE`. */
  noShardsAvailable: "no_shards_available",
  /** 429: WAL full, shard rate limited, or router load shedding. */
  rateLimited: "rate_limited",
} as const;

export type CorpusIndexIngestRefusalReason =
  (typeof CORPUS_INDEX_INGEST_REFUSAL_REASONS)[keyof typeof CORPUS_INDEX_INGEST_REFUSAL_REASONS];

const REFUSAL_REASON_BY_STATUS = {
  503: CORPUS_INDEX_INGEST_REFUSAL_REASONS.noShardsAvailable,
  429: CORPUS_INDEX_INGEST_REFUSAL_REASONS.rateLimited,
} as const satisfies Record<number, CorpusIndexIngestRefusalReason>;

type RefusalStatus = keyof typeof REFUSAL_REASON_BY_STATUS;

/**
 * What one ingest exchange, or one append attempt of several, did.
 *
 * - `committed`: the engine returned the exact receipt for every document.
 * - `refused`: the engine answered that it persisted nothing
 *   (`classifyCorpusIndexIngestAnswer`); the same bytes may be sent again.
 * - `failed`: everything else. The error's `rejection` says whether anything
 *   may have been written: a definite rejection, an unreadable receipt, or an
 *   unknown outcome (a timeout, a reset connection, a gateway answer).
 *
 * `refusals` counts the refused answers the attempt received before it ended.
 */
export type CorpusIndexIngestOutcome =
  | { type: "committed"; refusals: number }
  | {
      type: "refused";
      reason: CorpusIndexIngestRefusalReason;
      status: RefusalStatus;
      message: string;
      refusals: number;
    }
  | { type: "failed"; error: CorpusIndexError; refusals: number };

/** A non-2xx ingest answer as the client read it. */
export type CorpusIndexIngestAnswer = {
  status: number;
  /** The body text, or null when it could not be read. */
  body: string | null;
  /** From sending the request to reading the answer's body. */
  elapsedMs: number;
};

/**
 * How a non-2xx answer reads: a refusal that persisted nothing, or an answer
 * the caller reports as the error it is.
 */
export type CorpusIndexIngestAnswerClass =
  | {
      type: "refused";
      reason: CorpusIndexIngestRefusalReason;
      status: RefusalStatus;
    }
  | { type: "other" };

const OTHER: CorpusIndexIngestAnswerClass = { type: "other" };

const bodyMessage = (body: string | null): string | null => {
  if (body === null) {
    return null;
  }
  const parsed = Result.try((): unknown => JSON.parse(body));
  if (parsed.isErr() || !isRecord(parsed.value)) {
    return null;
  }
  const message = parsed.value["message"];
  return typeof message === "string" ? message : null;
};

/**
 * One owner of "the engine refused this ingest before persisting it". The
 * text alone does not prove it: a persist that timed out and then failed over
 * reports the same reason, so a refusal also has to come back inside the
 * engine's persist timeout. A 503 with any other body may be a gateway in
 * front of the engine and stays an unknown outcome.
 */
export const classifyCorpusIndexIngestAnswer = ({
  status,
  body,
  elapsedMs,
}: CorpusIndexIngestAnswer): CorpusIndexIngestAnswerClass => {
  if (
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0 ||
    elapsedMs >= CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS
  ) {
    return OTHER;
  }
  switch (status) {
    case 503:
      return bodyMessage(body) === CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE
        ? {
            type: "refused",
            reason: REFUSAL_REASON_BY_STATUS[503],
            status: 503,
          }
        : OTHER;
    case 429:
      return {
        type: "refused",
        reason: REFUSAL_REASON_BY_STATUS[429],
        status: 429,
      };
    default:
      return OTHER;
  }
};

/** Time and randomness the refusal retry reads, passed in. */
export type CorpusIndexIngestSchedule = {
  /** Monotonic milliseconds. */
  nowMs: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  /** Uniform in [0, 1). */
  random: () => number;
};

/** The process's monotonic clock, timers and randomness. */
export const SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE: CorpusIndexIngestSchedule = {
  nowMs: () => performance.now(),
  sleep: async (milliseconds) => {
    await sleep(milliseconds);
  },
  random: () => Math.random(),
};

/**
 * How long refusals may hold one append attempt, from its first send. It
 * comes out of the attempt's upload allowance
 * (`CORPUS_INDEX_INGEST_UPLOAD_BUDGET_MS`, 60 s), so the attempt as a whole
 * still ends inside the budget its lease and its unknown-outcome barrier are
 * counted from, and the last send keeps the commit window plus at least
 * half the upload allowance.
 */
export const CORPUS_INDEX_INGEST_REFUSAL_RETRY_BUDGET_MS = 30_000;
/**
 * First wait after a refusal. At the engine's default refill of 5 MiB/s per
 * shard, one 8 MiB request needs about 1.6 s of refill.
 */
export const CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_BASE_MS = 1000;
export const CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_CAP_MS = 8000;
/** Equal jitter: each wait is half to all of its exponential step. */
const REFUSAL_BACKOFF_JITTER_MIN_FACTOR = 0.5;

/** The wait after the `refusals`-th refusal of one attempt (1-based). */
export const corpusIndexIngestRefusalBackoffMs = (
  refusals: number,
  random: number,
): number =>
  backoffDelay(refusals - 1, {
    baseMs: CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_BASE_MS,
    maxMs: CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_CAP_MS,
    jitter: {
      type: "multiplicative",
      random,
      minFactor: REFUSAL_BACKOFF_JITTER_MIN_FACTOR,
      maxFactor: 1,
    },
  });

type SendRetryingRefusalsOptions = {
  /** Sends the request once with the given timeout. */
  send: (timeoutMs: number) => Promise<CorpusIndexIngestOutcome>;
  schedule: CorpusIndexIngestSchedule;
  /** The whole attempt's budget from its first send. */
  budgetMs: number;
};

/**
 * Send one ingest, sending it again after each refusal with bounded,
 * jittered exponential backoff. Each send's timeout is what the attempt's
 * budget has left, so the attempt never outlasts the budget its caller
 * fenced. A refusal the retry budget cannot wait out ends the attempt as
 * `refused`: still nothing persisted. Any other answer ends it at once.
 */
export const sendCorpusIndexIngestRetryingRefusals = async ({
  send,
  schedule,
  budgetMs,
}: SendRetryingRefusalsOptions): Promise<CorpusIndexIngestOutcome> => {
  if (budgetMs <= CORPUS_INDEX_INGEST_REFUSAL_RETRY_BUDGET_MS) {
    return panic(
      `Corpus index ingest budget ${budgetMs} ms leaves nothing beside the refusal retry budget`,
    );
  }
  const startedAtMs = schedule.nowMs();
  const sendFrom = async (
    refusals: number,
  ): Promise<CorpusIndexIngestOutcome> => {
    const outcome = await send(budgetMs - (schedule.nowMs() - startedAtMs));
    switch (outcome.type) {
      case "committed":
      case "failed":
        return { ...outcome, refusals: refusals + outcome.refusals };
      case "refused": {
        const refused = refusals + outcome.refusals;
        const waitMs = corpusIndexIngestRefusalBackoffMs(
          refused,
          schedule.random(),
        );
        if (
          schedule.nowMs() - startedAtMs + waitMs >
          CORPUS_INDEX_INGEST_REFUSAL_RETRY_BUDGET_MS
        ) {
          return { ...outcome, refusals: refused };
        }
        await schedule.sleep(waitMs);
        return await sendFrom(refused);
      }
      default:
        outcome satisfies never;
        return panic(`Unhandled ingest outcome: ${String(outcome)}`);
    }
  };
  return await sendFrom(0);
};
