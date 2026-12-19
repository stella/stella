import { Result, TaggedError } from "better-result";
import type { InferErr, InferOk } from "better-result";

import type { TransactionRunner } from "@/api/lib/db/fenced-transaction";

/** Reject a transaction callback so its writes roll back, preserving the refusal. */
export function abortTransaction(error: unknown): never {
  throw error;
}

/**
 * A refusal on its way out of a transaction it rolls back. Each attempt throws
 * a fresh box and the caller matches that box by reference, so the refusal
 * value never decides the match: `undefined`, `NaN` or an object something
 * else also throws all come back as themselves.
 */
export class RefusalBox extends TaggedError("RefusalBox")<{
  message: string;
  refusal: unknown;
}> {}

export const boxRefusal = (refusal: unknown): RefusalBox =>
  new RefusalBox({
    message: "A transaction refused and rolled back its writes",
    refusal,
  });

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
  let box: RefusalBox | undefined;
  return await transaction(async (tx) => {
    // A retried body answers afresh.
    box = undefined;
    const outcome = await run(tx);
    if (outcome.isErr()) {
      box = boxRefusal(outcome.error);
      return abortTransaction(box);
    }
    return outcome.value;
  })
    .then((value) => Result.ok(value))
    .catch((error: unknown) => {
      if (box !== undefined && error === box) {
        return Result.err(box.refusal);
      }
      // This module is a result boundary: any other rejection propagates as
      // the transaction gave it.
      throw error;
    });
}
