import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { readCalendarLevel } from "@/api/handlers/case-law/decisions/browse-hubs";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readBudgetPages } from "@/api/lib/db/read-budgets";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { grantCalendarToReader } from "@/api/tests/helpers/calendar-reader-grants";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";

import { withQueryPerfFixture } from "./fixture";
import { measureRequestWork } from "./request-work";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

/**
 * What the calendar counts cost the write path and the fold, and what a
 * month level reads for the densest court-year: a decision every day, from
 * each of three sources, its counts scattered across the heap as a court's
 * days arrive over years.
 */

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
const CALENDAR_TIMEOUT_MS = 600_000;
const COUNTRY = "CZE";
const WRITE_BATCH = 2000;
const COURTS = Array.from(
  { length: 16 },
  (_, index) => `Kalendářní soud ${String(index + 1)}`,
);
const DENSE_COURT = "Nejhustší soud";
const DENSE_YEAR = 2021;
const SOURCES = Array.from({ length: 3 }, () =>
  createSafeId<"caseLawSource">(),
);

const log = (record: Record<string, unknown>) => {
  console.info(
    JSON.stringify({ event: "calendar_counts_measurement", ...record }),
  );
};

const sourceAt = (index: number): SafeId<"caseLawSource"> =>
  SOURCES[index % SOURCES.length] ?? panic("No calendar source");

const dayOf = (year: number, dayIndex: number) =>
  new Date(Date.UTC(year, 0, 1 + dayIndex)).toISOString().slice(0, 10);

const decision = (court: string, date: string, source: number) => {
  const id = createSafeId<"caseLawDecision">();
  return {
    id,
    sourceId: sourceAt(source),
    ...decisionDocketColumns({
      caseNumber: `1 Cdo ${id}/2021`,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      country: COUNTRY,
    }),
    court,
    country: COUNTRY,
    language: "cs",
    decisionDate: date,
    metadata: {},
  };
};

/** A write batch spread over the year's days and the courts, as ingestion lands. */
const writeBatch = (salt: number) =>
  Array.from({ length: WRITE_BATCH }, (_, index) =>
    decision(
      COURTS[index % COURTS.length] ?? panic("No court"),
      dayOf(2020, (index * 7 + salt) % 366),
      index,
    ),
  );

const blocksSchema = v.array(v.object({ blocks: v.number() }));

/** Pages every relation fetched in this transaction so far. */
const transactionBlocks = async (tx: Pick<GatedTestDb, "execute">) =>
  v
    .parse(
      blocksSchema,
      executedRows(
        await tx.execute(
          sql`SELECT sum(pg_stat_get_xact_blocks_fetched(oid))::float8 AS blocks FROM pg_class`,
        ),
      ),
    )
    .at(0)?.blocks ?? panic("No transaction block count");

/** Ends a measured transaction so the write it measured is undone. */
/** The database's own clock in milliseconds: elapsed time as it measured it. */
const databaseClock = async (tx: Pick<GatedTestDb, "execute">) =>
  v
    .parse(
      v.array(v.object({ ms: v.number() })),
      executedRows(
        await tx.execute(
          sql`SELECT extract(epoch FROM clock_timestamp())::float8 * 1000 AS ms`,
        ),
      ),
    )
    .at(0)?.ms ?? panic("No database clock");

class RolledBackError extends Error {
  override name = "RolledBackError";
}

/**
 * One write measured in a transaction that rolls back, so every measurement
 * starts from the same table. Without the calendar, its decision triggers
 * are disabled inside that transaction.
 */
/**
 * How much of the calendar a measured write runs: none of it, only the
 * projection of each decision, or the projection and its deltas.
 */
type CalendarWork = "off" | "projection" | "full";

const DISABLED_FOR: Record<CalendarWork, readonly string[]> = {
  off: ["write", "update", "delete"].map(
    (trigger) =>
      `ALTER TABLE case_law_decisions DISABLE TRIGGER case_law_calendar_decision_${trigger}`,
  ),
  projection: ["insert", "update", "delete"].map(
    (trigger) =>
      `ALTER TABLE case_law_calendar_projections DISABLE TRIGGER case_law_calendar_projection_${trigger}`,
  ),
  full: [],
};

const measureWrite = async (
  database: GatedTestDb,
  calendar: CalendarWork,
  write: (
    tx: Pick<GatedTestDb, "execute" | "insert" | "update">,
  ) => Promise<unknown>,
) => {
  const measured: { value: { blocks: number; ms: number } | null } = {
    value: null,
  };
  await database
    .transaction(async (tx) => {
      for (const statement of DISABLED_FOR[calendar]) {
        // db-await-in-loop: trigger toggles inside the measured transaction.
        await tx.execute(sql.raw(statement));
      }
      const before = await transactionBlocks(tx);
      const started = await databaseClock(tx);
      await write(tx);
      const ms = (await databaseClock(tx)) - started;
      measured.value = {
        blocks: (await transactionBlocks(tx)) - before,
        ms,
      };
      throw new RolledBackError();
    })
    .catch((error: unknown) => {
      if (!(error instanceof RolledBackError)) {
        throw error;
      }
    });
  return measured.value ?? panic("The write was not measured");
};

/** The cheaper of two runs: the first warms what the second reuses. */
const settledWrite = async (
  database: GatedTestDb,
  calendar: CalendarWork,
  write: (
    tx: Pick<GatedTestDb, "execute" | "insert" | "update">,
  ) => Promise<unknown>,
) => {
  const first = await measureWrite(database, calendar, write);
  const second = await measureWrite(database, calendar, write);
  return first.blocks <= second.blocks ? first : second;
};

/** Fold both queues until empty; pages and time of the whole drain. */
const drainFold = async (database: GatedTestDb, calendar: boolean) => {
  const statement = calendar
    ? sql`SELECT (population.folded + calendar.folded)::integer AS folded,
        population.done AND calendar.done AS done
      FROM public.fold_case_law_population_counts(2048) population,
        public.fold_case_law_calendar_counts(2048) calendar`
    : sql`SELECT folded, done FROM public.fold_case_law_population_counts(2048)`;
  let folded = 0;
  let blocks = 0;
  const started = await databaseClock(database);
  for (let batch = 0; batch < 256; batch += 1) {
    // db-await-in-loop: each fold batch is its own transaction, as the owner runs it.
    const step = await database.transaction(async (tx) => {
      const before = await transactionBlocks(tx);
      const row = v.parse(
        v.object({ folded: v.number(), done: v.boolean() }),
        executedRows(await tx.execute(statement)).at(0),
      );
      return { ...row, blocks: (await transactionBlocks(tx)) - before };
    });
    folded += step.folded;
    blocks += step.blocks;
    if (step.done) {
      return {
        folded,
        blocks,
        ms: (await databaseClock(database)) - started,
      };
    }
  }
  return panic("The fold did not drain");
};

const insertCommitted = async (
  database: GatedTestDb,
  rows: ReturnType<typeof writeBatch>,
  calendar: boolean,
) => {
  await database.transaction(async (tx) => {
    if (!calendar) {
      await tx.execute(
        sql`ALTER TABLE case_law_decisions DISABLE TRIGGER case_law_calendar_decision_write`,
      );
    }
    await tx.insert(caseLawDecisions).values(rows);
    if (!calendar) {
      // DDL commits with the transaction: switch the trigger back on.
      await tx.execute(
        sql`ALTER TABLE case_law_decisions ENABLE TRIGGER case_law_calendar_decision_write`,
      );
    }
  });
};

describe.skipIf(!enabled)("calendar counts on PostgreSQL", () => {
  // timeout: a year of daily folds and three fixture phases on PostgreSQL.
  test(
    "the write path, the fold and a dense year's months stay bounded",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for query perf");
      const processDatabase = decodeURIComponent(
        new URL(databaseUrl).pathname.slice(1),
      );
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "calendar",
        timeoutMs: CALENDAR_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          await deadline.run("seed", async () => {
            for (const seed of ["population", "calendar"]) {
              // db-await-in-loop: the empty corpus completes each seed in one call.
              await db.execute(
                sql.raw(
                  `SELECT * FROM public.seed_case_law_${seed}_counts(2048)`,
                ),
              );
            }
            await db.insert(caseLawSources).values(
              SOURCES.map((id, index) =>
                caseLawSourceRow({
                  id,
                  adapterKey: `calendar-${String(index)}`,
                  name: `Kalendář ${String(index)}`,
                }),
              ),
            );
            // A settled corpus to write into: one batch already counted.
            await insertCommitted(db, writeBatch(0), true);
            await drainFold(db, true);
          });

          // (2) Write cost: the same batch with and without the calendar.
          const rows = writeBatch(1);
          const insert = async (
            tx: Pick<GatedTestDb, "execute" | "insert" | "update">,
          ) => await tx.insert(caseLawDecisions).values(rows);
          const insertWith = await settledWrite(db, "full", insert);
          const insertProjection = await settledWrite(db, "projection", insert);
          const insertWithout = await settledWrite(db, "off", insert);
          const redate = async (
            tx: Pick<GatedTestDb, "execute" | "insert" | "update">,
          ) =>
            await tx.execute(
              sql`UPDATE case_law_decisions SET decision_date = decision_date + 1
                WHERE id = (SELECT id FROM case_law_decisions ORDER BY id LIMIT 1)`,
            );
          const updateWith = await settledWrite(db, "full", redate);
          const updateWithout = await settledWrite(db, "off", redate);
          log({
            measure: "write",
            decisions: WRITE_BATCH,
            insertPagesWith: insertWith.blocks,
            insertPagesProjectionOnly: insertProjection.blocks,
            insertPagesWithout: insertWithout.blocks,
            insertMsWith: insertWith.ms,
            insertMsProjectionOnly: insertProjection.ms,
            insertMsWithout: insertWithout.ms,
            pagesPerDecisionWithout: insertWithout.blocks / WRITE_BATCH,
            pagesPerDecisionWith: insertWith.blocks / WRITE_BATCH,
            projectionPagesPerDecision:
              (insertProjection.blocks - insertWithout.blocks) / WRITE_BATCH,
            deltaPagesPerDecision:
              (insertWith.blocks - insertProjection.blocks) / WRITE_BATCH,
            updatePagesWith: updateWith.blocks,
            updatePagesWithout: updateWithout.blocks,
          });

          // (2) Fold throughput: a batch's queues before and after the calendar.
          await insertCommitted(db, writeBatch(2), false);
          const foldBefore = await drainFold(db, false);
          await insertCommitted(db, writeBatch(3), true);
          const foldAfter = await drainFold(db, true);
          log({
            measure: "fold",
            decisions: WRITE_BATCH,
            deltasBefore: foldBefore.folded,
            pagesBefore: foldBefore.blocks,
            msBefore: foldBefore.ms,
            deltasAfter: foldAfter.folded,
            pagesAfter: foldAfter.blocks,
            msAfter: foldAfter.ms,
            decisionsPerSecondBefore: (WRITE_BATCH * 1000) / foldBefore.ms,
            decisionsPerSecondAfter: (WRITE_BATCH * 1000) / foldAfter.ms,
          });

          // (1) A dense court-year: every day from each source, arriving
          // interleaved with other courts' writes and folded in small
          // batches, so its counts are spread over the heap.
          await deadline.run("dense year", async () => {
            // One day at a time, as a court's decisions arrive over years:
            // each day's rows from every source land with other courts'
            // writes and are folded before the next day, so the court's
            // counts are spread over the heap rather than packed together.
            for (let day = 0; day < 365; day += 1) {
              // db-await-in-loop: each day lands and folds before the next.
              await insertCommitted(
                db,
                [
                  ...SOURCES.map((_, source) =>
                    decision(DENSE_COURT, dayOf(DENSE_YEAR, day), source),
                  ),
                  ...Array.from({ length: 24 }, (_, index) =>
                    decision(
                      COURTS[(day + index) % COURTS.length] ??
                        panic("No court"),
                      dayOf(
                        DENSE_YEAR - 1 - (index % 3),
                        (day * 5 + index) % 365,
                      ),
                      index,
                    ),
                  ),
                ],
                true,
              );
              // db-await-in-loop: the fold drains each day as the owner would.
              await drainFold(db, true);
            }
            // As autovacuum leaves them: dead queue tuples gone, pages all-visible.
            await db.execute(sql`VACUUM (ANALYZE) case_law_calendar_deltas`);
            await db.execute(sql`VACUUM (ANALYZE) case_law_calendar_counts`);
          });
          // The reader's access to the counts ships in a later release; the
          // read is measured as that release will serve it.
          await grantCalendarToReader(db);
          const { db: measuring } = openClient({
            max: 1,
            connection: QUERY_PERF_CONNECTION_SETTINGS,
          });
          const level = async (query: { year?: number; month?: number }) => {
            const read = async () =>
              await measureRequestWork({
                label: `calendar ${JSON.stringify(query)}`,
                database: measuring,
                processDatabase,
                run: async (caseLawDb) =>
                  await caseLawDb(
                    async (tx) =>
                      await readCalendarLevel(
                        tx,
                        COUNTRY,
                        { court: DENSE_COURT, ...query },
                        "counts",
                      ),
                  ),
              });
            await read();
            return await read();
          };
          const months = await level({ year: DENSE_YEAR });
          const daysOfMonth = await level({ year: DENSE_YEAR, month: 6 });
          const years = await level({});
          const budget = readBudgetPages("request.caseLaw.browseCalendar");
          log({
            measure: "dense-year",
            dayRows: 365 * SOURCES.length,
            monthsPages: months.sharedBlocks,
            daysPages: daysOfMonth.sharedBlocks,
            yearsPages: years.sharedBlocks,
            budget,
          });
          expect(months.value).toMatchObject({ level: "months" });
          expect(months.sharedBlocks).toBeLessThanOrEqual(budget);
          expect(daysOfMonth.sharedBlocks).toBeLessThanOrEqual(budget);
          expect(years.sharedBlocks).toBeLessThanOrEqual(budget);
        },
      });
    },
    CALENDAR_TIMEOUT_MS + 60_000,
  );
});
