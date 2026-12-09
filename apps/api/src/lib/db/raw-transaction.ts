import { Result } from "better-result";

import { openTransactionCommitEffects } from "../idempotency/commit-effects";

/** The statements that may open a transaction on a raw session. */
export type RawTransactionBegin =
  "BEGIN" | "BEGIN ISOLATION LEVEL READ COMMITTED" | "BEGIN READ ONLY";

/** The statement that opens every backfill unit's transaction. */
export const READ_COMMITTED_BEGIN: RawTransactionBegin =
  "BEGIN ISOLATION LEVEL READ COMMITTED";

type RawTransactionSession = {
  execute: (statement: string) => Promise<unknown>;
};

/** How `work` ends its transaction, and what the call returns. */
export type RawTransactionEnd<T> = {
  end: "commit" | "rollback";
  value: T;
};

type RawTransactionOptions = {
  /**
   * Reports a ROLLBACK that failed after `work` threw, and keeps the error
   * `work` threw as the outcome. Without it, the failed ROLLBACK is the
   * outcome.
   */
  onRollbackFailure?: (cause: unknown) => void;
};

/**
 * The one owner of transaction-control statements on a session that issues
 * its own (an online migration's reserved connection, a backfill unit), so
 * such a transaction keeps the guarantee every driver transaction has
 * (`scopeTransactions`): effects requested inside it wait for its COMMIT and
 * drop with its ROLLBACK. `work` throwing, or COMMIT failing, rolls back.
 * `work` must let a failed statement throw: PostgreSQL answers COMMIT of an
 * aborted transaction with a ROLLBACK, not an error.
 */
export const runRawTransaction = async <T>(
  session: RawTransactionSession,
  begin: RawTransactionBegin,
  work: () => Promise<RawTransactionEnd<T>>,
  { onRollbackFailure }: RawTransactionOptions = {},
): Promise<Result<T, unknown>> => {
  await session.execute(begin);
  const effects = openTransactionCommitEffects({ independent: true });
  let committed = false;
  try {
    const ran = await Result.tryPromise({
      try: async () => {
        const ended = await effects.run(work);
        await session.execute(ended.end === "commit" ? "COMMIT" : "ROLLBACK");
        committed = ended.end === "commit";
        return ended.value;
      },
      catch: (cause: unknown) => cause,
    });
    if (ran.isOk()) {
      return ran;
    }
    const rollback = await Result.tryPromise({
      try: async () => await session.execute("ROLLBACK"),
      catch: (cause: unknown) => cause,
    });
    if (rollback.isErr()) {
      if (onRollbackFailure === undefined) {
        return Result.err(rollback.error);
      }
      onRollbackFailure(rollback.error);
    }
    return ran;
  } finally {
    effects.settle(committed);
  }
};
