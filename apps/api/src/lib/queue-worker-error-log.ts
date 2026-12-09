import { Temporal } from "@stll/time";

import { connectionErrorFields } from "@/api/lib/errors/utils";
import { logger } from "@/api/lib/observability/logger";
import {
  isRecoverableRedisPollError,
  isRedisAccessDeniedError,
  isTransientRedisConnectionError,
  isTransientRedisReplyError,
} from "@/api/lib/redis-error-classification";
import { REDIS_REPLY_BACKOFF_MAX_MS } from "@/api/lib/redis-reply-backoff";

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
 * The longest quiet spell that still belongs to the same episode. A worker
 * whose fetches keep failing retries once per backoff window, so at the cap
 * consecutive failures are a full window apart plus the command's latency.
 * Twice the cap keeps such a run one episode, so it crosses the grace.
 */
const EPISODE_GAP_MS = 2 * REDIS_REPLY_BACKOFF_MAX_MS;

const isTransientRedisError = (error: unknown): boolean =>
  isTransientRedisConnectionError(error) ||
  isRecoverableRedisPollError(error) ||
  isTransientRedisReplyError(error);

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
    logger.error(event, attributes);
  };

  return (error: unknown): void => {
    suppressedSinceLastLog += 1;
    lastSuppressedError = error;
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    // There is no "recovered" event, so an episode is a run of transients with
    // no gap longer than `EPISODE_GAP_MS`: a worker that stopped reporting for
    // that long was polling successfully again, and the next failure is a new
    // disruption entitled to its own grace. The first ever call starts an
    // episode for free, because `lastSuppressedAtMs` starts at 0.
    if (nowMs - lastSuppressedAtMs > EPISODE_GAP_MS) {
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
 * quiet one's first report. Transients and access refusals keep separate
 * tallies, so one kind's interval never swallows the other's first line.
 */
export const createQueueWorkerErrorLogger = (
  event: string,
  fields: Record<string, string> = {},
): ((error: unknown) => void) => {
  const transients = createEpisodeTally(event, fields, transientSeverity);
  const accessDenials = createEpisodeTally(event, fields, accessDeniedSeverity);
  return (error: unknown): void => {
    if (isTransientRedisError(error)) {
      transients(error);
      return;
    }
    if (isRedisAccessDeniedError(error)) {
      accessDenials(error);
      return;
    }
    logger.error(event, { ...connectionErrorFields(error), ...fields });
  };
};
