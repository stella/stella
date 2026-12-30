import { Result } from "better-result";

import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { runWithPublicReadStatementTimeout } from "@/api/lib/legal-search/public-read-timeout-context";
import { LIMITS } from "@/api/lib/limits";
import { runWithinRequestLatencyCap } from "@/api/lib/load/request-latency-budget";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  getRequestContext,
  getRequestUiLocale,
} from "@/api/lib/observability/request-context";

import {
  readWithdrawnCopies,
  unreadWithdrawalStatus,
} from "./withdrawn-copies";
import { decisionReferencesIn } from "./withdrawn-copy-projection";

type ReadCopyOptions = Parameters<typeof readWithdrawnCopies>[0] & {
  snapshot?: "request" | "fresh";
};
type CopyRead = ReturnType<typeof readWithdrawnCopies>;
type RequestBatch = {
  reader: ReadCopyOptions["caseLawDb"];
  locale: ReadCopyOptions["locale"];
  references: ReadonlySet<string>;
  read: CopyRead;
};
const requestBatches = new WeakMap<object, RequestBatch[]>();

const readCopyBatch = async (options: ReadCopyOptions): CopyRead => {
  const { snapshot, ...readOptions } = options;
  const locale = options.locale ?? getRequestUiLocale();
  const references = decisionReferencesIn(options.values);
  if (options.decisionIds !== undefined) {
    for (const id of options.decisionIds) {
      references.add(id.toLowerCase());
    }
  }
  const scope = snapshot === "fresh" ? undefined : getRequestContext();
  let batches: RequestBatch[] = [];
  if (scope !== undefined) {
    const existing = requestBatches.get(scope);
    if (existing !== undefined) {
      batches = existing;
    }
  }
  let batch = batches.find(
    (candidate) =>
      candidate.reader === options.caseLawDb &&
      candidate.locale === locale &&
      [...references].every((id) => candidate.references.has(id)),
  );
  if (batch === undefined) {
    batch = {
      reader: options.caseLawDb,
      locale,
      references,
      read: readWithdrawnCopies({ ...readOptions, locale }),
    };
    batches.push(batch);
    if (scope !== undefined) {
      requestBatches.set(scope, batches);
    }
  }
  return await batch.read;
};

/** Read callbacks reject on unavailable status rather than serving unchecked copies. */
export const readWithdrawnCopyProjection = async (options: ReadCopyOptions) => {
  const read = await readCopyBatch(options);
  if (read.isErr()) {
    return abortTransaction(read.error);
  }
  return read.value;
};

/** Injected where a test reads withdrawals from its own database. */
export type ReadWithdrawnCopies = typeof readWithdrawnCopyProjection;

const statusUnread = failureSink({
  event: "case_law.withdrawal_status.unread",
  expected: [],
});
const requestsWithUnreadStatus = new WeakSet();

/**
 * For a list a person reads: a failed status read hides every copy of a
 * decision on it instead of failing the list. Never for a read whose result is
 * stored, exported or handed to a model, where the hidden words would be lost
 * or taken for the real ones; those use `readWithdrawnCopyProjection`.
 *
 * One request waits out one failed read, however many batches it makes.
 */
export const readWithdrawnCopyProjectionForList: ReadWithdrawnCopies = async (
  options,
) => {
  const scope = getRequestContext();
  const locale = options.locale ?? getRequestUiLocale();
  if (scope !== undefined && requestsWithUnreadStatus.has(scope)) {
    return unreadWithdrawalStatus(locale);
  }
  const read = await runWithPublicReadStatementTimeout(
    { budgetMs: LIMITS.caseLawWithdrawalStatusListBudgetMs },
    async () =>
      await runWithinRequestLatencyCap(
        {
          label: "case_law.withdrawal_status.list",
          budgetMs: LIMITS.caseLawWithdrawalStatusListWaitMs,
        },
        async () => await readCopyBatch(options),
      ),
  );
  if (Result.isError(read)) {
    // Graded as it stands: the list answers 200, so this record is the only
    // sign that the read is broken.
    observeFailure(read.error, {
      sink: statusUnread,
      ctx: { step: "readWithdrawnCopyProjectionForList" },
    });
    if (scope !== undefined) {
      requestsWithUnreadStatus.add(scope);
    }
    return unreadWithdrawalStatus(locale);
  }
  return read.value;
};

/** Fresh withdrawal status for a bounded maintenance batch. */
export const readWithdrawnDecisionIds = async (
  decisionIds: readonly string[],
  caseLawDb?: ReadCopyOptions["caseLawDb"],
): Promise<ReadonlySet<string>> => {
  const projection = await readWithdrawnCopyProjection({
    values: null,
    decisionIds,
    caseLawDb,
    snapshot: "fresh",
  });
  return new Set(
    decisionIds.filter((id) => projection.marker(null, id) !== null),
  );
};
