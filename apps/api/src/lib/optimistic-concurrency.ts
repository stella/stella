import { Result } from "better-result";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { apiDateTimeSchema } from "@stll/api-contract/api-date";
import { Temporal } from "@stll/time";

import { HandlerError } from "./errors/tagged-errors";

/**
 * Machine-readable code on the 409 a stale editor round-trip earns. Clients
 * branch on this (refetch the detail, reseed their token, offer a reload)
 * instead of pattern-matching the prose message. Defined in the shared
 * contract so emitter and consumer cannot drift.
 */
export const VERSION_CONFLICT_ERROR_CODE = API_VERSION_CONFLICT_ERROR_CODE;

/**
 * The `updatedAt` an editor read with the record it is about to write back.
 * Send the value verbatim as the server rendered it; the comparison is on the
 * millisecond instant, not on the string.
 */
export const expectedUpdatedAtSchema = apiDateTimeSchema;

/**
 * The same token for a write that agents and older clients also make without
 * one, on a record whose `updatedAt` can be null: null is a reading too.
 */
export const optionalExpectedUpdatedAtSchema = v.optional(
  v.pipe(
    v.nullable(expectedUpdatedAtSchema),
    v.description(
      "updatedAt as last read. When sent, the write is refused with " +
        "version_conflict if the record changed since.",
    ),
  ),
);

export const versionConflictMessage = ({
  recovery,
  resource,
}: {
  recovery?: "editor" | undefined;
  /** Capitalized resource noun, e.g. `"Playbook"`. */
  resource: string;
}): string =>
  recovery === "editor"
    ? `${resource} changed while you were editing. Keep a copy of your edits, reload the latest version and reconcile the changes.`
    : `${resource} changed while it was being edited; reload and try again`;

type AssertUnchangedSinceArgs = {
  /** `updatedAt` of the row, read under the same lock as the write. */
  storedUpdatedAt: Date | null;
  recovery?: "editor";
  /**
   * What the caller expects that `updatedAt` to be. `undefined` opts out of
   * the check entirely, for endpoints whose non-editor callers (MCP, CLI)
   * have no token to send.
   */
  expectedUpdatedAt: string | null | undefined;
  /** Capitalized resource noun for the message, e.g. `"Playbook"`. */
  resource: string;
};

const isSameInstant = (stored: Date | null, expected: string | null) => {
  if (stored === null || expected === null) {
    return stored === expected;
  }
  const instant = Result.try(() => Temporal.Instant.from(expected));
  return instant.isOk() && stored.getTime() === instant.value.epochMilliseconds;
};

/**
 * Optimistic-concurrency guard for editor round-trips: returns the 409 to
 * fail with when the row moved under the caller, `null` when the write may
 * proceed. Call it inside the transaction that performs the write, after the
 * row is locked — otherwise the check races the very update it guards.
 */
export const assertUnchangedSince = ({
  recovery,
  storedUpdatedAt,
  expectedUpdatedAt,
  resource,
}: AssertUnchangedSinceArgs): HandlerError<409> | null => {
  if (expectedUpdatedAt === undefined) {
    return null;
  }
  if (isSameInstant(storedUpdatedAt, expectedUpdatedAt)) {
    return null;
  }
  return new HandlerError({
    code: VERSION_CONFLICT_ERROR_CODE,
    status: 409,
    message: versionConflictMessage({ recovery, resource }),
  });
};
