import { panic, Result, TaggedError } from "better-result";

import type { IngestionTransactionRunner } from "../lib/replay-safe-ingestion";
import { setSharedQueryTimeouts } from "./shared-pool-timeouts";

export type IndicatorQuery = (
  statement: string,
  parameters?: readonly (string | number | null)[],
) => Promise<readonly unknown[]>;

type BoundedIndicatorQueryOptions<Transaction> = {
  runInTransaction: IngestionTransactionRunner<Transaction>;
  transactionQuery: (tx: Transaction) => IndicatorQuery;
  readTimeoutMs: number;
};

/**
 * A logical indicator timeout cannot cancel SQL. Each read therefore owns a
 * short transaction with a server-side budget, and settle waits for cancellation
 * and rollback before the shared session can start a batch transaction.
 */
export const createBoundedIndicatorQuery = <Transaction>({
  runInTransaction,
  transactionQuery,
  readTimeoutMs,
}: BoundedIndicatorQueryOptions<Transaction>) => {
  if (!Number.isFinite(readTimeoutMs) || readTimeoutMs <= 0) {
    panic("Indicator read timeout must be finite and positive");
  }
  let pending = Promise.resolve();
  const query: IndicatorQuery = async (statement, parameters) => {
    // The online repair session is reserved: its catalog reads cannot open
    // overlapping transactions even when indicators are evaluated together.
    const read = pending.then(
      async () =>
        await runInTransaction(async (tx) => {
          const execute = transactionQuery(tx);
          await setSharedQueryTimeouts(execute, {
            statementTimeoutMs: Math.ceil(readTimeoutMs),
          });
          return await execute(statement, parameters);
        }),
    );
    // Failure still rejects read; this tail only tracks when cleanup finished.
    pending = Result.tryPromise(async () => await read).then(() => undefined);
    return await read;
  };
  return { query, settle: async () => await pending };
};

const INDICATOR_WARNING_INTERVAL_MS = 10 * 60_000;
const indicatorWarnings = new Map<string, number>();

export const resetIndicatorWarningsForTesting = () => {
  indicatorWarnings.clear();
};

export type IndicatorFailureCause =
  | "function_missing"
  | "execute_denied"
  | "owner_lacks_visibility"
  | "target_access_denied"
  | "ebs_signal_unconfigured"
  | "population_backlog_unread"
  | "read_error";

/** The causes a right decides: no wait changes them. */
const DENIED_CAUSES: ReadonlySet<IndicatorFailureCause> = new Set([
  "execute_denied",
  "owner_lacks_visibility",
  "target_access_denied",
]);

export const isDeniedIndicatorCause = (cause: IndicatorFailureCause): boolean =>
  DENIED_CAUSES.has(cause);

/**
 * The database refused the reading, so it says nothing of the load. The
 * message carries the server's own words, which name the role or the function.
 */
export class LoadIndicatorsDeniedError extends TaggedError(
  "LoadIndicatorsDeniedError",
)<{
  message: string;
  failureCause: IndicatorFailureCause;
  cause: unknown;
}> {}

export type IndicatorWarningReporter = (
  event: "database_load_gate.indicators_unavailable",
  attributes: { failureCause: IndicatorFailureCause; sqlState?: string },
) => void;

type IndicatorWarningOptions = {
  failureCause: IndicatorFailureCause;
  now: number;
  sqlState?: string;
  warn: IndicatorWarningReporter;
};

export const warnIndicatorFailure = ({
  failureCause,
  now,
  sqlState,
  warn,
}: IndicatorWarningOptions) => {
  const previous = indicatorWarnings.get(failureCause);
  if (
    previous !== undefined &&
    now - previous < INDICATOR_WARNING_INTERVAL_MS
  ) {
    return;
  }
  indicatorWarnings.set(failureCause, now);
  warn("database_load_gate.indicators_unavailable", {
    failureCause,
    ...(sqlState === undefined ? {} : { sqlState }),
  });
};
