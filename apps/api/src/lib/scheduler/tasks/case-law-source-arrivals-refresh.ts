import { panic, TaggedError } from "better-result";
import { DrizzleQueryError } from "drizzle-orm";

import { declareFailureClass } from "@stll/errors";

import { withLongRunningConnection } from "@/api/db/long-running-connection";
import { refreshCaseLawSourceArrivals } from "@/api/lib/case-law/source-arrivals-refresh";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export const REFRESH_CASE_LAW_SOURCE_ARRIVALS_TASK =
  "caseLaw.refreshSourceArrivals" as const;

/**
 * The recount runs in one transaction over the decision table's newest rows,
 * so its snapshot holds back vacuum there for as long as it runs. Two minutes
 * bounds that; a recount that cannot finish in it fails, and the stored rows
 * age into "unknown" rather than holding vacuum back during a bulk ingest.
 */
const REFRESH_STATEMENT_TIMEOUT_MS = 2 * 60_000;
const REFRESH_LOCK_TIMEOUT_MS = 10_000;

/** The recount stopped at its own statement budget. */
export class SourceArrivalsRefreshBudgetError extends TaggedError(
  "SourceArrivalsRefreshBudgetError",
)<{ message: string; cause: unknown }> {
  static {
    declareFailureClass(this, "pg_statement_budget_exhausted");
  }
}

/**
 * A cancel by request shares the SQLSTATE, so the server's diagnostic tells
 * the statement timeout apart.
 */
const isStatementTimeout = (error: unknown): boolean => {
  if (!isPgError(error, PG_ERROR.QUERY_CANCELED)) {
    return false;
  }
  const driver = error instanceof DrizzleQueryError ? error.cause : error;
  return (
    driver instanceof Error &&
    driver.message === "canceling statement due to statement timeout"
  );
};

/** Wraps a statement timeout of the recount; anything else is returned as is. */
export const refreshFailure = (error: unknown): unknown =>
  isStatementTimeout(error)
    ? new SourceArrivalsRefreshBudgetError({
        message: "Source arrivals recount exceeded its statement timeout",
        cause: error,
      })
    : error;

export const refreshCaseLawSourceArrivalsTask: SchedulerTask = async ({
  db: schedulerDb,
  dueAt,
  logger,
  runId,
  signal,
}) => {
  if (signal.aborted) {
    panic("SchedulerAborted");
  }
  // The claim instant, not the slot: the stored week ends when it was counted.
  const now = dueAt.claimedAtDate();
  const started = performance.now();
  const { sources } = await withLongRunningConnection(
    {
      lockTimeout: REFRESH_LOCK_TIMEOUT_MS,
      statementTimeout: REFRESH_STATEMENT_TIMEOUT_MS,
      signal,
    },
    async ({ db }) => await refreshCaseLawSourceArrivals(db, { now, signal }),
  ).catch((error: unknown) => {
    throw refreshFailure(error);
  });
  const durationMs = Math.round(performance.now() - started);
  await recordSystemAudit(
    schedulerDb,
    "system:case-law-source-arrivals-refresh",
    { subject: runId, counts: { sources } },
  );
  logger.info("scheduler.case_law_source_arrivals_refreshed", {
    "caseLawSourceArrivals.sources": sources,
    "caseLawSourceArrivals.durationMs": durationMs,
  });
};
