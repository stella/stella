import { panic } from "better-result";
import { type SQL, sql } from "drizzle-orm";

import { stellaIngestion } from "@/api/db/rls";
import {
  transactionRole,
  withExecutorSavepoint,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { isRecord } from "@/api/lib/type-guards";

const currentRole = async (tx: {
  execute: (statement: SQL) => Promise<unknown>;
}): Promise<string> => {
  const row = executedRows(
    await tx.execute(sql`SELECT current_user AS role`),
  ).at(0);
  return isRecord(row) && typeof row["role"] === "string"
    ? row["role"]
    : panic("The transaction has no current role");
};

/**
 * Read as `stella_ingestion` and return to the role the transaction had. A
 * transaction already on that role, as the ingestion path is, only pays the
 * check. No savepoint: a read that fails aborts the transaction, or the
 * savepoint around the caller, and either rollback restores the role.
 */
export const readAsIngestionRole = async <T>(
  tx: { execute: (statement: SQL) => Promise<unknown> },
  read: () => Promise<T>,
): Promise<T> => {
  const role = await currentRole(tx);
  if (role === stellaIngestion.name) {
    return await read();
  }
  await tx.execute(
    sql`SELECT set_config('role', ${stellaIngestion.name}, true)`,
  );
  const value = await read();
  await tx.execute(sql`SELECT ${transactionRole(tx, role)}`);
  return value;
};

/**
 * Run one piece of a scheduler transaction as `stella_ingestion`, then return
 * to the role the transaction had.
 *
 * The scheduler connects as the table owner. Tables that force row security
 * with policies for the ingestion role only admit the owner through that
 * role, so the work takes it explicitly rather than the owner gaining a
 * policy on each table. The work runs in a savepoint: if it throws, the
 * savepoint's rollback restores the role, and the work's own error is
 * rethrown for the caller to classify. A handle outside a transaction is
 * refused there, before any work runs.
 */
export const asIngestionRole = async <T>(
  tx: { execute: (statement: SQL) => Promise<unknown> },
  work: () => Promise<T>,
): Promise<T> => {
  const outcome = await withExecutorSavepoint(tx, async () => {
    const role = await currentRole(tx);
    await tx.execute(
      sql`SELECT set_config('role', ${stellaIngestion.name}, true)`,
    );
    const value = await work();
    await tx.execute(sql`SELECT ${transactionRole(tx, role)}`);
    return { type: "commit", value } as const;
  });
  if (outcome.isErr()) {
    return abortTransaction(
      outcome.error.phase === "callback" ? outcome.error.cause : outcome.error,
    );
  }
  return outcome.value;
};
