import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as v from "valibot";

import type { TransactionOf } from "@/api/db/scoped";
import { forceClosePool } from "@/api/db/sql-close";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  QUERY_PERF_WRITING_FUNCTIONS,
  READ_BUDGETS,
  type ReadBudgetId,
  readBudgetPages,
  type ScheduledJobReadBudgetId,
} from "@/api/lib/db/read-budgets";
import { isRecord } from "@/api/lib/type-guards";
import {
  explainAsStella,
  type ExplainPlanDocument,
} from "@/api/tests/explain-as-stella";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import {
  scanOccurrences,
  withoutAuthorizationSubplans,
} from "@/api/tests/query-plans/plan-walker";

import { analyzePlan, scaledTimeViolations } from "./plan-analyzer";
import type { QueryPerfProfileId, QueryPerfTenantProfileId } from "./profiles";
import { withQueryPerfRollback } from "./rollback";
import { median } from "./sampling";
import type { seedQueryPerf } from "./seed";
import {
  applyPlannerSettings,
  assertPlannerSettings,
  QUERY_PERF_CONNECTION_SETTINGS,
  QUERY_PERF_JIT,
} from "./settings";

const QUERY_PERF_REPETITIONS = 5;
/**
 * Execution time is only a hang guard: buffers are the budget, and wall time
 * on a shared runner is not a measurement.
 */
const QUERY_PERF_HANG_GUARD_MS = 10_000;
/** Markers need a material improvement before noisy boundary results remove them. */
export const OVER_BUDGET_REMOVAL_BAND = 0.15;
export type QueryPerfMetrics = {
  sharedBlocks: number;
  executionTimeMs: number;
};

export const sharedBlockSampleProblem = (
  owner: string,
  samples: readonly QueryPerfMetrics[],
) => {
  const blocks = samples.map(({ sharedBlocks }) => sharedBlocks);
  const first = blocks.at(0);
  return first !== undefined && blocks.every((value) => value === first)
    ? undefined
    : `${owner} produced non-deterministic shared-block samples: ${blocks.join(", ")}`;
};

/** A scheduled run costs every statement's buffers and execution time. */
export const sumMetrics = (
  measurements: readonly QueryPerfMetrics[],
): QueryPerfMetrics => {
  let sharedBlocks = 0;
  let executionTimeMs = 0;
  for (const measured of measurements) {
    sharedBlocks += measured.sharedBlocks;
    executionTimeMs += measured.executionTimeMs;
  }
  return { sharedBlocks, executionTimeMs };
};

export const metricsFromPlan = (
  document: ExplainPlanDocument,
): QueryPerfMetrics => {
  const time = document["Execution Time"];
  const hit = document.Plan["Shared Hit Blocks"];
  const read = document.Plan["Shared Read Blocks"];
  if (
    typeof time !== "number" ||
    typeof hit !== "number" ||
    typeof read !== "number" ||
    [time, hit, read].some((value) => !Number.isFinite(value) || value < 0)
  ) {
    return panic(
      "Query perf plan lacks finite execution time and shared buffers",
    );
  }
  // Root buffer counters include child work; summing the tree counts it twice.
  return { sharedBlocks: hit + read, executionTimeMs: time };
};

const INDEX_SCANS: ReadonlySet<unknown> = new Set([
  "Bitmap Index Scan",
  "Index Only Scan",
  "Index Scan",
]);

/** Index descents of a plan, as PostgreSQL counts them over every loop. */
export const indexSearchesOf = (node: Record<string, unknown>): number => {
  const children = Array.isArray(node["Plans"]) ? node["Plans"] : [];
  let below = 0;
  for (const child of children) {
    below += isRecord(child) ? indexSearchesOf(child) : 0;
  }
  if (!INDEX_SCANS.has(node["Node Type"]) || node["Actual Loops"] === 0) {
    return below;
  }
  const searches = node["Index Searches"];
  return typeof searches === "number"
    ? below + searches
    : panic("Query perf index scan lacks its Index Searches count");
};

/** A measurement against its absolute budget; no earlier recording takes part. */
export const budgetViolations = (
  measured: QueryPerfMetrics,
  budgetPages: number,
) => {
  const violations: {
    kind: "shared-buffer-budget" | "execution-time-hang-guard";
    message: string;
  }[] = [];
  if (measured.sharedBlocks > budgetPages) {
    violations.push({
      kind: "shared-buffer-budget",
      message: `shared buffer budget exceeded: measured ${measured.sharedBlocks} > budget ${budgetPages}`,
    });
  }
  if (measured.executionTimeMs > QUERY_PERF_HANG_GUARD_MS) {
    violations.push({
      kind: "execution-time-hang-guard",
      message: `execution time hang guard exceeded: ${measured.executionTimeMs} ms > ${QUERY_PERF_HANG_GUARD_MS} ms`,
    });
  }
  return violations;
};

/**
 * Why a measurement breaks its budget, if it does. An entry marked over
 * budget keeps its marker until it is materially under budget.
 */
const pageBudgetProblem = (
  id: ReadBudgetId,
  sharedBlocks: number,
): string | undefined => {
  const budget = READ_BUDGETS[id];
  const pages = readBudgetPages(id);
  const over = sharedBlocks > pages;
  if ("overBudget" in budget) {
    const removalLine = pages * (1 - OVER_BUDGET_REMOVAL_BAND);
    return sharedBlocks <= removalLine
      ? `${id} is marked over budget but measured ${String(sharedBlocks)} <= removal line ${String(removalLine)}; remove its overBudget marker`
      : undefined;
  }
  return over
    ? `${id}: ${String(sharedBlocks)} pages > budget ${String(pages)}`
    : undefined;
};

export const budgetProblem = (id: ReadBudgetId, measured: QueryPerfMetrics) => {
  const hang = budgetViolations(measured, readBudgetPages(id)).find(
    (violation) => violation.kind === "execution-time-hang-guard",
  );
  return hang === undefined
    ? pageBudgetProblem(id, measured.sharedBlocks)
    : `${id}: ${hang.message}`;
};

export const scheduledJobBudgetProblems = (
  id: ScheduledJobReadBudgetId,
  measured: {
    readMetrics: QueryPerfMetrics;
    writeMetrics: QueryPerfMetrics;
    writtenRows: number;
  },
) => {
  const budget = READ_BUDGETS[id];
  const problems: string[] = [];
  const hang = budgetViolations(
    sumMetrics([measured.readMetrics, measured.writeMetrics]),
    readBudgetPages(id),
  ).find((violation) => violation.kind === "execution-time-hang-guard");
  if (hang !== undefined) {
    problems.push(`${id}: ${hang.message}`);
  }
  const readProblem = pageBudgetProblem(id, measured.readMetrics.sharedBlocks);
  if (readProblem !== undefined) {
    problems.push(readProblem);
  }
  if ("combinedPagesPerRun" in budget) {
    const combined =
      measured.readMetrics.sharedBlocks + measured.writeMetrics.sharedBlocks;
    if (combined > budget.combinedPagesPerRun) {
      problems.push(
        `${id}: ${String(combined)} combined pages per run > budget ${String(budget.combinedPagesPerRun)}`,
      );
    }
  }
  const writes = "writes" in budget ? budget.writes : undefined;
  if (
    (measured.writtenRows > 0 || measured.writeMetrics.sharedBlocks > 0) &&
    writes === undefined
  ) {
    problems.push(`${id}: measured writes but declares no write budget`);
    return problems;
  }
  if (writes === undefined) {
    return problems;
  }
  const perRow = measured.writeMetrics.sharedBlocks / measured.writtenRows;
  if (measured.writtenRows > 0 && perRow > writes.pagesPerWrittenRow) {
    problems.push(
      `${id}: ${String(perRow)} write pages per row > budget ${String(writes.pagesPerWrittenRow)}`,
    );
  }
  if (measured.writeMetrics.sharedBlocks > writes.ceilingPagesPerRun) {
    problems.push(
      `${id}: ${String(measured.writeMetrics.sharedBlocks)} write pages per run > budget ${String(writes.ceilingPagesPerRun)}`,
    );
  }
  return problems;
};

/**
 * A run measured on a scenario and on its twin at twice the corpus size. The
 * twin may cost a b-tree level more, never a share of the extra rows. A level
 * costs one page per index search, so a run is allowed that only while it
 * searches as often as at the smaller size; searches that grow are work over
 * the corpus.
 */
const SCALE_TOLERANCE = 1.1;
const SCALE_SLACK_PAGES = 64;
const SCALE_SLACK_ROWS = 64;

export const scaleViolations = ({
  size,
  double,
  indexSearches,
}: {
  size: number;
  double: number;
  /** `uncounted`: the measurement kept only its pages, so no level is allowed. */
  indexSearches: { size: number; double: number } | "uncounted";
}) => {
  const levelPages =
    indexSearches !== "uncounted" && indexSearches.double <= indexSearches.size
      ? indexSearches.double
      : 0;
  const allowed =
    Math.floor(size * SCALE_TOLERANCE) + SCALE_SLACK_PAGES + levelPages;
  return double > allowed
    ? [
        `reads grow with the corpus: ${size} pages at one size, ${double} at twice the size (at most ${allowed})`,
      ]
    : [];
};

/**
 * A job's statements per run are work too, and they may not grow with the
 * corpus at all: a run that issues more statements at the larger size loops
 * over the corpus, whatever each statement reads. Counted, not timed, so a
 * loaded runner cannot move it (the measured runs do not stop on their own
 * time budgets).
 */
export const statementScaleViolations = ({
  size,
  double,
}: {
  size: number;
  double: number;
}) =>
  double > size
    ? [
        `statements grow with the corpus: ${String(size)} per run at one size, ${String(double)} at the larger size`,
      ]
    : [];

/**
 * Rows a run reads and then discards may not grow with the corpus either. The
 * discard shows before the pages do: a scan that walks an item's whole history
 * still fits the page tolerance while the history is short.
 */
export const discardScaleViolations = ({
  size,
  double,
}: {
  size: number;
  double: number;
}) => {
  const allowed = Math.floor(size * SCALE_TOLERANCE) + SCALE_SLACK_ROWS;
  return double > allowed
    ? [
        `discarded rows grow with the corpus: ${String(size)} at one size, ${String(double)} at the larger size (at most ${String(allowed)})`,
      ]
    : [];
};

type ScheduledReadMeasurement = {
  readMetrics: QueryPerfMetrics;
  readIndexSearches: number;
};

/** `scaleViolations` of two measured runs, with the searches each one made. */
export const readScaleViolations = ({
  size,
  double,
}: {
  size: ScheduledReadMeasurement;
  double: ScheduledReadMeasurement;
}) =>
  scaleViolations({
    size: size.readMetrics.sharedBlocks,
    double: double.readMetrics.sharedBlocks,
    indexSearches: {
      size: size.readIndexSearches,
      double: double.readIndexSearches,
    },
  });

type ScheduledWriteMeasurement = {
  writeMetrics: QueryPerfMetrics;
  writtenRows: number;
};

/**
 * Write pages per written row may not grow with the corpus either. The twin's
 * write pages are scaled to the first run's written rows, then held to the
 * same tolerance as reads: a b-tree level more, never a share of the extra rows.
 */
export const writeScaleViolations = ({
  size,
  double,
}: {
  size: ScheduledWriteMeasurement;
  double: ScheduledWriteMeasurement;
}) => {
  if (size.writtenRows === 0 || double.writtenRows === 0) {
    return size.writtenRows === double.writtenRows
      ? []
      : [
          `writes appear at only one size: ${String(size.writtenRows)} rows at one size, ${String(double.writtenRows)} at twice the size`,
        ];
  }
  const scaled = Math.ceil(
    (double.writeMetrics.sharedBlocks * size.writtenRows) / double.writtenRows,
  );
  return scaleViolations({
    size: size.writeMetrics.sharedBlocks,
    double: scaled,
    indexSearches: "uncounted",
  }).map((violation) =>
    violation.replace(
      /^reads grow with the corpus/u,
      "write pages per written row grow with the corpus",
    ),
  );
};

export const shapeViolations = (
  document: ExplainPlanDocument,
  profileId: QueryPerfTenantProfileId,
) =>
  scanOccurrences(document.Plan).flatMap((scan) => {
    if (scan.relation !== "search_documents") {
      return [];
    }
    const violations: string[] = [];
    if (profileId === "growth" && scan.nodeType === "Seq Scan") {
      violations.push("Seq Scan on search_documents");
    }
    if (/\bSubPlan\b/u.test(withoutAuthorizationSubplans(scan))) {
      violations.push("per-row policy subplan on search_documents");
    }
    return violations;
  });

type MeasureQueryPerfOptions = {
  database: GatedTestDb;
  seed: Awaited<ReturnType<typeof seedQueryPerf>>;
  query: SQLWrapper;
  owner: string;
  ownerDeadlineMs: number | undefined;
  profileId: QueryPerfProfileId;
};

const statementText = (query: SQLWrapper) =>
  new PgDialect()
    .sqlToQuery(query.getSQL())
    .sql.replaceAll(/\s+/gu, " ")
    .trim();

export const summarize = (
  samples: readonly QueryPerfMetrics[],
  plans: readonly ExplainPlanDocument[],
  owner: string,
  ownerDeadlineMs: number | undefined,
  statement: string,
  profileId: QueryPerfProfileId,
) => {
  const lastPlan = plans.at(-1);
  if (lastPlan === undefined) {
    return panic("Query perf did not measure a plan");
  }
  return {
    metrics: {
      sharedBlocks: Math.max(
        ...samples.map(({ sharedBlocks }) => sharedBlocks),
      ),
      executionTimeMs: median(
        samples.map(({ executionTimeMs }) => executionTimeMs),
      ),
    },
    plan: lastPlan,
    planViolations: [
      ...plans.flatMap((document) =>
        analyzePlan({ document, owner, ownerDeadlineMs, statement, profileId }),
      ),
      // The warmup plan shapes the findings above, but its cold timing is not a sample.
      ...scaledTimeViolations({
        document: lastPlan,
        executionTimesMs: samples.map(({ executionTimeMs }) => executionTimeMs),
        owner,
        ownerDeadlineMs,
        statement,
        profileId,
      }),
    ],
    samples,
  };
};

/** One tenant statement as `stella` under row security. */
export const measureQueryPerf = async ({
  database,
  seed,
  query,
  owner,
  ownerDeadlineMs,
  profileId,
}: MeasureQueryPerfOptions) => {
  const samples: QueryPerfMetrics[] = [];
  const plans: ExplainPlanDocument[] = [];
  for (let sample = 0; sample <= QUERY_PERF_REPETITIONS; sample++) {
    // db-await-in-loop: five sequential warm-cache measurements plus one discarded warmup; concurrency would distort the benchmark.
    const documents = await explainAsStella({
      database: {
        transaction: async (fn) =>
          await withQueryPerfRollback(database, async (tx) => {
            await applyPlannerSettings(tx);
            const value = await fn(tx);
            await assertPlannerSettings(tx);
            return value;
          }),
      },
      organizationId: seed.context.organizationId,
      userId: seed.context.userId,
      workspaceScope: seed.context.workspaceScope,
      featureIds: seed.context.featureIds,
      jit: QUERY_PERF_JIT(),
      query,
    });
    const document = documents.at(0);
    if (document === undefined || documents.length !== 1) {
      return panic("Query perf requires one plan document");
    }
    plans.push(document);
    if (sample !== 0) {
      samples.push(metricsFromPlan(document));
    }
  }
  return summarize(
    samples,
    plans,
    owner,
    ownerDeadlineMs,
    statementText(query),
    profileId,
  );
};

const isExplainPlanDocument = (
  document: unknown,
): document is ExplainPlanDocument =>
  isRecord(document) && isRecord(document["Plan"]);

/** Analyzes one statement inside `tx`, which already holds the planner settings. */
export const explainOwnerStatement = async (
  tx: TransactionOf<GatedTestDb>,
  query: SQLWrapper,
): Promise<ExplainPlanDocument> => {
  const row = executedRows(
    await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`),
  ).at(0);
  const plan: unknown = isRecord(row) ? row["QUERY PLAN"] : undefined;
  if (
    !Array.isArray(plan) ||
    plan.length !== 1 ||
    !plan.every(isExplainPlanDocument)
  ) {
    return panic("Could not decode EXPLAIN JSON plan");
  }
  return plan.at(0) ?? panic("Could not decode EXPLAIN JSON plan");
};

const IDENTIFIER = String.raw`(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)`;
const CALL = new RegExp(
  String.raw`(?<![a-z0-9_$."])(?:${IDENTIFIER}\s*\.\s*)?(${IDENTIFIER})\s*\(`,
  "giu",
);

/** An identifier as PostgreSQL resolves it: quoted verbatim, else lower-cased. */
const resolvedIdentifier = (identifier: string) =>
  identifier.startsWith('"')
    ? identifier.slice(1, -1).replaceAll('""', '"')
    : identifier.toLowerCase();

/**
 * The names a statement calls as functions, as PostgreSQL resolves them,
 * quoted and schema-qualified names included. String literals and comments
 * are left out first, so a parenthesis inside one names nothing. A keyword
 * or a column list before a parenthesis is matched too; `placeCalledFunctions`
 * leaves out every name no function has.
 */
export const calledFunctions = (statement: string) =>
  [
    ...statement
      .replaceAll(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/gu, " ")
      .matchAll(CALL),
  ].map((match) => resolvedIdentifier(match.at(1) ?? ""));

/** Each function name in the database, and whether any overload is volatile. */
export type FunctionCatalog = ReadonlyMap<string, { volatile: boolean }>;

/**
 * Volatile functions that change no table row: a measured statement may call
 * them and stay a read. Every other volatile function must be a registered
 * writer (`QUERY_PERF_WRITING_FUNCTIONS`) or listed here after reading it.
 */
const QUERY_PERF_READ_ONLY_VOLATILE_FUNCTIONS: ReadonlySet<string> = new Set([
  "clock_timestamp",
  "gen_random_uuid",
  // Takes pg_advisory_xact_lock_shared and nothing else (migration
  // 20260901060000_concurrent_corpus_projection_revision_fence).
  "lock_corpus_projection_mutations_shared",
  "nextval",
  "pg_advisory_xact_lock",
  "pg_advisory_xact_lock_shared",
  // Queues a notification that only a commit sends; the case-law maintenance
  // lane (lib/db/aggregate-lock.ts) announces a release with it.
  "pg_notify",
  "pg_try_advisory_xact_lock",
  "pg_try_advisory_xact_lock_shared",
  "random",
  // PL/pgSQL, so volatile by default, but it only reads (migration
  // 20261211180000_case_law_provision_revision_advance).
  "read_case_law_provision_pending",
  "set_config",
  "setval",
  "timeofday",
  "uuidv4",
  "uuidv7",
]);

/**
 * Session advisory lock functions. What they take outlives a savepoint or
 * transaction rollback and stacks with each call, so every rolled-back sample
 * leaves one more hold on its session. A measured statement may call them
 * only on a session opened for its run and ended after it
 * (`withDedicatedMeasurementSession`).
 */
const QUERY_PERF_SESSION_LOCK_FUNCTIONS: ReadonlySet<string> = new Set([
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_advisory_unlock",
  "pg_advisory_unlock_all",
  "pg_advisory_unlock_shared",
  "pg_try_advisory_lock",
  "pg_try_advisory_lock_shared",
]);

/**
 * The session a measured statement runs on: `shared` outlives the
 * measurement, `dedicated` is ended after the run with every lock it holds.
 */
export type MeasurementSessionKind = "shared" | "dedicated";

/** A session opened for one measured run and ended after it. */
export type DedicatedMeasurementSession = {
  readonly database: GatedTestDb;
  readonly kind: "dedicated";
};

/**
 * Run `run` on a session of its own and end that session after it: the
 * session locks its samples took are left and the session closed, so the
 * next run's session never meets them.
 */
export const withDedicatedMeasurementSession = async <T>(
  openClient: GatedTestClientScope["openClient"],
  run: (session: DedicatedMeasurementSession) => Promise<T>,
) => {
  const { db, sql: client } = openClient({
    connection: QUERY_PERF_CONNECTION_SETTINGS,
  });
  try {
    const value = await run({ database: db, kind: "dedicated" });
    // A closed session's locks end only once its backend exits; leave them
    // here so the next session cannot race that exit.
    await db.execute(sql`SELECT pg_catalog.pg_advisory_unlock_all()`);
    return value;
  } finally {
    await forceClosePool(client);
  }
};

/**
 * Place every function a statement calls: a registered writer may write; a
 * stable or immutable one cannot (PostgreSQL runs SQL and PL/pgSQL functions
 * so labeled read-only); a listed volatile one changes no row; a session lock
 * function changes no row but only a dedicated session may run it; a name no
 * function has is not a call. Anything else is refused, so a writer the
 * measurement does not know cannot pass as a read and escape the write
 * checks.
 */
export const placeCalledFunctions = (
  statement: string,
  catalog: FunctionCatalog,
  session: MeasurementSessionKind,
) => {
  const volatile = [...new Set(calledFunctions(statement))].filter(
    (name) =>
      !QUERY_PERF_WRITING_FUNCTIONS.has(name) &&
      catalog.get(name)?.volatile === true &&
      !QUERY_PERF_READ_ONLY_VOLATILE_FUNCTIONS.has(name),
  );
  const sessionLocks = volatile.filter((name) =>
    QUERY_PERF_SESSION_LOCK_FUNCTIONS.has(name),
  );
  if (session === "shared" && sessionLocks.length > 0) {
    panic(
      `A measured statement takes or leaves session advisory locks on a session that outlives the measurement: ${sessionLocks.join(", ")}. A rolled-back sample keeps such a lock; measure the run through withDedicatedMeasurementSession`,
      statement.slice(0, 160),
    );
  }
  const unplaced = volatile.filter(
    (name) => !QUERY_PERF_SESSION_LOCK_FUNCTIONS.has(name),
  );
  if (unplaced.length > 0) {
    panic(
      `A measured statement calls volatile functions the measurement cannot place: ${unplaced.join(", ")}. Register a function that changes rows in QUERY_PERF_WRITING_FUNCTIONS; list one that changes none in QUERY_PERF_READ_ONLY_VOLATILE_FUNCTIONS`,
      statement.slice(0, 160),
    );
  }
};

const functionVolatility = v.array(
  v.object({ name: v.string(), volatile: v.boolean() }),
);

/** The database's functions among `names`, read afresh: a fixture may add one. */
const readFunctionCatalog = async (
  tx: Pick<TransactionOf<GatedTestDb>, "execute">,
  names: readonly string[],
): Promise<FunctionCatalog> =>
  new Map(
    v
      .parse(
        functionVolatility,
        executedRows(
          await tx.execute(
            sql`SELECT p.proname AS name, bool_or(p.provolatile = 'v') AS volatile
            FROM pg_catalog.pg_proc p WHERE p.proname IN (${sql.join(
              names.map((name) => sql`${name}`),
              sql`, `,
            )}) GROUP BY p.proname`,
          ),
        ),
      )
      .map(({ name, volatile }) => [name, { volatile }] as const),
  );

/**
 * One captured statement analyzed as `explainOwnerStatement` does, once every
 * function it calls is placed.
 */
export const explainCapturedStatement = async (
  tx: TransactionOf<GatedTestDb>,
  query: SQLWrapper,
  text: string,
  session: MeasurementSessionKind = "shared",
) => {
  const names = [...new Set(calledFunctions(text))];
  if (names.length > 0) {
    placeCalledFunctions(text, await readFunctionCatalog(tx, names), session);
  }
  return await explainOwnerStatement(tx, query);
};

/**
 * One public corpus statement as the fixture's owner, the role scheduled
 * jobs run as. `build` receives the measuring transaction because statement
 * builders take the reader's transaction handle.
 */
export const measureOwnerStatement = async ({
  database,
  build,
  owner,
  ownerDeadlineMs,
  profileId,
}: {
  database: GatedTestDb;
  build: (tx: TransactionOf<GatedTestDb>) => SQLWrapper;
  owner: string;
  ownerDeadlineMs: number | undefined;
  profileId: QueryPerfProfileId;
}) => {
  const samples: QueryPerfMetrics[] = [];
  const plans: ExplainPlanDocument[] = [];
  let lastStatement = "";
  for (let sample = 0; sample <= QUERY_PERF_REPETITIONS; sample++) {
    // db-await-in-loop: sequential warm-cache measurements plus one discarded warmup; concurrency would distort the benchmark.
    const { document, statement } = await withQueryPerfRollback(
      database,
      async (tx) => {
        await applyPlannerSettings(tx);
        const query = build(tx);
        const explained = await explainOwnerStatement(tx, query);
        await assertPlannerSettings(tx, "owner");
        return { document: explained, statement: statementText(query) };
      },
    );
    plans.push(document);
    lastStatement = statement;
    if (sample !== 0) {
      samples.push(metricsFromPlan(document));
    }
  }
  return summarize(
    samples,
    plans,
    owner,
    ownerDeadlineMs,
    lastStatement,
    profileId,
  );
};
