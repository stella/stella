import * as v from "valibot";

import { setDedicatedStatementTimeout } from "@/api/db/dedicated-connection-timeouts";
import type { OnlineRepair } from "@/api/db/online-migration-connection";
import { lockInvoiceRepairBatch } from "@/api/lib/db/aggregate-lock";
import {
  READ_COMMITTED_BEGIN,
  runRawTransaction,
} from "@/api/lib/db/raw-transaction";
import { abortTransaction } from "@/api/lib/db/transaction-abort";

/**
 * Bounded, separately committed batches for the online invoice repairs. Each
 * batch locks its candidate invoices first and repairs them in a later READ
 * COMMITTED statement, so a repaired invoice leaves the selection, an
 * interrupted deployment resumes without replaying writes, and a second run
 * changes nothing.
 */

const BATCH_SIZE = 500;
const BATCH_STATEMENT_TIMEOUT_MS = 60_000;

/** Complete once the candidate query finds nothing. */
export const pendingWhileAny = (query: string, reason: string) =>
  ({
    readCompletion: async (connection) =>
      (await connection.query(`${query} LIMIT 1`, [])).length === 0
        ? { type: "complete" }
        : { type: "incomplete", reason },
  }) satisfies Pick<OnlineRepair, "readCompletion">;

export type RepairConnection = Parameters<OnlineRepair["repair"]>[0];

/** One committed transaction whose statements each end within the timeout. */
const boundedRepairTransaction = async <T>(
  connection: RepairConnection,
  work: () => Promise<T>,
): Promise<T> => {
  const outcome = await runRawTransaction(
    connection,
    READ_COMMITTED_BEGIN,
    async () => {
      await setDedicatedStatementTimeout(
        connection.execute,
        BATCH_STATEMENT_TIMEOUT_MS,
      );
      return { end: "commit", value: await work() };
    },
  );
  return outcome.isOk() ? outcome.value : abortTransaction(outcome.error);
};

type LockedBackfillBatchOptions = {
  predicate: string;
  repair: (lockedIds: string) => Promise<void>;
};

/**
 * The online phase supplies a reserved physical session. Lock first, then
 * repair in a separate READ COMMITTED statement: an UPDATE's row recheck
 * alone cannot see rows committed after its statement snapshot.
 */
export const lockedBackfillBatch = async (
  connection: RepairConnection,
  { predicate, repair }: LockedBackfillBatchOptions,
) =>
  await boundedRepairTransaction(connection, async () => {
    const candidates = v.parse(
      v.array(v.object({ id: v.string() })),
      await lockInvoiceRepairBatch({
        connection,
        predicate,
        limit: BATCH_SIZE,
      }),
    );
    if (candidates.length > 0) {
      await repair(candidates.map(({ id }) => id).join(","));
    }
    // Candidates invalidated while waiting on their locks still require a
    // fresh pending read, even when this batch changed nothing.
    return candidates;
  });

/** Repeats bounded, separately committed batches until no candidate remains. */
export const untilEmpty = async (
  batch: () => ReturnType<typeof lockedBackfillBatch>,
) => {
  for (;;) {
    const rows = await batch();
    if (rows.length === 0) {
      return { type: "complete" } as const;
    }
  }
};

// Any uuid as Postgres prints it, whatever its version.
const candidateRows = v.array(
  v.object({ id: v.pipe(v.string(), v.regex(/^[\da-f-]{36}$/u)) }),
);

/**
 * Repairs the invoices `i` a predicate selects, one per transaction. A credit
 * note is locked before its original elsewhere; holding one row at a time,
 * the repair cannot wait for the one while it holds the other.
 */
export const repairEachInvoice = async (
  connection: RepairConnection,
  { predicate, repair }: LockedBackfillBatchOptions,
) => {
  let candidates: { id: string }[] = [];
  return await untilEmpty(async () => {
    if (candidates.length === 0) {
      candidates = v.parse(
        candidateRows,
        await boundedRepairTransaction(
          connection,
          async () =>
            await connection.query(
              `SELECT i.id FROM public.invoices i WHERE ${predicate} ORDER BY i.id LIMIT $1`,
              [BATCH_SIZE],
            ),
        ),
      );
    }
    const next = candidates.shift();
    if (next === undefined) {
      return [];
    }
    await lockedBackfillBatch(connection, {
      predicate: `i.id = '${next.id}'::uuid AND ${predicate}`,
      repair,
    });
    // Not what was repaired: a candidate that stopped being one says nothing
    // about the others.
    return [next];
  });
};
