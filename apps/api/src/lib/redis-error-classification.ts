import { failureGradeOf } from "@stll/errors";
import type { FailureReason } from "@stll/errors";

import { safeErrorCode, safeErrorMessage } from "@/api/lib/errors/utils";
import {
  REDIS_CONNECTION_ERROR_CODES,
  REDIS_POLL_BLIP_ERROR_CODE,
  REDIS_REPLY_CODE_REASON,
} from "@/api/lib/observability/failure";
import {
  REDIS_SERVER_ERROR_CODE,
  redisReplyFrom,
} from "@/api/lib/observability/failure-evidence";

/**
 * Which Valkey failures are expected operational transients.
 *
 * Split from `redis-client.ts` so a consumer can classify an error it was
 * handed without importing the module that opens connections: that module is
 * allowlisted per file precisely so the set of things which may live in
 * Valkey stays reviewable, and a pure predicate is not such a thing.
 * `redis-client.ts` re-exports both predicates, so existing callers are
 * unaffected.
 *
 * It also holds how long a queue worker waits after an error reply
 * (`redisReplyBackoffMs`), so the worker and its error log read one ladder.
 */

// Bun's experimental BullMQ Redis adapter intermittently fails to parse a reply
// on a worker's idle blocking poll, surfacing an opaque
// `ERR_REDIS_INVALID_RESPONSE` ("Failed to read data") roughly every few
// seconds. It is self-recovering — the worker keeps draining jobs — so callers
// must not treat it as a real outage. A persistent Redis outage manifests as
// different codes / reconnection failures, which stay unclassified here. The
// code set is the failure grader's, so a code these predicates downgrade is one
// every failure sink grades the same way.

export const isRecoverableRedisPollError = (error: unknown): boolean =>
  error instanceof Error && safeErrorCode(error) === REDIS_POLL_BLIP_ERROR_CODE;

// Bun's RedisClient reconnects a dropped socket, but a command that meets a
// connection which is not up rejects instead of waiting for it to come back.
// Which code it rejects with says only where the command sat when the
// connection went: ERR_REDIS_CONNECTION_CLOSED once the client has observed
// the drop — the first touch after an idle window, or a command in flight at
// the drop — and ERR_REDIS_CONNECTION_TIMEOUT while a connect attempt is
// still outstanding and passes `connectionTimeout`. For a periodic loop whose
// next tick retries anyway, either rejection is an expected operational
// transient, not a defect; a persistent outage keeps failing and stays visible
// through the loop's own error logging and the worker/broadcast error paths.
//
// What makes this downgrade sound is that the connection always comes back:
// `redis-client.ts` reconnects without an attempt cap, and the holders there
// replace a client that closed anyway. Reintroduce a bounded ladder and these
// codes stop meaning "retry later" and start meaning "this client is done",
// at which point the downgrade would hide a permanent failure. That is also
// why ERR_REDIS_IDLE_TIMEOUT is not here: Bun does not reconnect after one,
// and nothing sets `idleTimeout`, so it is unreachable rather than expected.
const TRANSIENT_REDIS_CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set(
  REDIS_CONNECTION_ERROR_CODES,
);

export const isTransientRedisConnectionError = (error: unknown): boolean =>
  error instanceof Error &&
  TRANSIENT_REDIS_CONNECTION_ERROR_CODES.has(safeErrorCode(error) ?? "");

/**
 * The server answered the command with an error reply, as opposed to the
 * connection failing under it. Retrying the same command at once meets the
 * same reply: whatever refused it (a missing ACL grant, a dataset still
 * loading, a script error) does not change between two polls.
 */
export const isRedisServerReplyError = (error: unknown): boolean =>
  error instanceof Error && safeErrorCode(error) === REDIS_SERVER_ERROR_CODE;

const REDIS_REPLY_REASONS: ReadonlyMap<string, FailureReason> = new Map(
  Object.entries(REDIS_REPLY_CODE_REASON),
);

/** The code a Valkey error reply opens with, undefined for any other error. */
const redisReplyCodeOf = (error: unknown): string | undefined => {
  // The grader reads a reply only from an untagged error (failure-evidence.ts
  // `redisReply`); a tagged error is graded by its tag, so it is not one here.
  if (
    !(error instanceof Error) ||
    ("_tag" in error &&
      typeof error._tag === "string" &&
      "toJSON" in error &&
      typeof error.toJSON === "function")
  ) {
    return undefined;
  }
  const code = safeErrorCode(error);
  if (code !== REDIS_SERVER_ERROR_CODE) {
    return undefined;
  }
  return redisReplyFrom(code, safeErrorMessage(error));
};

/**
 * The failure reason of a Valkey error reply, or undefined for any other
 * error. It reads the error as raised, with the grader's own reply parser and
 * reason table, so a reply named here is one every failure sink grades the
 * same way. A worker can see one per fetch, so it reads two properties rather
 * than walking the whole error.
 */
export const redisReplyReasonOf = (
  error: unknown,
): FailureReason | undefined => {
  const reply = redisReplyCodeOf(error);
  return reply === undefined ? undefined : REDIS_REPLY_REASONS.get(reply);
};

/**
 * A reply the grader grades transient (LOADING): the server refuses commands
 * for a bounded while and then serves them again on its own.
 */
export const isTransientRedisReplyReason = (
  reason: FailureReason | undefined,
): boolean => reason !== undefined && failureGradeOf(reason) === "transient";

export const isTransientRedisReplyError = (error: unknown): boolean =>
  isTransientRedisReplyReason(redisReplyReasonOf(error));

/**
 * NOPERM, NOAUTH, WRONGPASS: the connection's ACL user is refused. It lasts
 * until a grant or a credential changes, so every retry until then fails the
 * same way.
 */
export const isRedisAccessDeniedError = (error: unknown): boolean =>
  redisReplyReasonOf(error) === "redis_access_denied";

/**
 * NOPERM alone: the user is known, and its access list does not grant the
 * command, key or channel. A refused login (NOAUTH, WRONGPASS) is not one.
 */
export const isRedisGrantMissingError = (error: unknown): boolean =>
  redisReplyCodeOf(error) === "NOPERM";

/**
 * How long a queue worker waits before its next fetch after Valkey answered
 * one of its fetch commands with an error reply: the first wait, doubled per
 * consecutive reply up to the cap. The cap bounds how long a worker stays idle
 * after the cause is fixed (a grant added, the dataset loaded).
 *
 * The worker error log reads the cap too: a worker at the cap reports one
 * error per window, and the log must still read those as one episode.
 */
export const REDIS_REPLY_BACKOFF_INITIAL_MS = 1000;
export const REDIS_REPLY_BACKOFF_MAX_MS = 60 * 1000;

export const redisReplyBackoffMs = (consecutiveReplies: number): number =>
  Math.min(
    REDIS_REPLY_BACKOFF_MAX_MS,
    REDIS_REPLY_BACKOFF_INITIAL_MS *
      2 ** Math.min(Math.max(consecutiveReplies - 1, 0), 30),
  );
