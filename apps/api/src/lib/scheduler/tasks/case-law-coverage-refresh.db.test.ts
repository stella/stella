import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { initialBatchState, nextBatch } from "@stll/db-load-gate/health";

import {
  BACKFILL_TABLE_CONTENTION,
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import { CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL } from "@/api/db/corpus-schema-lane";
import {
  caseLawCoverageSummaries,
  databaseBackfillStates,
  schedulerJobs,
} from "@/api/db/schema";
import { parsePostgresTimeoutMs } from "@/api/db/shared-pool-timeout-policy";
import type { Transaction } from "@/api/db/types";
import { loadGateHealthConfig } from "@/api/env-online-index";
import { storedCoverageAnswerReadable } from "@/api/handlers/case-law/decisions/coverage";
import { createSafeId } from "@/api/lib/branded-types";
import {
  CASE_LAW_COVERAGE_CURRENT_WITHIN_MS,
  CASE_LAW_COVERAGE_FRESHNESS,
  caseLawCoverageFreshness,
} from "@/api/lib/case-law/coverage-freshness";
import type { CaseLawCoveragePart } from "@/api/lib/case-law/coverage-parts";
import { CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS } from "@/api/lib/case-law/coverage-refresh-interval";
import { executedRows } from "@/api/lib/db/executed-rows";
import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { logger } from "@/api/lib/observability/logger";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  CASE_LAW_COVERAGE_KEEP_COMPLETE_WITHIN_MS,
  CASE_LAW_COVERAGE_REFRESH_HOLD_CAP_MS,
  CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS,
  CASE_LAW_COVERAGE_REFRESH_STATEMENT_TIMEOUT_MS,
  CASE_LAW_COVERAGE_REFRESH_STORE_RESERVE_MS,
  caseLawCoverageRefreshConfig,
  CoverageReadDeadlinePassedError,
  createCaseLawCoverageRefreshTask,
  REFRESH_CASE_LAW_COVERAGE_TASK,
} from "@/api/lib/scheduler/tasks/case-law-coverage-refresh";
import {
  schedulerFailureCause,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { isRecord } from "@/api/lib/type-guards";
import { CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE } from "@/api/tests/helpers/case-law-coverage-fixture";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: SchedulerDb;
const JOB_ID = "coverage-refresh-test";

// timeout: build the complete migration schema in embedded PostgreSQL once.
beforeAll(async () => {
  client = await createTestPglite();
  db = asTestRaw<SchedulerDb>(drizzle({ client }));
  await db.insert(schedulerJobs).values({
    id: JOB_ID,
    description: "Coverage refresh fixture",
    nextRunAt: new Date("2026-10-01T12:00:00Z"),
    schedule: { type: "interval", everyMs: 300_000 },
    task: REFRESH_CASE_LAW_COVERAGE_TASK,
  });
}, 120_000);
afterAll(async () => await client.close());

const refreshContext = async () => {
  const job =
    (await db.select().from(schedulerJobs)).find(({ id }) => id === JOB_ID) ??
    panic("Coverage scheduler fixture is missing");
  return {
    db,
    job,
    payload: null,
    dueAt: DueSlot.of(job),
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => {},
    signal: new AbortController().signal,
    logger,
  };
};

const createRuntime: typeof createScriptBackfillRuntime = (options) =>
  createScriptBackfillRuntime({
    ...onSuppliedSlot(options, {
      tryAcquire: async () => true,
      release: () => {},
    }),
    clock: () => Date.parse("2026-10-01T12:00:00Z"),
    readVerdict: async () => ({ kind: "normal", signals: [] }),
    // Embedded PostgreSQL owns one session; PostgreSQL tests cover the shared slot.
  });

/** The fixture answer, computed at `generatedAt` with `unreadParts` unread. */
const answerAt = (
  generatedAt: string,
  unreadParts: readonly CaseLawCoveragePart[] = [],
) => ({
  ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
  generatedAt,
  unreadParts,
  countries: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries.map((country) => ({
    ...country,
    unreadParts,
  })),
});

const refreshWith = async (
  computed: Awaited<
    ReturnType<
      Parameters<typeof createCaseLawCoverageRefreshTask>[0]["compute"]
    >
  >,
) => {
  // A failed run backs off; each run here starts from a clean slot state.
  await db
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.coverage));
  return await createCaseLawCoverageRefreshTask({
    storedAnswerReadable: storedCoverageAnswerReadable,
    createRuntime,
    compute: async () => computed,
  })(await refreshContext());
};

const storedSummary = async () =>
  (await db.select().from(caseLawCoverageSummaries)).at(0);

test("coverage refresh stores partial answers, but never over a complete one that still reads as current", async () => {
  expect(
    await refreshWith({
      answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      complete: true,
    }),
  ).toBeUndefined();
  const published = await storedSummary();
  expect(published?.answer).toEqual(CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE);
  expect(published?.generatedAt.toISOString()).toBe(
    CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.generatedAt,
  );
  expect(published?.sourcePolicy).toBe("[]");

  // Five minutes later the complete answer is still current: it stays.
  expect(
    await refreshWith({
      answer: answerAt("2026-10-01T12:05:00.000Z", ["facets"]),
      complete: false,
    }),
  ).toBeUndefined();
  expect(await storedSummary()).toEqual(published);

  // Past the window a partial answer is better than an old complete one.
  const lateAt = new Date(
    Date.parse(CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.generatedAt) +
      CASE_LAW_COVERAGE_CURRENT_WITHIN_MS +
      60_000,
  ).toISOString();
  const late = answerAt(lateAt, ["facets"]);
  expect(await refreshWith({ answer: late, complete: false })).toBeUndefined();
  expect((await storedSummary())?.answer).toEqual(late);
  expect((await storedSummary())?.generatedAt.toISOString()).toBe(lateAt);

  // A partial answer always replaces a partial one, even a minute later.
  const nextAt = new Date(Date.parse(lateAt) + 60_000).toISOString();
  const next = answerAt(nextAt, ["courts"]);
  expect(await refreshWith({ answer: next, complete: false })).toBeUndefined();
  expect((await storedSummary())?.answer).toEqual(next);

  // A complete answer always replaces whatever is stored.
  const completeAt = new Date(Date.parse(nextAt) + 60_000).toISOString();
  const complete = answerAt(completeAt);
  expect(
    await refreshWith({ answer: complete, complete: true }),
  ).toBeUndefined();
  expect((await storedSummary())?.answer).toEqual(complete);

  // Without the catalogue there is no answer to store at all.
  expect(
    (
      await refreshWith({
        answer: { message: "Coverage is unavailable" },
        complete: false,
      })
    )?.isErr(),
  ).toBe(true);
  expect((await storedSummary())?.answer).toEqual(complete);
});

test("partial answers at the slowest refresh cadence never leave stored figures past current", async () => {
  expect(CASE_LAW_COVERAGE_KEEP_COMPLETE_WITHIN_MS).toBeGreaterThan(0);
  // Each run starts an interval after the previous one could have ended.
  const cadence =
    CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS +
    CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS;
  const start = Date.parse("2026-10-02T12:00:00.000Z");
  // A complete answer, then runs whose slowest read keeps timing out, with
  // one complete run between them.
  const runs: readonly boolean[] = [
    true,
    false,
    false,
    false,
    true,
    false,
    false,
  ];
  for (const [index, complete] of runs.entries()) {
    const startedAt = start + index * cadence;
    const generatedAt = new Date(startedAt).toISOString();
    // db-await-in-loop: each run reads the answer the previous run stored.
    expect(
      await refreshWith({
        answer: complete
          ? answerAt(generatedAt)
          : answerAt(generatedAt, ["courts"]),
        complete,
      }),
    ).toBeUndefined();
    const stored =
      (await storedSummary()) ?? panic("Coverage summary is missing");
    // Until the next run can have landed, what is stored reads as current.
    const nextLanded =
      startedAt + cadence + CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS;
    expect(
      caseLawCoverageFreshness({
        generatedAt: stored.generatedAt,
        now: new Date(nextLanded),
        policyCurrent: true,
      }).status,
    ).toBe(CASE_LAW_COVERAGE_FRESHNESS.CURRENT);
  }
});

test("a current complete answer this release cannot read gives way to a partial one", async () => {
  const storedAt = "2026-10-01T12:00:00.000Z";
  // An answer as an earlier release stored it: without the ingestion run
  // this release's reader requires.
  const { ingestionRun: _dropped, ...earlier } = answerAt(storedAt);
  await db
    .insert(caseLawCoverageSummaries)
    .values({
      key: "current",
      sourcePolicy: "[]",
      answer: earlier,
      generatedAt: new Date(storedAt),
    })
    .onConflictDoUpdate({
      target: caseLawCoverageSummaries.key,
      set: { answer: earlier, generatedAt: new Date(storedAt) },
    });

  // Five minutes later it would still read as current, were it readable.
  const partial = answerAt("2026-10-01T12:05:00.000Z", ["facets"]);
  expect(
    await refreshWith({ answer: partial, complete: false }),
  ).toBeUndefined();
  expect((await storedSummary())?.answer).toEqual(partial);
});

test("a failed coverage read rolls back only itself, and the refresh stores the rest", async () => {
  for (const [index, transport] of (
    ["rejected", "result"] as const
  ).entries()) {
    await db
      .delete(databaseBackfillStates)
      .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.coverage));
    const generatedAt = new Date(
      Date.parse("2026-10-02T12:00:00.000Z") + index * 60_000,
    ).toISOString();
    let rejectedRead: unknown;
    let subsequentReads = 0;
    const failed = createCaseLawCoverageRefreshTask({
      storedAnswerReadable: storedCoverageAnswerReadable,
      createRuntime,
      compute: async (readDb) => {
        const read = await Result.tryPromise({
          try: async () =>
            await readDb(async (tx) => {
              const cancel = async () =>
                await tx.execute(sql`DO $$ BEGIN
                  RAISE EXCEPTION USING ERRCODE = '57014', MESSAGE = 'coverage fixture statement canceled';
                END $$`);
              if (transport === "result") {
                return await Result.tryPromise({
                  try: cancel,
                  catch: (cause) =>
                    new SchedulerTaskFailure({
                      message: "Coverage fixture read failed",
                      cause: schedulerFailureCause(cause),
                    }),
                });
              }
              return await cancel();
            }),
          catch: (cause) => cause,
        });
        if (read.isErr()) {
          rejectedRead = read.error;
        }
        // The transaction is still usable for the parts after the failed one.
        await readDb(async (tx) => {
          subsequentReads += 1;
          return await tx.execute(sql`SELECT 1`);
        });
        return { answer: answerAt(generatedAt, ["facets"]), complete: false };
      },
    });
    expect(await failed(await refreshContext())).toBeUndefined();
    const evidence = readEvidence(rejectedRead);
    expect(evidence.nodes.some(({ sqlState }) => sqlState === "57014")).toBe(
      true,
    );
    expect(evidence.nodes.some(({ sqlState }) => sqlState === "25P02")).toBe(
      false,
    );
    expect(
      gradeFailure(
        evidence,
        failureSink({ event: "coverage.fixture", expected: [] }),
      ).reason,
    ).toBe("pg_query_canceled");
    expect(subsequentReads).toBe(1);
    expect((await storedSummary())?.generatedAt.toISOString()).toBe(
      generatedAt,
    );
  }
});

/** A refresh run on a clock the test moves; `wait` is spent before its transaction. */
const refreshOnClock = ({
  clock,
  wait,
  compute,
}: {
  clock: () => number;
  wait: () => void;
  compute: Parameters<typeof createCaseLawCoverageRefreshTask>[0]["compute"];
}) =>
  createCaseLawCoverageRefreshTask({
    storedAnswerReadable: storedCoverageAnswerReadable,
    clock,
    createRuntime: (options) =>
      createScriptBackfillRuntime({
        ...onSuppliedSlot(options, {
          tryAcquire: async () => {
            wait();
            return await Promise.resolve(true);
          },
          release: () => {},
        }),
        clock: () => Date.parse("2026-10-01T12:00:00Z"),
        readVerdict: async () => ({ kind: "normal", signals: [] }),
      }),
    compute,
  });

/** The deadlines PostgreSQL holds the read's statements to, in ms. */
const readDeadlines = async (tx: Pick<Transaction, "execute">) => {
  const row = executedRows(
    await tx.execute(sql`SELECT
      current_setting('transaction_timeout') AS transaction,
      current_setting('statement_timeout') AS statement`),
  ).at(0);
  if (
    !isRecord(row) ||
    typeof row["transaction"] !== "string" ||
    typeof row["statement"] !== "string"
  ) {
    return panic("PostgreSQL returned no timeouts");
  }
  return {
    transaction: parsePostgresTimeoutMs(row["transaction"]),
    statement: parsePostgresTimeoutMs(row["statement"]),
  };
};

test("a refresh run ends by its deadline: reads are cut before it with the store's reserve left, and later ones go unread", async () => {
  await db
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.coverage));
  const generatedAt = "2026-10-03T12:00:00.000Z";
  const start = Date.parse(generatedAt);
  const slotWaitMs = 20_000;
  const readsEndAt =
    start +
    CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS -
    CASE_LAW_COVERAGE_REFRESH_STORE_RESERVE_MS;
  let now = start;
  const observed: Awaited<ReturnType<typeof readDeadlines>>[] = [];
  let refused: unknown;
  const refresh = refreshOnClock({
    clock: () => now,
    wait: () => {
      now += slotWaitMs;
    },
    compute: async (readDb) => {
      observed.push(await readDb(readDeadlines));
      // A read starting just before the reads' end is cut there, well inside
      // its own statement timeout.
      now = readsEndAt - 1500;
      observed.push(await readDb(readDeadlines));
      now = readsEndAt;
      const late = await Result.tryPromise({
        try: async () => await readDb(readDeadlines),
        catch: (cause) => cause,
      });
      if (late.isErr()) {
        refused = late.error;
      }
      return { answer: answerAt(generatedAt, ["courts"]), complete: false };
    },
  });
  expect(await refresh(await refreshContext())).toBeUndefined();
  // The transaction ends at the run's deadline, counted from the run's start:
  // the slot wait before it is spent from the same deadline.
  const transaction = CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS - slotWaitMs;
  expect(observed).toEqual([
    {
      transaction,
      statement: CASE_LAW_COVERAGE_REFRESH_STATEMENT_TIMEOUT_MS,
    },
    { transaction, statement: 1500 },
  ]);
  expect(refused).toBeInstanceOf(CoverageReadDeadlinePassedError);
  // What was read is stored, naming the part left unread.
  expect((await storedSummary())?.answer).toEqual(
    answerAt(generatedAt, ["courts"]),
  );
});

test("a refresh whose waits spent its reads' time computes nothing and keeps the stored answer", async () => {
  await db
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.coverage));
  const published = await storedSummary();
  let now = Date.parse("2026-10-03T13:00:00.000Z");
  let computations = 0;
  const refresh = refreshOnClock({
    clock: () => now,
    wait: () => {
      now +=
        CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS -
        CASE_LAW_COVERAGE_REFRESH_STORE_RESERVE_MS;
    },
    compute: async () => {
      computations += 1;
      return await Promise.resolve({
        answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
        complete: true,
      });
    },
  });
  expect((await refresh(await refreshContext()))?.isErr()).toBe(true);
  expect(computations).toBe(0);
  expect(await storedSummary()).toEqual(published);
});

test("a held coverage refresh computes nothing and keeps the stored answer", async () => {
  const context = await refreshContext();
  const published = await storedSummary();
  let computations = 0;
  const held = createCaseLawCoverageRefreshTask({
    storedAnswerReadable: storedCoverageAnswerReadable,
    createRuntime: (options) =>
      createScriptBackfillRuntime({
        ...onSuppliedSlot(options, {
          tryAcquire: async () => true,
          release: () => {},
        }),
        clock: () => Date.parse("2026-10-01T12:00:00Z"),
        readVerdict: async () => ({ kind: "stop", signals: [] }),
      }),
    compute: async () => {
      computations += 1;
      return { answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE, complete: true };
    },
  });
  expect(await held(context)).toBeUndefined();
  expect(computations).toBe(0);
  expect(await storedSummary()).toEqual(published);
});

test("a coverage refresh yields to a schema upgrade holding the lane", async () => {
  await db
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.coverage));
  const context = await refreshContext();
  const published = await storedSummary();
  // An upgrade holds the lane exclusive: every try is refused, and each
  // transaction records what it sent.
  const transactions: string[][] = [];
  const laneHeld = asTestRaw<SchedulerDb>({
    execute: db.execute.bind(db),
    transaction: async <T>(work: (tx: unknown) => Promise<T>) =>
      await db.transaction(async (tx) => {
        const sent: string[] = [];
        transactions.push(sent);
        return await work(
          new Proxy(tx, {
            get: (target, property, receiver) =>
              property === "execute"
                ? async (query: Parameters<typeof target.execute>[0]) => {
                    sent.push(typeof query === "string" ? query : "execute");
                    return query === CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL
                      ? [{ granted: false }]
                      : await target.execute(query);
                  }
                : (Reflect.get(target, property, receiver) as unknown),
          }),
        );
      }),
  });
  let computations = 0;
  const yielded = createCaseLawCoverageRefreshTask({
    storedAnswerReadable: storedCoverageAnswerReadable,
    createRuntime,
    laneSleep: async () => {},
    compute: async () => {
      computations += 1;
      return { answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE, complete: true };
    },
  });
  expect(await yielded({ ...context, db: laneHeld })).toBeUndefined();
  expect(computations).toBe(0);
  expect(transactions.length).toBeGreaterThan(1);
  for (const sent of transactions) {
    expect(sent).toEqual([CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL]);
  }
  expect(await storedSummary()).toEqual(published);
});

// The refresh reads the corpus under shared locks and writes only its own
// summary row; it is governed as that, not as a corpus writer.
test("coverage refresh is governed as a shared reader at the configured floors, held at most one interval, and still needs the backfill slot", async () => {
  const job =
    (await db.select().from(schedulerJobs)).find(({ id }) => id === JOB_ID) ??
    panic("Coverage scheduler fixture is missing");
  const context = {
    db,
    job,
    payload: null,
    dueAt: DueSlot.of(job),
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => {},
    signal: new AbortController().signal,
    logger,
  };
  const resetCheckpoint = async () =>
    await db
      .delete(databaseBackfillStates)
      .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.coverage));
  const readCheckpoint = async () =>
    (
      await db
        .select({ batch: databaseBackfillStates.batch })
        .from(databaseBackfillStates)
        .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.coverage))
    ).at(0)?.batch ?? panic("Coverage checkpoint is missing");
  let computations = 0;
  const compute = async () => {
    computations += 1;
    return await Promise.resolve({
      answer: CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      complete: true,
    });
  };

  // Long lock holders and autovacuum on the corpus do not describe a shared
  // reader; the IO balance and busy windows still hold it, at the configured floors.
  const declared: Parameters<typeof createScriptBackfillRuntime>[0][] = [];
  await resetCheckpoint();
  expect(
    await createCaseLawCoverageRefreshTask({
      storedAnswerReadable: storedCoverageAnswerReadable,
      createRuntime: (options) => {
        declared.push(options);
        return createScriptBackfillRuntime({
          ...onSuppliedSlot(options, {
            tryAcquire: async () => true,
            release: () => {},
          }),
          readVerdict: async () => ({ kind: "stop", signals: [] }),
        });
      },
      compute,
    })(context),
  ).toBeUndefined();
  expect(declared).toHaveLength(1);
  expect(declared.at(0)?.tableContention).toBe(
    BACKFILL_TABLE_CONTENTION.SHARED_READ,
  );
  const coverageConfig = caseLawCoverageRefreshConfig();
  expect(declared.at(0)?.config).toEqual(coverageConfig);
  const environment = loadGateHealthConfig();
  expect({
    hardFloor: coverageConfig.hardFloor,
    startFloor: coverageConfig.startFloor,
    resumeFloor: "resumeFloor" in coverageConfig,
    busyWindows: coverageConfig.busyWindows,
  }).toEqual({
    hardFloor: environment.hardFloor,
    startFloor: environment.startFloor,
    resumeFloor: false,
    busyWindows: environment.busyWindows,
  });
  // The script runtime's own advisory slot is the one every backfill shares,
  // taken at refresh priority so no backfill can keep the figures from landing.
  expect(declared.at(0)).not.toHaveProperty("slot");
  const priority = declared.at(0)?.slotPriority;
  expect(priority?.kind).toBe("refresh");
  // The wait for a backfill batch in flight is spent from the run's budget.
  expect(
    priority?.kind === "refresh" ? priority.waitMs : Infinity,
  ).toBeLessThan(CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS);

  // However many holds in a row, the next one ends by the next start.
  for (let holdCount = 0; holdCount <= 60; holdCount += 1) {
    const decision = nextBatch({
      state: {
        ...initialBatchState(caseLawCoverageRefreshConfig()),
        holdCount,
      },
      verdict: { kind: "stop", signals: [] },
      lastDurationMs: null,
      config: caseLawCoverageRefreshConfig(),
      clock: () => 0,
    });
    expect(decision.action).toBe("hold");
    expect(decision.holdUntil ?? Infinity).toBeLessThanOrEqual(
      CASE_LAW_COVERAGE_REFRESH_HOLD_CAP_MS,
    );
  }
  // And the persisted hold of consecutive held runs stays within it too.
  await resetCheckpoint();
  let now = Date.parse("2026-10-01T12:00:00Z");
  const stopped = createCaseLawCoverageRefreshTask({
    storedAnswerReadable: storedCoverageAnswerReadable,
    createRuntime: (options) =>
      createScriptBackfillRuntime({
        ...onSuppliedSlot(options, {
          tryAcquire: async () => true,
          release: () => {},
        }),
        clock: () => now,
        readVerdict: async () => ({ kind: "stop", signals: [] }),
      }),
    compute,
  });
  for (let run = 0; run < 12; run += 1) {
    // db-await-in-loop: each held run reads the hold the previous one persisted.
    expect(await stopped(context)).toBeUndefined();
    const batch = await readCheckpoint();
    expect(batch.holdCount).toBe(run + 1);
    const holdUntil = batch.holdUntil ?? panic("Held run persisted no hold");
    expect(holdUntil - now).toBeGreaterThan(0);
    expect(holdUntil - now).toBeLessThanOrEqual(
      CASE_LAW_COVERAGE_REFRESH_HOLD_CAP_MS,
    );
    now = holdUntil;
  }

  // A real backfill holding the shared slot still holds the refresh.
  await resetCheckpoint();
  expect(
    await createCaseLawCoverageRefreshTask({
      storedAnswerReadable: storedCoverageAnswerReadable,
      createRuntime: (options) =>
        createScriptBackfillRuntime({
          ...onSuppliedSlot(options, {
            tryAcquire: async () => false,
            release: () => {},
          }),
          clock: () => Date.parse("2026-10-01T12:00:00Z"),
          readVerdict: async () => ({ kind: "normal", signals: [] }),
        }),
      compute,
    })(context),
  ).toBeUndefined();
  expect((await readCheckpoint()).holdUntil).not.toBeNull();
  expect(computations).toBe(0);
});

test("after any number of slot-refused runs, the next scheduled run still asks for the slot", async () => {
  await db
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.coverage));
  const context = await refreshContext();
  const start = Date.parse("2026-10-03T12:00:00Z");
  let now = start;
  let asked = 0;
  const refused = createCaseLawCoverageRefreshTask({
    storedAnswerReadable: storedCoverageAnswerReadable,
    createRuntime: (options) =>
      createScriptBackfillRuntime({
        ...onSuppliedSlot(options, {
          // The refusal comes at the end of the longest run, after its wait.
          tryAcquire: async () => {
            asked += 1;
            now += CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS;
            return await Promise.resolve(false);
          },
          release: () => {},
        }),
        clock: () => now,
        readVerdict: async () => ({ kind: "normal", signals: [] }),
      }),
    compute: async () => await Promise.resolve(panic("A refused run computed")),
  });
  for (let run = 0; run < 12; run += 1) {
    // Runs start one interval apart, the soonest the scheduler starts them.
    now = start + run * CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS;
    // db-await-in-loop: each run reads the hold the previous one persisted.
    expect(await refused(context)).toBeUndefined();
    expect(asked).toBe(run + 1);
  }
});
