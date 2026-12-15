import { Err, isTaggedError, Ok, panic, Result } from "better-result";
import { fillPlaceholders, sql } from "drizzle-orm";
import type { PreparedQueryConfig } from "drizzle-orm/pg-core";
import { AsyncLocalStorage } from "node:async_hooks";

import type { TransactionOf } from "@/api/db/scoped";
import type { ExplainPlanDocument } from "@/api/tests/explain-as-stella";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { explainOwnerStatementWork, metricsFromPlan } from "./measurement";
import { withQueryPerfRollback } from "./rollback";
import { confirmedExecutionTimes } from "./sampling";
import {
  applyPlannerSettings,
  assertPlannerSettings,
  type PlannerOverrides,
} from "./settings";

type Statement = { text: string; params: unknown[] };

// A parenthesised query, such as `(SELECT ...) UNION ALL (SELECT ...)`, is
// classified by its first keyword.
const leadingKeyword = (text: string) =>
  /^(?:\s|\(|--[^\n]*\n|\/\*[\s\S]*?\*\/)*([a-z]+)/iu.exec(text);
const CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
  "set",
  "reset",
  "show",
  "lock",
  "savepoint",
  "release",
]);
const PLAN_KEYWORDS: ReadonlySet<string> = new Set([
  "select",
  "with",
  "values",
  "insert",
  "update",
  "delete",
]);

export const statementKind = (text: string): "control" | "plan" => {
  const match = leadingKeyword(text);
  const keyword = match?.at(1)?.toLowerCase() ?? "";
  if (CONTROL_KEYWORDS.has(keyword)) {
    return "control";
  }
  if (match && keyword === "rollback") {
    const next = leadingKeyword(text.slice(match[0].length));
    if (next?.at(1)?.toLowerCase() === "to") {
      return "control";
    }
  }
  if (PLAN_KEYWORDS.has(keyword)) {
    return "plan";
  }
  return panic(`No query-perf measurement for ${keyword || "blank"} statement`);
};

export const assertMeasurementOutcome = (label: string, value: unknown) => {
  if ((value instanceof Ok || value instanceof Err) && Result.isError(value)) {
    const error: unknown = value.error;
    const tag = isTaggedError(error) ? error._tag : "Err";
    const detail = error instanceof Error ? error.message : String(error);
    panic(`${label}: ${tag}: ${detail}`, error);
  }
};

export const capturedStatementQuery = ({
  text,
  params,
}: {
  text: string;
  params: readonly unknown[];
}) =>
  sql.join(
    text.split(/\$(\d+)/u).map((part, index) => {
      if (index % 2 === 0) {
        return sql.raw(part);
      }
      const position = Number(part) - 1;
      if (position < 0 || position >= params.length) {
        panic(`Missing statement parameter $${part}`);
      }
      return sql.param(params[position]);
    }),
    sql.raw(""),
  );

/**
 * The order operations on one transaction run in: each statement with its
 * probe, planner setup and checks, and each nested transaction from its
 * SAVEPOINT to its RELEASE or ROLLBACK TO. A nested transaction issues its
 * savepoint through the driver, outside any prepared query, so it holds its
 * parent's queue for its whole span and orders its own operations on a queue
 * of its own: no operation can fall between another's counter readings or
 * inside another's savepoint. A statement on the parent issued from inside
 * its own nested transaction would wait for that transaction to end.
 */
type ConnectionQueue = { tail: Promise<void> };

/** Run `operation` after every operation queued before it. */
const queued = async <Value>(
  queue: ConnectionQueue,
  operation: () => Promise<Value>,
): Promise<Value> => {
  const next = queue.tail.then(operation);
  // The caller receives next's rejection; later operations still run.
  queue.tail = Promise.allSettled([next]).then(() => undefined);
  return await next;
};

/** Intercept prepared queries, covering raw SQL, builders and relational reads alike. */

const instrumentSession = (
  database: Pick<GatedTestDb, "_">,
  failures: unknown[],
  before: (query: Statement) => Promise<() => void>,
  queue: ConnectionQueue,
) => {
  const session = database._.session;
  const prepare = session.prepareQuery.bind(session);
  session.prepareQuery = <T extends PreparedQueryConfig = PreparedQueryConfig>(
    ...args: Parameters<typeof session.prepareQuery>
  ) => {
    // Forward the caller's result type; it cannot be inferred from the SQL arguments.
    const prepared = prepare<T>(...args);
    const execute = prepared.execute.bind(prepared);
    prepared.execute = async (values) =>
      // Keep each probe/rollback/real-execute pair together when the job
      // issues concurrent queries on this connection.
      await queued(queue, async () => {
        const query = prepared.getQuery();
        const probe = await Result.tryPromise({
          try: async () =>
            await before({
              text: query.sql,
              params: fillPlaceholders(query.params, values ?? {}),
            }),
          catch: (error: unknown) => error,
        });
        if (Result.isError(probe)) {
          // Optional reads can recover from a rejected query. A failed
          // measurement still invalidates the run, even if the job succeeds.
          failures.push(probe.error);
          throw probe.error;
        }
        const value = await execute(values);
        probe.value();
        return value;
      });
    return prepared;
  };
  return () => {
    session.prepareQuery = prepare;
  };
};

type MeasureJobStatementsOptions<T> = {
  label: string;
  database: GatedTestDb;
  run: (database: GatedTestDb) => Promise<T>;
  /** Whether one sample exceeds the statement's scaled-time allowance and needs confirming. */
  overTimeAllowance: (executionTimeMs: number) => boolean;
  /** Planner values that differ from the file's for this measurement only. */
  plannerOverrides?: PlannerOverrides;
};

/**
 * Explain each statement immediately before its real execution, rolling back
 * only the explanation. Identity inserts can leave sequence gaps: sequences
 * are not transactional, and the job must receive its real generated id.
 */
export const measureJobStatements = async <T>({
  label,
  database,
  run,
  overTimeAllowance,
  plannerOverrides = {},
}: MeasureJobStatementsOptions<T>) => {
  // Keep EXPLAIN and planner setup outside the job's statement-ceiling
  // context. Its real queries and native transactions retain that context.
  const outsideJob = AsyncLocalStorage.snapshot();
  const failures: unknown[] = [];
  const issued: Statement[] = [];
  const executed: Statement[] = [];
  const statements: {
    query: Statement;
    plan: ExplainPlanDocument;
    /** Every sample's plan, `plan` first; confirmation samples follow it. */
    plans: ExplainPlanDocument[];
    executionTimesMs: number[];
    /** Rows the sample `plan` came from read and changed; 0 for a read. */
    rowsTouched: number;
  }[] = [];
  const measure = async (
    owner: Pick<GatedTestDb, "transaction">,
    query: Statement,
  ) =>
    await outsideJob(async () => {
      issued.push(query);
      if (statementKind(query.text) === "control") {
        return () => {
          executed.push(query);
        };
      }
      const explain = async () =>
        await withQueryPerfRollback(
          owner,
          async (savepoint) =>
            await explainOwnerStatementWork(
              savepoint,
              capturedStatementQuery(query),
              query.text,
            ),
        );
      const { plan, rowsTouched } = await explain();
      const plans = [plan];
      // Every sample rolls back; the job's own execution follows them.
      const executionTimesMs = await confirmedExecutionTimes({
        first: metricsFromPlan(plan).executionTimeMs,
        overAllowance: overTimeAllowance,
        resample: async () => {
          const sample = await explain();
          plans.push(sample.plan);
          return metricsFromPlan(sample.plan).executionTimeMs;
        },
      });
      statements.push({ query, plan, plans, executionTimesMs, rowsTouched });
      return () => {
        executed.push(query);
      };
    });
  const inTransaction = async <Value>(
    tx: TransactionOf<GatedTestDb>,
    work: (transaction: TransactionOf<GatedTestDb>) => Promise<Value>,
    queue: ConnectionQueue,
  ): Promise<Value> => {
    await queued(
      queue,
      async () =>
        await outsideJob(
          async () => await applyPlannerSettings(tx, plannerOverrides),
        ),
    );
    const nativeTransaction = tx.transaction.bind(tx);
    const restore = instrumentSession(
      tx,
      failures,
      async (query) => await measure({ transaction: nativeTransaction }, query),
      queue,
    );
    tx.transaction = async (nested) =>
      await queued(
        queue,
        async () =>
          await nativeTransaction(
            async (child) =>
              await inTransaction(child, nested, { tail: Promise.resolve() }),
          ),
      );
    try {
      const value = await work(tx);
      restore();
      await queued(
        queue,
        async () =>
          await outsideJob(
            async () =>
              await assertPlannerSettings(tx, "owner", plannerOverrides),
          ),
      );
      return value;
    } finally {
      restore();
      tx.transaction = nativeTransaction;
    }
  };
  const restore = instrumentSession(
    database,
    failures,
    async (query) =>
      await outsideJob(
        async () =>
          await database.transaction(async (tx) => {
            await applyPlannerSettings(tx, plannerOverrides);
            const after = await measure(tx, query);
            await assertPlannerSettings(tx, "owner", plannerOverrides);
            return after;
          }),
      ),
    // Pool statements: each probe takes a connection of its own.
    { tail: Promise.resolve() },
  );
  const measuredDatabase = new Proxy(database, {
    get: (source, property) => {
      if (property === "transaction") {
        const transaction: typeof database.transaction = async (work, config) =>
          await source.transaction(
            async (tx) =>
              await inTransaction(tx, work, { tail: Promise.resolve() }),
            config,
          );
        return transaction;
      }
      const value: unknown = Reflect.get(source, property, source);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]): unknown =>
        Reflect.apply(value, source, args);
    },
  });
  try {
    const value = await run(measuredDatabase);
    // A retained probe failure is the root cause of any Err it produced.
    if (failures.length > 0) {
      throw failures[0];
    }
    assertMeasurementOutcome(label, value);
    return { value, issued, executed, statements };
  } finally {
    restore();
  }
};
