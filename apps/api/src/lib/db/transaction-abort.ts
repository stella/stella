import { Result } from "better-result";
import type { InferErr, InferOk } from "better-result";

import type { TransactionRunner } from "@/api/lib/db/fenced-transaction";

/** Reject a transaction callback so its writes roll back, preserving the refusal. */
export function abortTransaction(error: unknown): never {
  throw error;
}

/**
 * Run `run` in the transaction `transaction` opens, answering with a `Result`.
 * An err aborts the transaction (`abortTransaction`), so every write `run`
 * made rolls back, and comes back as the failure, the same value. Anything
 * else the transaction rejects with propagates unchanged.
 *
 * The signature reads `run`'s whole Result (`InferOk`/`InferErr`), so
 * refusals of different classes join into a union.
 */
export function transactionResult<Tx, R extends Result<unknown, unknown>>(
  transaction: TransactionRunner<Tx>,
  run: (tx: Tx) => Promise<R>,
): Promise<Result<InferOk<R>, InferErr<R>>>;
export async function transactionResult<Tx>(
  transaction: TransactionRunner<Tx>,
  run: (tx: Tx) => Promise<Result<unknown, unknown>>,
): Promise<Result<unknown, unknown>> {
  let refusal: { error: unknown } | undefined;
  return await transaction(async (tx) => {
    // A retried body answers afresh.
    refusal = undefined;
    const outcome = await run(tx);
    if (outcome.isErr()) {
      refusal = { error: outcome.error };
      return abortTransaction(outcome.error);
    }
    return outcome.value;
  })
    .then((value) => Result.ok(value))
    .catch(async (error: unknown) =>
      refusal !== undefined && error === refusal.error
        ? Result.err(refusal.error)
        : await Promise.reject(error),
    );
}
