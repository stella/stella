import { Result } from "better-result";
import { SQL } from "bun";
import { expect, test } from "bun:test";

import { readFailureBrand } from "@stll/errors";

import { toSafeDbError } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db-types";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { commitFileCopy } from "@/api/lib/files/commit-file-copy";
import { PG_ERROR } from "@/api/lib/pg-error";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const COMMITTED = "committed";

const serverError = (sqlState: string) =>
  new SQL.PostgresError("The server refused", {
    code: "ERR_POSTGRES_SERVER_ERROR",
    detail: "",
    errno: sqlState,
    hint: "",
    severity: "ERROR",
  });

const connectionClosed = () =>
  new SQL.PostgresError("Connection closed", {
    code: "ERR_POSTGRES_CONNECTION_CLOSED",
    detail: "",
    hint: "",
    severity: "ERROR",
  });

const refusal = () =>
  new HandlerError({ status: 409, message: "The matter is closed" });

type Attempt = {
  write: () => Result<string, HandlerError>;
  commit: Error | typeof COMMITTED;
};

const finishes = (commit: Attempt["commit"]): Attempt => ({
  write: () => Result.ok("copy"),
  commit,
});

/** Run the copy over scripted attempts; nothing it looks up is stored. */
const copyOver = async (attempts: Attempt[], retryConflicts = false) => {
  const commits: Attempt["commit"][] = [];
  const safeDb: SafeDb = async (run, retry) =>
    await Result.tryPromise(
      {
        try: async () => {
          const value = await run(transactionDouble({}));
          const commit = commits.shift() ?? COMMITTED;
          if (commit !== COMMITTED) {
            throw commit;
          }
          return value;
        },
        catch: toSafeDbError,
      },
      retry,
    );
  let started = 0;
  let deletions = 0;
  const result = await commitFileCopy(
    async () => {
      await Promise.resolve();
      const attempt = attempts[started];
      started += 1;
      if (attempt === undefined) {
        return expect.unreachable("No further attempt is expected");
      }
      const written = attempt.write();
      if (written.isOk()) {
        commits.push(attempt.commit);
      }
      return written;
    },
    {
      safeDb,
      retryConflicts,
      isStored: async () => await Promise.resolve(false),
      deleteCopiedFiles: async () => {
        await Promise.resolve();
        deletions += 1;
      },
    },
  );
  if (result.isOk()) {
    return expect.unreachable("No scripted copy is stored");
  }
  return { deletions, error: result.error, started };
};

test("a refusal after a conflicting attempt is the answer and gives the files back", async () => {
  const refused = refusal();
  const { deletions, error, started } = await copyOver(
    [
      finishes(serverError(PG_ERROR.SERIALIZATION_FAILURE)),
      { write: () => Result.err(refused), commit: COMMITTED },
    ],
    true,
  );
  expect(started).toBe(2);
  expect(error).toBe(refused);
  expect(deletions).toBe(1);
});

test("a write that fails after a conflicting attempt gives the files back", async () => {
  const { deletions, error, started } = await copyOver(
    [
      finishes(serverError(PG_ERROR.DEADLOCK_DETECTED)),
      {
        write: () => {
          throw connectionClosed();
        },
        commit: COMMITTED,
      },
    ],
    true,
  );
  expect(started).toBe(2);
  expect(DatabaseError.is(error)).toBe(true);
  expect(deletions).toBe(1);
});

test.each([
  PG_ERROR.UNIQUE_VIOLATION,
  PG_ERROR.FOREIGN_KEY_VIOLATION,
  PG_ERROR.SERIALIZATION_FAILURE,
  PG_ERROR.QUERY_CANCELED,
])("a commit refused with %s gives the files back", async (sqlState) => {
  const { deletions, error } = await copyOver([
    finishes(serverError(sqlState)),
  ]);
  expect(error).toMatchObject({ _tag: "DatabaseError", code: sqlState });
  expect(deletions).toBe(1);
});

test.each([
  ["a closed connection", "pg_connection_lifecycle", connectionClosed()],
  ["a server shutdown", "pg_connection_lifecycle", serverError("57P01")],
  ["an unknown completion", "copy_outcome_unknown", serverError("40003")],
  ["an unknown resolution", "copy_outcome_unknown", serverError("08007")],
  ["a full disk", "copy_outcome_unknown", serverError("53100")],
  ["a failed disk", "copy_outcome_unknown", serverError("58030")],
  ["an internal error", "copy_outcome_unknown", serverError("XX000")],
] as const)(
  "a commit that ends in %s is not repeated and keeps the files",
  async (_name, reason, commit) => {
    const { deletions, error, started } = await copyOver(
      [finishes(commit)],
      true,
    );
    expect(started).toBe(1);
    expect(error).toMatchObject({ code: "copy_outcome_unknown", status: 500 });
    expect(readFailureBrand(error)?.reason).toBe(reason);
    expect(deletions).toBe(0);
  },
);
