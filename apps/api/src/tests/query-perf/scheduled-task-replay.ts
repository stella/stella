import { Panic, panic, Result } from "better-result";
import { TransactionRollbackError } from "drizzle-orm";

import type { TransactionOf } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type {
  SchedulerJob,
  SchedulerTask,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  explainCapturedStatement,
  indexSearchesOf,
  metricsFromPlan,
  type QueryPerfMetrics,
  sumMetrics,
} from "./measurement";
import { discardedRows, wholeTableReads } from "./plan-analyzer";
import {
  type CapturedStatement,
  classifyMeasuredStatement,
} from "./scheduled-run";
import {
  applyPlannerSettings,
  QUERY_PERF_CONNECTION_SETTINGS,
} from "./settings";
import {
  assertMeasurementOutcome,
  capturedStatementQuery,
} from "./statement-measurement";

type RollbackMeasurementOptions = {
  database: GatedTestDb;
  run: (tx: TransactionOf<GatedTestDb>) => Promise<void>;
};

const rollbackMeasurement = async ({
  database,
  run,
}: RollbackMeasurementOptions) => {
  const outcome = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (tx) => {
        await run(tx);
        tx.rollback();
      }),
    catch: (error: unknown) => error,
  });
  if (Result.isError(outcome) && Panic.is(outcome.error)) {
    throw outcome.error;
  }
  if (Result.isOk(outcome)) {
    panic("A measurement must finish by rolling its transaction back");
  }
  if (!(outcome.error instanceof TransactionRollbackError)) {
    panic(`A measured run failed: ${String(outcome.error)}`, outcome.error);
  }
};

const CONTROL_KEYWORDS = new Set([
  "begin",
  "commit",
  "rollback",
  "savepoint",
  "release",
  "set",
  "reset",
  "show",
]);
const STATEMENT_KEYWORDS = new Set([
  "select",
  "with",
  "insert",
  "update",
  "delete",
]);

type ScheduledTaskReplayOptions = {
  openClient: GatedTestClientScope["openClient"];
  /** What the measured job is called in failures. */
  label: string;
  task: SchedulerTask;
  /** The slot the run is due for and claimed at. */
  now: Date;
  /** The leased row of a job that keeps its place in it, already stored. */
  job?: SchedulerJob;
};

/**
 * Run a registered writing task once inside a rolled-back transaction while
 * recording its statements, then replay those statements in order under
 * `EXPLAIN (ANALYZE, BUFFERS)`, rolled back too, and sum what its reads and
 * its writes touched and the rows they read and discarded.
 */
export const measureScheduledTaskReplay = async ({
  openClient,
  label,
  task,
  now,
  job,
}: ScheduledTaskReplayOptions) => {
  const captured: CapturedStatement[] = [];
  let recording = false;
  const { db } = openClient({
    connection: QUERY_PERF_CONNECTION_SETTINGS,
    logger: {
      logQuery: (text, params) => {
        if (recording) {
          captured.push({ text, params });
        }
      },
    },
  });
  await rollbackMeasurement({
    database: db,
    run: async (tx) => {
      recording = true;
      const outcome = await task(
        asTestRaw<SchedulerTaskContext>({
          // The task's transactions nest under the measured one, each with a
          // lock history of its own: in a real run they are separate
          // transactions, so no lock order holds between them.
          db: {
            delete: tx.delete.bind(tx),
            select: tx.select.bind(tx),
            transaction: tx.transaction.bind(tx),
            update: tx.update.bind(tx),
          },
          dueAt: DueSlot.of({ nextRunAt: now, lockedAt: now }),
          job,
          payload: job?.payload,
          logger,
          runId: createSafeId<"schedulerJobRun">(),
          // A continuation is a later run's work, measured as its own run.
          scheduleContinuation: () => undefined,
          signal: new AbortController().signal,
        }),
      );
      recording = false;
      assertMeasurementOutcome(label, outcome);
    },
  });
  const statements = captured.filter(({ text }) => {
    const keyword = text.trim().split(/\s+/u).at(0)?.toLowerCase() ?? "";
    if (CONTROL_KEYWORDS.has(keyword)) {
      return false;
    }
    if (!STATEMENT_KEYWORDS.has(keyword)) {
      panic(`Unmeasured ${label} statement kind: ${keyword}`);
    }
    return true;
  });
  if (statements.length === 0) {
    panic(`${label} measurement captured no SQL`);
  }
  const measured: {
    kind: "read" | "write";
    metrics: QueryPerfMetrics;
    indexSearches: number;
    discardedRows: number;
    writtenRows: number;
    wholeTableReads: string[];
  }[] = [];
  await rollbackMeasurement({
    database: db,
    run: async (tx) => {
      await applyPlannerSettings(tx);
      for (const statement of statements) {
        // db-await-in-loop: replay one run's captured statements in their original order, inside a rolled-back transaction.
        const plan = await explainCapturedStatement(
          tx,
          capturedStatementQuery(statement),
          statement.text,
        );
        measured.push({
          ...classifyMeasuredStatement({
            statement: statement.text,
            plan: plan.Plan,
          }),
          metrics: metricsFromPlan(plan),
          indexSearches: indexSearchesOf(plan.Plan),
          discardedRows: discardedRows(plan.Plan),
          wholeTableReads: wholeTableReads(plan.Plan),
        });
      }
    },
  });
  const metricsOf = (kind?: "read" | "write") =>
    sumMetrics(
      measured
        .filter((statement) => kind === undefined || statement.kind === kind)
        .map(({ metrics }) => metrics),
    );
  return {
    metrics: metricsOf(),
    readMetrics: metricsOf("read"),
    readIndexSearches: measured
      .filter(({ kind }) => kind === "read")
      .reduce((total, { indexSearches }) => total + indexSearches, 0),
    writeMetrics: metricsOf("write"),
    discardedRows: measured.reduce(
      (total, statement) => total + statement.discardedRows,
      0,
    ),
    writtenRows: measured.reduce(
      (total, { writtenRows }) => total + writtenRows,
      0,
    ),
    wholeTableReads: [
      ...new Set(measured.flatMap((statement) => statement.wholeTableReads)),
    ].toSorted(),
    statements: statements.length,
  };
};
