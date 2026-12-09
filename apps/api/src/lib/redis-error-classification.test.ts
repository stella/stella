import { describe, expect, test } from "bun:test";

import type { FailureGrade, FailureReason } from "@stll/errors";

import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import {
  isRecoverableRedisPollError,
  isRedisAccessDeniedError,
  isRedisServerReplyError,
  isTransientRedisConnectionError,
  isTransientRedisReplyError,
} from "@/api/lib/redis-error-classification";

const SINK = failureSink({ event: "redis.classification", expected: [] });

/** An error as Bun's Valkey client raises it: `code` plus the message. */
const valkeyError = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

type Row = {
  readonly code: string;
  readonly message: string;
  readonly reason: FailureReason;
  readonly grade: FailureGrade;
  /** Graded transient by the worker error log: tallied, WARN in its grace. */
  readonly transient: boolean;
  readonly accessDenied: boolean;
  /** An error reply: the worker backs off before fetching again. */
  readonly serverReply: boolean;
};

// Messages as the server and the client write them, written out rather than
// read back from the tables under test.
const ROWS: readonly Row[] = [
  {
    code: "ERR_REDIS_SERVER_ERROR",
    message: "LOADING Valkey is loading the dataset in memory",
    reason: "redis_loading",
    grade: "transient",
    transient: true,
    accessDenied: false,
    serverReply: true,
  },
  {
    code: "ERR_REDIS_SERVER_ERROR",
    message: "NOPERM No permissions to access a key",
    reason: "redis_access_denied",
    grade: "defect",
    transient: false,
    accessDenied: true,
    serverReply: true,
  },
  {
    code: "ERR_REDIS_SERVER_ERROR",
    message: "NOPERM No permissions to access a channel",
    reason: "redis_access_denied",
    grade: "defect",
    transient: false,
    accessDenied: true,
    serverReply: true,
  },
  {
    code: "ERR_REDIS_SERVER_ERROR",
    message:
      "NOPERM User stella-api has no permissions to run the 'bzpopmin' command",
    reason: "redis_access_denied",
    grade: "defect",
    transient: false,
    accessDenied: true,
    serverReply: true,
  },
  {
    code: "ERR_REDIS_SERVER_ERROR",
    message: "NOAUTH Authentication required.",
    reason: "redis_access_denied",
    grade: "defect",
    transient: false,
    accessDenied: true,
    serverReply: true,
  },
  {
    code: "ERR_REDIS_SERVER_ERROR",
    message: "WRONGPASS invalid username-password pair or user is disabled.",
    reason: "redis_access_denied",
    grade: "defect",
    transient: false,
    accessDenied: true,
    serverReply: true,
  },
  {
    // Any other reply is still a reply the worker backs off from, but it
    // names no known state, so it stays an unclassified defect.
    code: "ERR_REDIS_SERVER_ERROR",
    message: "ERR Error running script (call to f_0123): @user_script:1",
    reason: "unclassified",
    grade: "defect",
    transient: false,
    accessDenied: false,
    serverReply: true,
  },
  {
    code: "ERR_REDIS_CONNECTION_CLOSED",
    message: "Connection closed",
    reason: "redis_connection",
    grade: "transient",
    transient: true,
    accessDenied: false,
    serverReply: false,
  },
  {
    code: "ERR_REDIS_CONNECTION_CLOSED",
    message: "Connection has failed",
    reason: "redis_connection",
    grade: "transient",
    transient: true,
    accessDenied: false,
    serverReply: false,
  },
  {
    // A refused connect while the client reconnects: Bun reports it under
    // the closed-connection code, not as ECONNREFUSED.
    code: "ERR_REDIS_CONNECTION_CLOSED",
    message: "Connection is closed and offline queue is disabled",
    reason: "redis_connection",
    grade: "transient",
    transient: true,
    accessDenied: false,
    serverReply: false,
  },
  {
    code: "ERR_REDIS_CONNECTION_TIMEOUT",
    message: "Connection timeout reached after 10000ms",
    reason: "redis_connection",
    grade: "transient",
    transient: true,
    accessDenied: false,
    serverReply: false,
  },
  {
    code: "ERR_REDIS_INVALID_RESPONSE",
    message: "Failed to read data",
    reason: "redis_poll_blip",
    grade: "transient",
    transient: true,
    accessDenied: false,
    serverReply: false,
  },
  {
    // A reply code without the client's provenance is free text, not a code.
    code: "ERR_SOMETHING_ELSE",
    message: "NOPERM No permissions to access a key",
    reason: "unclassified",
    grade: "defect",
    transient: false,
    accessDenied: false,
    serverReply: false,
  },
  {
    // The code must open the reply: a quoted one later in it does not count.
    code: "ERR_REDIS_SERVER_ERROR",
    message: "ERR unknown command 'LOADING'",
    reason: "unclassified",
    grade: "defect",
    transient: false,
    accessDenied: false,
    serverReply: true,
  },
];

describe("Valkey error classification", () => {
  test.each(ROWS.map((row) => [`${row.code} ${row.message}`, row] as const))(
    "%s",
    (_name, row) => {
      const error = valkeyError(row.code, row.message);

      const grading = gradeFailure(readEvidence(error), SINK);
      expect({ reason: grading.reason, grade: grading.grade }).toEqual({
        reason: row.reason,
        grade: row.grade,
      });
      expect({
        transient:
          isTransientRedisConnectionError(error) ||
          isRecoverableRedisPollError(error) ||
          isTransientRedisReplyError(error),
        accessDenied: isRedisAccessDeniedError(error),
        serverReply: isRedisServerReplyError(error),
      }).toEqual({
        transient: row.transient,
        accessDenied: row.accessDenied,
        serverReply: row.serverReply,
      });
    },
  );

  test("a reply wrapped as a cause is graded by the reply", () => {
    const wrapped = new Error("fetch failed", {
      cause: valkeyError(
        "ERR_REDIS_SERVER_ERROR",
        "LOADING Valkey is loading the dataset in memory",
      ),
    });

    expect(gradeFailure(readEvidence(wrapped), SINK).reason).toBe(
      "redis_loading",
    );
  });
});
