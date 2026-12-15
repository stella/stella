import { panic } from "better-result";
import {
  type Logger,
  type SQL,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import { databaseRelations } from "@/api/db/database-relations";
import type { TransactionOf } from "@/api/db/scoped";
import { setSharedQueryTimeouts } from "@/api/db/shared-pool-timeouts";
import { createDatabase } from "@/api/db/sql-client";
import type { Transaction } from "@/api/db/types";
import { storedCoverageAnswerReadable } from "@/api/handlers/case-law/decisions/coverage";
import { computeCaseLawCoverageAnswer } from "@/api/handlers/case-law/decisions/coverage-computation";
import { createSafeId } from "@/api/lib/branded-types";
import { resetLocalCaseLawConfigForTesting } from "@/api/lib/case-law/local-case-law-config";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { READ_COMMITTED_BEGIN } from "@/api/lib/db/raw-transaction";
import { QUERY_PERF_WRITING_FUNCTIONS } from "@/api/lib/db/read-budgets";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import { createSchedulerTaskRegistry } from "@/api/lib/scheduler/registry";
import { createCaseLawCoverageRefreshTask } from "@/api/lib/scheduler/tasks/case-law-coverage-refresh";
import {
  BACKFILL_CASE_LAW_PROVISION_STATE_TASK,
  createCaseLawProvisionStateBackfillTask,
} from "@/api/lib/scheduler/tasks/case-law-provision-state-backfill";
import type { DataExportMaintenanceDependencies } from "@/api/lib/scheduler/tasks/data-export-maintenance";
import { createLegislationExpressionIdBackfill } from "@/api/lib/scheduler/tasks/legislation-expression-id-backfill";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { isRecord } from "@/api/lib/type-guards";
import type { ExplainPlanDocument } from "@/api/tests/explain-as-stella";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  calledFunctions,
  explainOwnerStatementWork,
  indexSearchesOf,
  leadingKeyword,
  mayWriteStatement,
  metricsFromPlan,
  type QueryPerfMetrics,
  sumMetrics,
} from "./measurement";
import { QUERY_PERF_OWNER_DEADLINES } from "./owner-deadlines";
import {
  analyzePlan,
  exceedsScaledTimeAllowance,
  type PlanViolation,
  relationRowsVisited,
  scaledTimeViolations,
} from "./plan-analyzer";
import {
  assertCapturedJobStatements,
  combineSettled,
  flushStatisticsAtTransactionEnd,
  settleMeasuredLayout,
  type TouchedTable,
  transactionChangedTables,
} from "./replay-state";
import { withQueryPerfRollback, withQueryPerfRollbackWhen } from "./rollback";
import { confirmedExecutionTimes, median } from "./sampling";
import {
  applyPlannerSettings,
  assertPlannerSettings,
  QUERY_PERF_CONNECTION_SETTINGS,
} from "./settings";
import {
  assertMeasurementOutcome,
  measureJobStatements,
} from "./statement-measurement";

export type CapturedStatement = {
  text: string;
  params: readonly unknown[];
  writtenRows?: number;
};
type MeasuredStatement = {
  actualRows: number;
  indexSearches: number;
  kind: "read" | "write";
  metrics: QueryPerfMetrics;
  planViolations: PlanViolation[];
  queuedExportRead: ReturnType<typeof queuedExportReadWork>;
  queuedReadPlan: PlanNode | undefined;
  /** Rows the kept sample read and changed in user tables; 0 for a read. */
  rowsTouched: number;
  statement: string;
  writtenRows: number;
};

type PlanNode = Record<string, unknown>;

/** The captured query supplies its page bound, including readCursorPage's lookahead. */
export const queuedExportReadWork = ({
  text,
  params,
  plan,
}: {
  text: string;
  params: readonly unknown[];
  plan: PlanNode;
}) => {
  if (!text.includes('"queued_export_keys"')) {
    return undefined;
  }
  const parameter = /\blimit\s+\$(\d+)\s*;?\s*$/iu.exec(text)?.at(1);
  const parameterIndex = Number(parameter) - 1;
  const lookaheadLimit =
    Number.isSafeInteger(parameterIndex) && parameterIndex >= 0
      ? params.at(parameterIndex)
      : undefined;
  if (
    typeof lookaheadLimit !== "number" ||
    !Number.isSafeInteger(lookaheadLimit) ||
    lookaheadLimit <= 0
  ) {
    return panic("Queued export read has no positive bound parameter");
  }
  return {
    lookaheadLimit,
    rowsVisited: relationRowsVisited(plan, "organization_data_exports"),
  };
};

const childPlans = (node: PlanNode): readonly PlanNode[] => {
  const plans = node["Plans"];
  return Array.isArray(plans)
    ? plans.filter(
        (plan): plan is PlanNode => typeof plan === "object" && plan !== null,
      )
    : [];
};

const modifyingNodes = (node: PlanNode): readonly PlanNode[] => [
  ...(node["Node Type"] === "ModifyTable" ? [node] : []),
  ...childPlans(node).flatMap(modifyingNodes),
];

const writtenRowsFromNode = (node: PlanNode) => {
  if (node["Operation"] === "Insert" && "Conflict Resolution" in node) {
    const inserted = node["Tuples Inserted"];
    const conflicts = node["Conflicting Tuples"];
    const filtered = node["Rows Removed by Conflict Filter"] ?? 0;
    if (
      typeof inserted !== "number" ||
      typeof conflicts !== "number" ||
      typeof filtered !== "number"
    ) {
      return panic("Conflict insert plan has no numeric row counters");
    }
    switch (node["Conflict Resolution"]) {
      case "NOTHING":
        return inserted;
      case "UPDATE":
        return inserted + conflicts - filtered;
      default:
        return panic("Conflict insert plan has an unknown resolution");
    }
  }
  const input = childPlans(node).find(
    (child) => child["Parent Relationship"] === "Outer",
  );
  const rows = input?.["Actual Rows"];
  const loops = input?.["Actual Loops"] ?? 1;
  return typeof rows === "number" && typeof loops === "number"
    ? rows * loops
    : panic("Row-changing plan has no numeric input row count");
};

/** One classifier owns direct writes and SELECT-callable writing routines. */
export const classifyMeasuredStatement = ({
  statement,
  plan,
  nestedPlans = [],
  observedWrittenRows,
}: {
  statement: string;
  plan: PlanNode;
  nestedPlans?: readonly PlanNode[];
  observedWrittenRows?: number;
}) => {
  const changes = [plan, ...nestedPlans].flatMap(modifyingNodes);
  const callsKnownWriter = calledFunctions(statement).some((name) =>
    QUERY_PERF_WRITING_FUNCTIONS.has(name),
  );
  const kind =
    changes.length > 0 || callsKnownWriter
      ? ("write" as const)
      : ("read" as const);
  if (kind === "write" && !mayWriteStatement(statement)) {
    // Only statements that may write have their rows counted, so a write
    // this misses would escape the write scale check.
    return panic(
      "A statement whose text cannot write changed rows; teach mayWriteStatement its form",
      statement.slice(0, 160),
    );
  }
  return {
    kind,
    writtenRows:
      changes.length === 0 && kind === "write"
        ? (observedWrittenRows ?? 0)
        : changes.reduce((total, node) => total + writtenRowsFromNode(node), 0),
  };
};

const SESSION_KEYWORDS: ReadonlySet<string> = new Set(["set", "reset", "show"]);
/**
 * Leading keywords of transaction control. The capture maps these to
 * savepoints and the measurement leaves them out, so both read this one set.
 */
const TRANSACTION_KEYWORDS: ReadonlySet<string> = new Set([
  "abort",
  "begin",
  "commit",
  "end",
  "lock",
  "release",
  "rollback",
  "savepoint",
  "start",
]);

export const isTransactionControl = (text: string) =>
  TRANSACTION_KEYWORDS.has(leadingKeyword(text));

const DDL_KEYWORDS: ReadonlySet<string> = new Set([
  "alter",
  "comment",
  "create",
  "drop",
  "grant",
  "revoke",
  "truncate",
]);

export const statementsForMeasurement = (
  jobId: string,
  captured: readonly CapturedStatement[],
): CapturedStatement[] =>
  captured.filter(({ text }) => {
    const keyword = leadingKeyword(text);
    if (SESSION_KEYWORDS.has(keyword) || isTransactionControl(text)) {
      return false;
    }
    if (DDL_KEYWORDS.has(keyword)) {
      return panic(`${jobId} issued unmeasurable DDL: ${text}`);
    }
    return keyword !== "";
  });

/** A captured statement as a Drizzle query with the same bound parameters. */
const asQuery = ({ text, params }: CapturedStatement): SQL => {
  const parts = text.split(/\$(\d+)/u);
  const chunks = parts.map((part, index) => {
    if (index % 2 === 0) {
      return sql.raw(part);
    }
    const position = Number(part) - 1;
    if (position < 0 || position >= params.length) {
      return panic(`Captured statement names missing parameter $${part}`);
    }
    // One bound value each, as captured: an array stays one array parameter.
    return sql.param(params[position]);
  });
  return sql.join(chunks, sql.raw(""));
};

class CapturedRunRollbackError extends Error {
  override readonly name = "CapturedRunRollbackError";
}

type CaptureSavepoint = { harnessName: string; jobName: string | undefined };

/** Keeps transaction control issued by a captured job inside the capture transaction. */
const captureConnection = (
  transactionClient: { unsafe: (query: string, params?: unknown[]) => unknown },
  captured: CapturedStatement[],
) => {
  const savepoints: CaptureSavepoint[] = [];
  let nextSavepoint = 0;
  const createSavepoint = (jobName?: string) => {
    const harnessName = `query_perf_capture_${String(nextSavepoint)}`;
    nextSavepoint += 1;
    savepoints.push({ harnessName, jobName });
    return `SAVEPOINT ${harnessName}`;
  };
  const topSavepoint = (statement: string) =>
    savepoints.at(-1) ??
    panic(`Captured job ended a transaction it did not begin: ${statement}`);
  const namedSavepoint = (name: string, statement: string) => {
    const index = savepoints.findLastIndex(
      ({ jobName }) => jobName?.toLowerCase() === name.toLowerCase(),
    );
    if (index === -1) {
      return panic(`Captured job named an unknown savepoint: ${statement}`);
    }
    return {
      index,
      savepoint:
        savepoints.at(index) ?? panic("Captured savepoint stack is invalid"),
    };
  };
  const mapTransactionControl = (statement: string) => {
    const keyword = leadingKeyword(statement);
    if (
      !isTransactionControl(statement) &&
      keyword !== "prepare" &&
      keyword !== "set"
    ) {
      return statement;
    }
    const normalized = statement
      .replaceAll(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/gu, "")
      .replaceAll(/;\s*$/gu, "")
      .trim();
    if (
      normalized.toUpperCase() === READ_COMMITTED_BEGIN ||
      /^(?:begin|start\s+transaction)(?:\s+(?:work|transaction))?$/iu.test(
        normalized,
      )
    ) {
      return createSavepoint();
    }
    if (/^(?:commit|end)(?:\s+(?:work|transaction))?$/iu.test(normalized)) {
      const { harnessName } = topSavepoint(statement);
      savepoints.pop();
      return `RELEASE SAVEPOINT ${harnessName}`;
    }
    if (/^rollback(?:\s+(?:work|transaction))?$/iu.test(normalized)) {
      const { harnessName } = topSavepoint(statement);
      savepoints.pop();
      return `ROLLBACK TO SAVEPOINT ${harnessName}`;
    }
    const savepoint = /^savepoint\s+([^\s]+)$/iu.exec(normalized);
    if (savepoint !== null) {
      return createSavepoint(
        savepoint.at(1) ??
          panic(`Captured SAVEPOINT has no name: ${statement}`),
      );
    }
    const release = /^release(?:\s+savepoint)?\s+([^\s]+)$/iu.exec(normalized);
    if (release !== null) {
      const { index, savepoint: target } = namedSavepoint(
        release.at(1) ?? panic(`Captured RELEASE has no name: ${statement}`),
        statement,
      );
      savepoints.splice(index);
      return `RELEASE SAVEPOINT ${target.harnessName}`;
    }
    const rollbackTo =
      /^rollback(?:\s+(?:work|transaction))?\s+to(?:\s+savepoint)?\s+([^\s]+)$/iu.exec(
        normalized,
      );
    if (rollbackTo !== null) {
      const { index, savepoint: target } = namedSavepoint(
        rollbackTo.at(1) ??
          panic(`Captured ROLLBACK TO has no name: ${statement}`),
        statement,
      );
      savepoints.splice(index + 1);
      return `ROLLBACK TO SAVEPOINT ${target.harnessName}`;
    }
    if (
      /^(?:abort|prepare\s+transaction|commit\s+prepared|rollback\s+prepared|set\s+transaction|set\s+session\s+characteristics\s+as\s+transaction)\b/iu.test(
        normalized,
      )
    ) {
      return panic(
        `Captured job issued unsupported transaction control: ${statement}`,
      );
    }
    return statement;
  };
  return {
    assertBalanced: () => {
      if (savepoints.length !== 0) {
        panic("Captured job left a transaction or savepoint open");
      }
    },
    unsafe: async (query: string, params: readonly unknown[] = []) => {
      const capturedStatement: CapturedStatement = { text: query, params };
      captured.push(capturedStatement);
      const result: unknown = await transactionClient.unsafe(
        mapTransactionControl(query),
        [...params],
      );
      if (
        calledFunctions(query).some((name) =>
          QUERY_PERF_WRITING_FUNCTIONS.has(name),
        ) &&
        Array.isArray(result)
      ) {
        const rows: readonly unknown[] = result;
        const row = rows.at(0);
        if (isRecord(row)) {
          const value = Object.values(row).at(0);
          if (typeof value === "number") {
            capturedStatement.writtenRows = value;
          }
        }
      }
      return result;
    },
  };
};

/**
 * Metrics and findings for one scheduled statement from every sample it
 * took. Every sample's plan is analysed for its shape; the execution time
 * that the run's metrics carry is the same median that decides the
 * scaled-time finding. Buffers come from `plan`, the sample whose
 * classification the statement reports.
 */
export const sampledStatementFindings = ({
  plan,
  plans,
  executionTimesMs,
  owner,
  ownerDeadlineMs,
  statement,
}: {
  plan: ExplainPlanDocument;
  plans: readonly ExplainPlanDocument[];
  executionTimesMs: readonly number[];
  owner: string;
  ownerDeadlineMs: number | undefined;
  statement: string;
}) => ({
  indexSearches: indexSearchesOf(plan.Plan),
  metrics: {
    sharedBlocks: metricsFromPlan(plan).sharedBlocks,
    executionTimeMs: median(executionTimesMs),
  },
  planViolations: [
    ...plans.flatMap((document) =>
      analyzePlan({
        document,
        owner,
        ownerDeadlineMs,
        statement,
        profileId: "corpus",
      }),
    ),
    ...scaledTimeViolations({
      document: plan,
      executionTimesMs,
      owner,
      ownerDeadlineMs,
      statement,
      profileId: "corpus",
    }),
  ],
});

export const measureScheduledStatementsInOrder = async ({
  database,
  jobId,
  readBudgetId,
  captured,
}: {
  database: GatedTestDb;
  jobId: string;
  readBudgetId: keyof typeof QUERY_PERF_OWNER_DEADLINES;
  captured: readonly CapturedStatement[];
}) => {
  const reads = statementsForMeasurement(jobId, captured);
  if (reads.length === 0) {
    return panic(`${jobId} issued no statement to measure`);
  }
  let statements: MeasuredStatement[] = [];
  await database
    .transaction(async (tx) => {
      await applyPlannerSettings(tx);
      const measured: MeasuredStatement[] = [];
      const ownerDeadlineMs = QUERY_PERF_OWNER_DEADLINES[readBudgetId];
      const overAllowance = (executionTimeMs: number) =>
        exceedsScaledTimeAllowance(executionTimeMs, ownerDeadlineMs);
      for (const statement of reads) {
        const query = asQuery(statement);
        const explain = async (owner: TransactionOf<GatedTestDb>) =>
          await explainOwnerStatementWork(owner, query, statement.text);
        const timeOf = (document: ExplainPlanDocument) =>
          metricsFromPlan(document).executionTimeMs;
        // db-await-in-loop: replay preserves the job's statement order and state transitions.
        const first = await withQueryPerfRollbackWhen(tx, explain, (sample) =>
          overAllowance(timeOf(sample.plan)),
        );
        // A first sample within the allowance keeps its effects. Otherwise
        // it rolled back, and only the last confirmation sample keeps them,
        // so the statements after it replay against the same state. The rows
        // touched are the kept sample's own.
        let { plan, rowsTouched } = first.value;
        const plans = [first.value.plan];
        // db-await-in-loop: confirmation samples run in statement order before the next statement.
        const executionTimesMs = await confirmedExecutionTimes({
          first: timeOf(first.value.plan),
          overAllowance,
          resample: async (last) => {
            const sample = last
              ? await explain(tx)
              : await withQueryPerfRollback(tx, explain);
            plans.push(sample.plan);
            if (last) {
              ({ plan, rowsTouched } = sample);
            }
            return timeOf(sample.plan);
          },
        });
        const actualRows = plan.Plan["Actual Rows"];
        if (typeof actualRows !== "number") {
          panic(`${jobId} statement plan has no numeric Actual Rows`);
        }
        const normalized = statement.text
          .replaceAll(/\s+/gu, " ")
          .slice(0, 160);
        const classification = classifyMeasuredStatement({
          statement: statement.text,
          plan: plan.Plan,
          ...(statement.writtenRows === undefined
            ? {}
            : { observedWrittenRows: statement.writtenRows }),
        });
        const queuedExportRead = queuedExportReadWork({
          ...statement,
          plan: plan.Plan,
        });
        measured.push({
          actualRows,
          ...classification,
          ...sampledStatementFindings({
            plan,
            plans,
            executionTimesMs,
            owner: jobId,
            ownerDeadlineMs,
            statement: normalized,
          }),
          queuedExportRead,
          queuedReadPlan:
            queuedExportRead === undefined ? undefined : plan.Plan,
          rowsTouched,
          statement: normalized,
        });
      }
      await assertPlannerSettings(tx, "owner");
      statements = measured;
      tx.rollback();
    })
    .catch((error: unknown) => {
      if (error instanceof TransactionRollbackError) {
        return;
      }
      throw error;
    });
  return statements;
};

const summarizeScheduledRun = (
  statements: readonly Omit<MeasuredStatement, "actualRows">[],
) => {
  const readMetrics = sumMetrics(
    statements
      .filter(({ kind }) => kind === "read")
      .map(({ metrics }) => metrics),
  );
  const writeMetrics = sumMetrics(
    statements
      .filter(({ kind }) => kind === "write")
      .map(({ metrics }) => metrics),
  );
  let readIndexSearches = 0;
  for (const { indexSearches, kind } of statements) {
    readIndexSearches += kind === "read" ? indexSearches : 0;
  }
  return {
    metrics: sumMetrics(statements.map(({ metrics }) => metrics)),
    readIndexSearches,
    readMetrics,
    writeMetrics,
    writeRowsTouched: statements.reduce(
      (total, { kind, rowsTouched }) =>
        total + (kind === "write" ? rowsTouched : 0),
      0,
    ),
    writtenRows: statements.reduce(
      (total, statement) => total + statement.writtenRows,
      0,
    ),
    planViolations: statements.flatMap(({ planViolations }) => planViolations),
    statements,
  };
};

/**
 * Pages one run of a declared job reads. The job's registered task runs once
 * against the fixture through a client that records every statement it
 * issues; each recorded read is then analyzed in one transaction under the
 * committed planner settings, and the run costs the sum. Measuring the task
 * rather than a hand-kept list of its statements means a statement added to
 * the job is measured without anyone registering it.
 *
 * Both passes roll back once complete, so the fixture remains unchanged.
 */
const measureBackfillJobRun = async ({
  database,
  openClient,
  jobId,
  task: taskName,
}: {
  database: GatedTestDb;
  openClient: GatedTestClientScope["openClient"];
  jobId: string;
  task: string;
}) => {
  const job =
    DECLARED_SCHEDULER_JOBS.find(({ id }) => id === jobId) ??
    panic(`No declared scheduler job ${jobId}`);
  if (job.task !== taskName) {
    return panic(`${jobId} runs ${job.task}, not ${taskName}`);
  }
  const readBudgetId =
    typeof job.reads === "object"
      ? job.reads.budget
      : panic(`${jobId} has no measured read budget`);
  const captured: CapturedStatement[] = [];
  let recording = true;
  const logger: Logger = {
    logQuery: (text, params) => {
      if (recording) {
        captured.push({ text, params });
      }
    },
  };
  const { sql: rawClient } = openClient({
    connection: QUERY_PERF_CONNECTION_SETTINGS,
  });
  const runId = Bun.randomUUIDv7();
  // The size's layout: what its seed and earlier jobs wrote is rewritten.
  const settledLayout = await settleMeasuredLayout(database);
  let touched: TouchedTable[] = [];
  const committed = await rawClient
    .begin(async (transactionClient) => {
      const capturedConnection = captureConnection(transactionClient, captured);
      const db = createDatabase({
        client: transactionClient,
        relations: databaseRelations,
        logger,
      });
      db.transaction = async (work) =>
        await new Promise((resolve, reject) => {
          Promise.resolve(Reflect.apply(work, undefined, [db]))
            .then(resolve)
            .catch(reject);
        });
      const task =
        job.task === BACKFILL_CASE_LAW_PROVISION_STATE_TASK
          ? createCaseLawProvisionStateBackfillTask({
              withConnection: async (_options, work) =>
                await work({
                  connection: {
                    unsafe: capturedConnection.unsafe,
                  },
                  setTransactionBudget: async ({
                    lockTimeout,
                    statementTimeout,
                  }) => {
                    await setSharedQueryTimeouts(capturedConnection.unsafe, {
                      lockTimeoutMs: lockTimeout,
                      statementTimeoutMs: statementTimeout,
                    });
                  },
                }),
              readVerdict: async () =>
                await Promise.resolve({
                  kind: "normal",
                  signals: [],
                }),
              observeStatus: noopTask,
              sleep: async () => await Promise.resolve(),
            })
          : createLegislationExpressionIdBackfill({
              readVerdict: async () =>
                await Promise.resolve(QUERY_PERF_ADMISSION),
              observeStatus: noopTask,
            });
      const outcome = await task(
        asTestRaw<SchedulerTaskContext>({
          db,
          job: { id: job.id, task: job.task },
          payload: null,
          runId,
          signal: new AbortController().signal,
          scheduleContinuation: noopTask,
          logger: {
            debug: noopTask,
            error: noopTask,
            info: noopTask,
            warn: noopTask,
          },
        }),
      );
      assertMeasurementOutcome(jobId, outcome);
      capturedConnection.assertBalanced();
      // The measurement's own reads are not the job's statements.
      recording = false;
      touched = await transactionChangedTables(db);
      await flushStatisticsAtTransactionEnd(db);
      throw new CapturedRunRollbackError();
    })
    .then(() => true)
    .catch((error: unknown) => {
      if (!(error instanceof CapturedRunRollbackError)) {
        throw error;
      }
      return false;
    });
  if (committed) {
    panic(`${jobId} capture transaction committed`);
  }
  assertCapturedJobStatements(jobId, captured);
  const settledCapture = await settleMeasuredLayout(database, touched);
  const statements = await measureScheduledStatementsInOrder({
    database,
    jobId,
    readBudgetId,
    captured,
  });
  const settledReplay = await settleMeasuredLayout(database, touched);
  return {
    ...summarizeScheduledRun(statements),
    ...combineSettled(settledLayout, settledCapture, settledReplay),
  };
};

/** Lend fixture transactions through the aggregate savepoint owner. */
export const scheduledMeasurementDatabase = (
  tx: Pick<Transaction, "execute" | "transaction">,
) => ({
  transaction: async <T>(run: (child: Transaction) => Promise<T>) =>
    await withAggregateSavepoint(tx, run),
});

const noopTask = () => undefined;

/**
 * The load governor's admission for a measured run. The governor holds work
 * in its configured busy windows, and held work issues only its own
 * bookkeeping, so the measurement admits explicitly and the time of day
 * cannot decide whether the measured work happens.
 */
export const QUERY_PERF_ADMISSION = {
  kind: "normal",
  signals: [],
} as const satisfies Verdict;

/** Measure the registered task's actual statements without replaying its results. */
export const measureScheduledJobRun = async ({
  database,
  openClient,
  jobId,
  task: taskName,
  dataExportMaintenance,
  admission = QUERY_PERF_ADMISSION,
  now = new Date("2026-01-10T12:00:00Z"),
}: {
  database: GatedTestDb;
  openClient?: GatedTestClientScope["openClient"];
  jobId: string;
  task: string;
  /** The governor's verdict; a test passes a hold to prove the measurement notices one. */
  admission?: Verdict;
  dataExportMaintenance?: DataExportMaintenanceDependencies;
  now?: Date;
}) => {
  const job =
    DECLARED_SCHEDULER_JOBS.find(({ id }) => id === jobId) ??
    panic(`No declared scheduler job ${jobId}`);
  if (job.task !== taskName) {
    return panic(`${jobId} runs ${job.task}, not ${taskName}`);
  }
  const readBudgetId =
    typeof job.reads === "object"
      ? job.reads.budget
      : panic(`${jobId} has no measured read budget`);
  if (
    jobId === SCHEDULER_BACKFILL_IDS.provisionState ||
    jobId === SCHEDULER_BACKFILL_IDS.expressionIds
  ) {
    if (openClient === undefined) {
      return panic(`${jobId} measurement requires its dedicated connection`);
    }
    return await measureBackfillJobRun({
      database,
      openClient,
      jobId,
      task: taskName,
    });
  }
  const task =
    createSchedulerTaskRegistry(
      noopTask,
      createCaseLawCoverageRefreshTask({
        storedAnswerReadable: storedCoverageAnswerReadable,
        compute: computeCaseLawCoverageAnswer,
        // The measured run reads every part: a run its own deadline cut short
        // on a slow machine would measure less work than the code does, so
        // its clock stands still.
        clock: () => 0,
        createRuntime: (options) =>
          createScriptBackfillRuntime({
            ...options,
            readVerdict: async () => await Promise.resolve(admission),
          }),
      }),
      noopTask,
      {
        // Likewise, the sweep's clock does not advance while it is measured.
        requestReceiptRetention: { elapsedMs: () => 0 },
        ...(dataExportMaintenance === undefined
          ? {}
          : { dataExportMaintenance }),
      },
    ).get(job.task) ?? panic(`No registered task ${job.task} for ${jobId}`);
  // The search configuration is cached for 60 s, and the scheduled jobs run
  // minutes apart, so a production run reads it cold. Every measured run does
  // too, instead of depending on what an earlier run left in the cache.
  resetPublicCaseLawConfigForTesting();
  resetLocalCaseLawConfigForTesting();
  const persistedJob = await database.query.schedulerJobs.findFirst({
    where: { id: { eq: job.id } },
  });
  const ownerDeadlineMs = QUERY_PERF_OWNER_DEADLINES[readBudgetId];
  // The job writes in place and its pages feed the write scale check: each
  // size starts from the layout its live rows decide, whatever the reseed and
  // the jobs before it wrote.
  const settledLayout = await settleMeasuredLayout(database);
  const measured = await measureJobStatements({
    label: jobId,
    database,
    overTimeAllowance: (executionTimeMs) =>
      exceedsScaledTimeAllowance(executionTimeMs, ownerDeadlineMs),
    run: async (db) =>
      await task(
        asTestRaw<SchedulerTaskContext>({
          db,
          job:
            persistedJob ??
            createLeasedSchedulerJobFixture({
              id: job.id,
              task: job.task,
              nextRunAt: now,
              payload: "payload" in job ? job.payload : null,
            }),
          payload:
            persistedJob?.payload ?? ("payload" in job ? job.payload : null),
          dueAt: DueSlot.of({ nextRunAt: now, lockedAt: now }),
          runId: createSafeId<"schedulerJobRun">(),
          signal: new AbortController().signal,
          scheduleContinuation: noopTask,
          logger: {
            debug: noopTask,
            error: noopTask,
            info: noopTask,
            warn: noopTask,
          },
        }),
      ),
  });
  if (measured.statements.length === 0) {
    return panic(`${jobId} issued no statement to measure`);
  }
  const statements = measured.statements.map(
    ({ query, plan, plans, executionTimesMs, rowsTouched }) => {
      const statement = query.text.replaceAll(/\s+/gu, " ").slice(0, 160);
      const queuedExportRead = queuedExportReadWork({
        ...query,
        plan: plan.Plan,
      });
      return {
        ...classifyMeasuredStatement({
          statement: query.text,
          plan: plan.Plan,
        }),
        ...sampledStatementFindings({
          plan,
          plans,
          executionTimesMs,
          owner: jobId,
          ownerDeadlineMs,
          statement,
        }),
        queuedExportRead,
        queuedReadPlan: queuedExportRead === undefined ? undefined : plan.Plan,
        rowsTouched,
        statement,
      };
    },
  );
  // What the run committed and its rolled-back probes left is rewritten too.
  const settledRun = await settleMeasuredLayout(database);
  return {
    ...summarizeScheduledRun(statements),
    ...combineSettled(settledLayout, settledRun),
  };
};
