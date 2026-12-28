import {
  PG_CONNECTION_LIFECYCLE_SQL_STATES,
  PG_DRIVER_ERROR,
  pgIdentityFields,
  shadowGradeFields,
} from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { isRecord } from "@/api/lib/type-guards";

// The driver codes are owned by the failure grader, which reads them for every
// sink; they are re-exported here for the retry and control-flow callers.
export { PG_DRIVER_ERROR };

/** The outermost SQLSTATE in the shared, read-once failure snapshot. */
export const getPgErrorCode = (error: unknown): string | undefined =>
  readEvidence(error).nodes.find((node) => node.sqlState !== undefined)
    ?.sqlState;

/** Bun's safe Postgres driver code, including connection failures without SQLSTATE. */
export const getPgDriverErrorCode = (error: unknown): string | undefined =>
  pgIdentityFields(readEvidence(error))["error.cause.pg_driver_code"];

/** Returns true when `error` is a Postgres error with the given SQLSTATE. */
export const isPgError = (error: unknown, code: string): boolean =>
  getPgErrorCode(error) === code;

/**
 * Returns true only when Postgres identified both the SQLSTATE and the
 * database constraint/index which rejected the query.  A 23505 alone is not
 * enough to retry a different value: an identity conflict and a slug conflict
 * have different replay semantics.
 */
export const isPgConstraintError = (
  error: unknown,
  code: string,
  constraint: string,
): boolean =>
  readEvidence(error).nodes.some(
    (node) =>
      node.sqlState === code && node.pgIdentifiers.constraint === constraint,
  );

const CONNECTION_LIFECYCLE_CODES: ReadonlySet<string> = new Set(
  Object.values(PG_DRIVER_ERROR),
);

const CONNECTION_LIFECYCLE_SQL_STATES: ReadonlySet<string> = new Set(
  PG_CONNECTION_LIFECYCLE_SQL_STATES,
);

/**
 * True when `error`, or anything in its `.cause` chain, reports a connection
 * that was lost, retired, or refused: the work is retryable as-is.
 *
 * Reads the driver's `code` rather than the message. A `PostgresError`'s
 * message is the failure alone ("Idle timeout reached after 2m") and never
 * names its own type, so matching message text for a type name cannot fire;
 * the wording is also the driver's to change between releases, while the code
 * is its stable contract. Walks the chain because a failure raised inside
 * prepared-query execution arrives wrapped in a `DrizzleQueryError`.
 *
 * A node matches on either contract, because the two describe the same
 * conditions at different points of the handshake: the driver's own `code`
 * when the connection failed below the protocol, and the server's SQLSTATE
 * when the backend answered and declined to serve it. Reading only `code`
 * misses the latter entirely, since the driver files every server error under
 * the one generic `code` and puts the SQLSTATE in `errno`. This reads the
 * same snapshot as `pgErrorFields`, preserving the identity seen by telemetry.
 */
export const isTransientPgConnectionError = (error: unknown): boolean =>
  readEvidence(error).nodes.some(
    (node) =>
      (node.code !== undefined && CONNECTION_LIFECYCLE_CODES.has(node.code)) ||
      (node.sqlState !== undefined &&
        CONNECTION_LIFECYCLE_SQL_STATES.has(node.sqlState)),
  );

export const PG_ERROR = {
  CASE_LAW_MARKED_DECISION: "CL001",
  SYNTAX_ERROR: "42601",
  DEADLOCK_DETECTED: "40P01",
  /** A statement gave up waiting for a lock it asked for with `lock_timeout`. */
  LOCK_NOT_AVAILABLE: "55P03",
  /** An object is not ready for the operation, such as an unfinished seed. */
  OBJECT_NOT_IN_PREREQUISITE_STATE: "55000",
  /** A statement was cancelled: `statement_timeout` expired, or an operator said so. */
  QUERY_CANCELED: "57014",
  /** The server ended the session: the transaction outlived `transaction_timeout`. */
  TRANSACTION_TIMEOUT: "25P04",
  FOREIGN_KEY_VIOLATION: "23503",
  /** A delete an `ON DELETE RESTRICT` key refused; read it with `isRowStillReferenced`. */
  RESTRICT_VIOLATION: "23001",
  SERIALIZATION_FAILURE: "40001",
  UNIQUE_VIOLATION: "23505",
  CHECK_VIOLATION: "23514",
  /** The server refused a login's password. */
  INVALID_PASSWORD: "28P01",
  INSUFFICIENT_PRIVILEGE: "42501",
  READ_ONLY_SQL_TRANSACTION: "25006",
  /** A statement that needs a transaction block, such as `SAVEPOINT`, ran outside one. */
  NO_ACTIVE_SQL_TRANSACTION: "25P01",
  /** A value outran a fixed limit of the build, such as a `tsvector` over 1 MiB. */
  PROGRAM_LIMIT_EXCEEDED: "54000",
} as const;

/**
 * True when a delete was refused because another row still references the
 * deleted one, through `constraint` when it is given. PostgreSQL reports an
 * `ON DELETE RESTRICT` key as 23001 and a `NO ACTION` key as 23503. The one
 * owner of that question for a delete: an insert or update that names a
 * missing row is 23503 alone and asks for that code itself.
 */
export const isRowStillReferenced = (
  error: unknown,
  constraint?: string,
): boolean =>
  [PG_ERROR.RESTRICT_VIOLATION, PG_ERROR.FOREIGN_KEY_VIOLATION].some((code) =>
    constraint === undefined
      ? isPgError(error, code)
      : isPgConstraintError(error, code, constraint),
  );

export type PgCancellation = "statement_timeout" | "user_request" | "unknown";

const PG_CANCELLATION_DIAGNOSTIC = new Map<string, PgCancellation>([
  ["canceling statement due to statement timeout", "statement_timeout"],
  ["canceling statement due to user request", "user_request"],
]);

/** How many causes the diagnostic walk follows before it gives up. */
const PG_CANCELLATION_CAUSE_DEPTH = 8;

/**
 * Why PostgreSQL cancelled a statement (57014), or nothing when it did not.
 * A statement timeout and a cancel by request share the SQLSTATE; only the
 * server's own diagnostic tells them apart. It is read from the error that
 * carries the SQLSTATE, never from a wrapper's text, and an unrecognised
 * (including localised) one is `unknown`. The one owner of that question.
 */
export const pgCancellation = (error: unknown): PgCancellation | undefined => {
  if (!isPgError(error, PG_ERROR.QUERY_CANCELED)) {
    return undefined;
  }
  let node: unknown = error;
  for (
    let depth = 0;
    depth < PG_CANCELLATION_CAUSE_DEPTH && node instanceof Error;
    depth++
  ) {
    if (readEvidence(node).nodes[0]?.sqlState === PG_ERROR.QUERY_CANCELED) {
      return PG_CANCELLATION_DIAGNOSTIC.get(node.message) ?? "unknown";
    }
    node = node.cause;
  }
  return "unknown";
};

/** The statement's own `statement_timeout` fired: not a cancel by request. */
export const isPgStatementTimeout = (error: unknown): boolean =>
  pgCancellation(error) === "statement_timeout";

/**
 * True when a statement lost a lock wait: it gave up on its `lock_timeout`
 * (55P03), or PostgreSQL chose it as a deadlock's victim (40P01). Either way
 * its transaction rolled back whole and another transaction held the lock,
 * so running the same work again later is safe. The one owner of that
 * question for every pass that retries such a wait.
 */
export const isLockWaitRefusal = (error: unknown): boolean =>
  isPgError(error, PG_ERROR.LOCK_NOT_AVAILABLE) ||
  isPgError(error, PG_ERROR.DEADLOCK_DETECTED);

/** How deep `lockWaitRelation` follows `.cause`; a failed query wraps once or twice. */
const LOCK_WAIT_CAUSE_DEPTH = 6;
/** PostgreSQL's context line for a row-lock wait: `while locking tuple (0,1) in relation "x"`. */
const LOCK_WAIT_RELATION = /\bin relation "([^"]+)"/u;

/**
 * The relation a lost row-lock wait waited on, read from the context line
 * PostgreSQL attaches to it (the driver's `where`), or null when the error
 * names none (a relation-level lock, or an error that is not a lock wait).
 */
export const lockWaitRelation = (error: unknown): string | null => {
  let current = error;
  for (let depth = 0; depth < LOCK_WAIT_CAUSE_DEPTH; depth += 1) {
    if (!isRecord(current)) {
      return null;
    }
    const where = current["where"];
    const relation =
      typeof where === "string" ? LOCK_WAIT_RELATION.exec(where)?.[1] : null;
    if (relation !== undefined && relation !== null) {
      return relation;
    }
    current = current["cause"];
  }
  return null;
};

/**
 * Extract safe, structured fields from a Postgres driver error anywhere in an
 * error's `.cause` chain, for observability. A failed query wraps the driver
 * error (`DrizzleQueryError`), so its SQLSTATE lives one or more `.cause` hops
 * down and would otherwise never reach the log sink.
 *
 * Returns a SQLSTATE under `error.cause.pg_code`, a Bun driver code under
 * `error.cause.pg_driver_code`, plus any present schema identifiers, read
 * from the shared failure snapshot, and the grade that failure would get.
 * Returns `{}` when no Postgres error is found. Never throws.
 */
export const pgErrorFields = (error: unknown): Record<string, string> => {
  const fields = pgIdentityFields(readEvidence(error));
  return Object.keys(fields).length === 0
    ? fields
    : { ...fields, ...shadowGradeFields(error) };
};
