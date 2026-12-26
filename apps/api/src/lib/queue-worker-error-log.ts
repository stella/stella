import { DAY_IN_MS, Temporal } from "@stll/time";

import { connectionErrorFields } from "@/api/lib/errors/utils";
import { failureSink } from "@/api/lib/observability/failure";
import { observeShadow } from "@/api/lib/observability/failure-shadow";
import { logger } from "@/api/lib/observability/logger";
import {
  isRecoverableRedisPollError,
  isRedisGrantMissingError,
  isTransientRedisConnectionError,
  isTransientRedisReplyReason,
  REDIS_REPLY_BACKOFF_MAX_MS,
  redisReplyReasonOf,
} from "@/api/lib/redis-error-classification";

// The release baseline groups by sink, class and code. Redis uses the same
// code for access refusals and transient replies, so keep them distinct.
const workerAccess = failureSink({
  event: "queue.worker_access",
  expected: [],
});
const workerError = failureSink({ event: "queue.worker_error", expected: [] });

const logWorkerError = (
  event: string,
  attributes: Record<string, string>,
): void => {
  logger.error(event, attributes);
};

const reportWorkerError = (
  event: string,
  error: unknown,
  attributes: Record<string, string>,
): void => {
  observeShadow({
    error,
    channel: "log_error",
    sink:
      redisReplyReasonOf(error) === "redis_access_denied"
        ? workerAccess
        : workerError,
  });
  logWorkerError(event, attributes);
};

/**
 * A BullMQ worker's `error` event fires once per failed blocking poll, and a
 * Redis disruption fails every poll on every worker at once. Logging each
 * occurrence turns a transient into millions of identical lines that bury
 * every other record in the log group for exactly the window an operator
 * needs to read it, and make the error-rate metric report the retry rate
 * rather than the number of faults.
 *
 * Every error suppressed as a transient here is one the failure grader
 * already grades transient rather than a defect (`failure.ts`), so the tally,
 * not the occurrence, is the signal. Severity grades the episode by
 * how long it has lasted: reports inside the grace window below are WARN,
 * because a Redis instance being replaced fails every poll on every worker
 * until it comes back and then heals itself; an episode still reporting past
 * the grace is ERROR and crosses the error-rate signal as before. The tally
 * semantics are unchanged at either severity.
 */
const TRANSIENT_LOG_INTERVAL_MS = 60 * 1000;

/**
 * How long a transient episode may last before its reports count as errors.
 * A replacement has been observed taking three minutes of failed polls
 * including the reconnect, so the window covers it and such an episode stays
 * WARN end to end; anything still reporting beyond it is treated as an outage.
 * The price is that a genuine outage is graded ERROR this much after it starts.
 */
const TRANSIENT_GRACE_MS = 180 * 1000;

/**
 * The longest quiet spell that still belongs to the same episode of connection
 * failures or poll blips: those fail every poll while they last, so a worker
 * that stopped reporting for a whole interval was polling successfully again.
 */
const CONNECTION_EPISODE_GAP_MS = TRANSIENT_LOG_INTERVAL_MS;

/**
 * The same for error replies. A worker whose fetches keep meeting one retries
 * once per backoff window, so at the cap consecutive replies are a full window
 * apart plus the command's latency. Twice the cap keeps such a run one
 * episode, so it crosses the grace.
 */
const REPLY_EPISODE_GAP_MS = 2 * REDIS_REPLY_BACKOFF_MAX_MS;

const isTransientRedisConnectionFailure = (error: unknown): boolean =>
  isTransientRedisConnectionError(error) || isRecoverableRedisPollError(error);

type TallySeverity = (episodeAgeMs: number) => "warn" | "error";

const transientSeverity: TallySeverity = (episodeAgeMs) =>
  episodeAgeMs < TRANSIENT_GRACE_MS ? "warn" : "error";

// A refused ACL user does not heal on its own, so it is an error from the
// first line. It is still tallied: the worker retries it after every backoff
// window (`BullMqWorker`), and each retry is the same fault, not a new one.
const accessDeniedSeverity: TallySeverity = () => "error";

/**
 * One kind of repeated worker error, reported once per interval with the
 * count of occurrences since the previous line.
 */
const createEpisodeTally = (
  event: string,
  fields: Record<string, string>,
  severityFor: TallySeverity,
  episodeGapMs: number,
): ((error: unknown) => void) => {
  let suppressedSinceLastLog = 0;
  let lastLoggedAtMs = 0;
  let lastSuppressedAtMs = 0;
  let episodeStartedAtMs = 0;
  let pendingFlush: ReturnType<typeof setTimeout> | null = null;
  let lastSuppressedError: unknown = undefined;

  const report = (error: unknown, nowMs: number): void => {
    lastLoggedAtMs = nowMs;
    const occurrences = suppressedSinceLastLog;
    suppressedSinceLastLog = 0;
    // Measured to the last counted occurrence rather than to now, so the
    // trailing flush grades the failures it summarizes and not the interval it
    // waited out: an episode that healed inside the grace stays a WARN even
    // though its flush lands after the grace.
    const episodeAgeMs = lastSuppressedAtMs - episodeStartedAtMs;
    const attributes = {
      ...connectionErrorFields(error),
      ...fields,
      // Reported as "since the last line" rather than a running total so two
      // consecutive lines describe two disjoint intervals.
      occurrencesSinceLastLog: String(occurrences),
      // Carries the reason for the severity, so a WARN line and the ERROR
      // line that follows it in the same episode are readable as one run.
      episodeAgeMs: String(episodeAgeMs),
    };
    if (severityFor(episodeAgeMs) === "warn") {
      logger.warn(event, attributes);
      return;
    }
    reportWorkerError(event, error, attributes);
  };

  return (error: unknown): void => {
    suppressedSinceLastLog += 1;
    lastSuppressedError = error;
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    // There is no "recovered" event, so an episode is a run of transients with
    // no gap longer than `episodeGapMs`: a worker that stopped reporting for
    // that long was polling successfully again, and the next failure is a new
    // disruption entitled to its own grace. The first ever call starts an
    // episode for free, because `lastSuppressedAtMs` starts at 0.
    if (nowMs - lastSuppressedAtMs > episodeGapMs) {
      episodeStartedAtMs = nowMs;
    }
    lastSuppressedAtMs = nowMs;
    const sinceLastLog = nowMs - lastLoggedAtMs;
    // The first transient of an episode reports immediately: `lastLoggedAtMs`
    // starts at 0, so the interval has always elapsed. Without that the onset
    // of an outage would be invisible for a whole interval.
    if (sinceLastLog >= TRANSIENT_LOG_INTERVAL_MS) {
      if (pendingFlush !== null) {
        clearTimeout(pendingFlush);
        pendingFlush = null;
      }
      report(error, nowMs);
      return;
    }
    if (pendingFlush !== null) {
      return;
    }
    // A disruption that stops inside the interval would otherwise strand every
    // occurrence after the leading line, so a short outage of thousands would
    // report "1" forever. The trailing flush is what makes the tally the
    // signal rather than the first sample; it is unref'd so a pending count
    // can never hold the process open at shutdown.
    pendingFlush = setTimeout(() => {
      pendingFlush = null;
      if (suppressedSinceLastLog === 0) {
        return;
      }
      report(lastSuppressedError, Temporal.Now.instant().epochMilliseconds);
    }, TRANSIENT_LOG_INTERVAL_MS - sinceLastLog);
    pendingFlush.unref();
  };
};

/**
 * Build the `worker.on("error")` handler for one queue worker.
 *
 * Each worker gets its own counters: they describe that worker's connection,
 * and sharing them across queues would let a busy worker's interval silence a
 * quiet one's first report. Connection transients, transient replies and
 * access refusals keep separate tallies, so one kind's interval never
 * swallows another's first line.
 */
export const createQueueWorkerErrorLogger = (
  event: string,
  fields: Record<string, string> = {},
): ((error: unknown) => void) => {
  const connectionTransients = createEpisodeTally(
    event,
    fields,
    transientSeverity,
    CONNECTION_EPISODE_GAP_MS,
  );
  const replyTransients = createEpisodeTally(
    event,
    fields,
    transientSeverity,
    REPLY_EPISODE_GAP_MS,
  );
  const accessDenials = createEpisodeTally(
    event,
    fields,
    accessDeniedSeverity,
    REPLY_EPISODE_GAP_MS,
  );
  return (error: unknown): void => {
    if (isTransientRedisConnectionFailure(error)) {
      connectionTransients(error);
      return;
    }
    // Resolved once per error: a worker can see one per fetch.
    const replyReason = redisReplyReasonOf(error);
    if (isTransientRedisReplyReason(replyReason)) {
      replyTransients(error);
      return;
    }
    if (replyReason === "redis_access_denied") {
      accessDenials(error);
      return;
    }
    reportWorkerError(event, error, {
      ...connectionErrorFields(error),
      ...fields,
    });
  };
};

/**
 * Build the `claim` of a worker whose queue may start before its grant: a
 * missing grant is logged under `event` once, and again after a day, without
 * counting as a failure. Only a new grant ends it, so more lines would say
 * nothing new. Every other error, a refused login included, is not claimed.
 */
export const createMissingGrantClaim = (
  event: string,
): ((error: unknown) => boolean) => {
  let loggedAtMs: number | null = null;
  return (error: unknown): boolean => {
    if (!isRedisGrantMissingError(error)) {
      return false;
    }
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    if (loggedAtMs === null || nowMs - loggedAtMs >= DAY_IN_MS) {
      loggedAtMs = nowMs;
      logWorkerError(event, connectionErrorFields(error));
    }
    return true;
  };
};
