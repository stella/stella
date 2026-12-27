import { Result } from "better-result";
import type { UnhandledException } from "better-result";
import { TransactionRollbackError } from "drizzle-orm";

import type { Transaction } from "@/api/db/types";
import {
  createEntityFromBuffer,
  type CreateEntityFromBufferError,
  type CreateEntityFromBufferInput,
  type CreateEntityFromBufferValue,
} from "@/api/lib/entities/create-from-buffer";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { completeHandlerReceipt } from "@/api/lib/idempotency/request-receipts";
import type { HandlerRequestReceipt } from "@/api/lib/idempotency/request-receipts";

type CreateEntityWithReceiptOptions<TAnswer> = Omit<
  CreateEntityFromBufferInput,
  "afterCreate"
> & {
  requestReceipt: HandlerRequestReceipt | undefined;
  /** Rows that belong to the document and commit with it. */
  record: (
    tx: Transaction,
    created: CreateEntityFromBufferValue,
  ) => Promise<void>;
  /** The answer, which a repeated request reads back from its receipt. */
  answer: (created: CreateEntityFromBufferValue) => TAnswer;
};

type CreateEntityWithReceiptResult<TAnswer> = Result<
  TAnswer,
  CreateEntityFromBufferError | HandlerError | UnhandledException
>;

/** Create a document whose request receipt completes in its transaction. */
export const createEntityWithReceipt = async <TAnswer>({
  requestReceipt,
  record,
  answer,
  encryption,
  ...input
}: CreateEntityWithReceiptOptions<TAnswer>): Promise<
  CreateEntityWithReceiptResult<TAnswer>
> => {
  const receipt: { refusal?: HandlerError } = {};
  const created = await Result.tryPromise(
    async () =>
      await createEntityFromBuffer({
        ...input,
        encryption,
        afterCreate: async (tx, persisted) => {
          await record(tx, persisted);
          const completed = await completeHandlerReceipt(tx, {
            requestReceipt,
            body: answer(persisted),
          });
          if (completed.isErr()) {
            receipt.refusal = completed.error;
            // The document writer reclaims the rolled-back document's bytes.
            tx.rollback();
          }
        },
      }),
  );
  if (created.isErr()) {
    return Result.err(
      receipt.refusal !== undefined &&
        created.error.cause instanceof TransactionRollbackError
        ? receipt.refusal
        : created.error,
    );
  }
  return created.value.map(answer);
};
