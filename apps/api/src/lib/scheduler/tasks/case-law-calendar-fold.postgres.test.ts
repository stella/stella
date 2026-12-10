import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  caseLawCalendarCounts,
  caseLawCalendarDeltas,
  caseLawCalendarSeedState,
  caseLawDecisions,
  caseLawSources,
  schedulerJobs,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  createCaseLawPopulationFoldTask,
  FOLD_CASE_LAW_POPULATION_COUNTS_TASK,
} from "./case-law-population-fold";

/**
 * The calendar fold against real PostgreSQL: a writer's transaction open
 * across a fold keeps its deltas counted as backlog, and a fold run that
 * finds the calendar lock held by a seed batch keeps going.
 */

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const databaseUrl = () =>
  process.env["DATABASE_URL"] ??
  panic("Calendar fold proof requires DATABASE_URL");

const FOLD_LOCK = sql`hashtext('case-law-calendar-fold')`;

const foldState = async (db: Pick<SchedulerDb, "execute">) =>
  v.parse(
    v.object({ through: v.number(), handedOut: v.number() }),
    executedRows(
      await db.execute(sql`
        SELECT seed.folded_through::float8 AS through,
          coalesce(pg_sequence_last_value(pg_get_serial_sequence('public.case_law_calendar_deltas', 'id')::regclass), 0)::float8 AS "handedOut"
        FROM public.case_law_calendar_seed_state seed WHERE seed.slot = 0
      `),
    ).at(0),
  );

/** Fold until the queue is empty and the frontier has settled past it. */
const settle = async (db: Pick<SchedulerDb, "execute">) => {
  for (let round = 0; round < 8; round += 1) {
    // db-await-in-loop: each fold commits before the next looks again.
    await db.execute(
      sql`SELECT * FROM public.fold_case_law_calendar_counts(2048)`,
    );
  }
};

const delta = (sourceId: string, court: string) => ({
  country: "CZE",
  court,
  granularity: "day" as const,
  period: "2020-06-15",
  sourceId:
    asTestRaw<ReturnType<typeof createSafeId<"caseLawSource">>>(sourceId),
  delta: 1,
});

const withSource = async (
  db: SchedulerDb,
  work: (sourceId: string, court: string) => Promise<void>,
) => {
  const sourceId = createSafeId<"caseLawSource">();
  const court = `Calendar fold ${sourceId}`;
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `calendar-fold-${sourceId}`,
    name: "Calendar fold fixture",
  });
  try {
    await work(sourceId, court);
  } finally {
    await settle(db);
    await db
      .delete(caseLawCalendarCounts)
      .where(eq(caseLawCalendarCounts.sourceId, sourceId));
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
};

describe.skipIf(!enabled)("calendar fold (postgres)", () => {
  test("deltas of a transaction open across a fold stay above the frontier until it ends", async () => {
    await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      const { db: writer } = openClient({ max: 1 });
      const typed = asTestRaw<SchedulerDb>(db);
      await settle(typed);
      await withSource(typed, async (sourceId, court) => {
        const lowerReady = Promise.withResolvers<number>();
        const releaseLower = Promise.withResolvers<undefined>();
        const pendingWriter = Result.tryPromise({
          try: async () =>
            await writer.transaction(async (tx) => {
              // A queue writer already holds a transaction id when it draws
              // an identity: it wrote a decision or a projection first.
              await tx.execute(sql`SELECT pg_current_xact_id()`);
              const [row] = await tx
                .insert(caseLawCalendarDeltas)
                .values(delta(sourceId, court))
                .returning({ id: caseLawCalendarDeltas.id });
              lowerReady.resolve(
                row?.id ?? panic("Lower delta was not inserted"),
              );
              await releaseLower.promise;
            }),
          catch: (cause: unknown) => {
            lowerReady.reject(cause);
            return cause;
          },
        });
        let lowerId = 0;
        try {
          lowerId = await lowerReady.promise;
          const [higher] = await db
            .insert(caseLawCalendarDeltas)
            .values(delta(sourceId, court))
            .returning({ id: caseLawCalendarDeltas.id });
          expect(higher?.id).toBeGreaterThan(lowerId);
          // Folds that see only the higher identity, before the writer ends.
          await settle(typed);
          expect((await foldState(typed)).through).toBeLessThan(lowerId);
        } finally {
          releaseLower.resolve(undefined);
          expect((await pendingWriter).isOk()).toBe(true);
        }
        // The writer committed: its delta is backlog until it is folded and
        // the frontier settles, which waits for every older transaction in
        // the cluster; the frontier never passes an identity still pending.
        const state = await foldState(typed);
        expect(state.handedOut - state.through).toBeGreaterThan(0);
        expect(state.through).toBeLessThan(lowerId);
        await settle(typed);
        const settled = await foldState(typed);
        expect(settled.through).toBeLessThanOrEqual(settled.handedOut);
      });
    });
  }, 30_000); // timeout: two connections and several committed folds on real PostgreSQL.

  test("a seed batch and a fold step that meet mid-batch both finish", async () => {
    await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      const { db: rowHolder } = openClient({ max: 1 });
      const { db: seeder } = openClient({ max: 1 });
      const { db: folder } = openClient({ max: 1 });
      const typed = asTestRaw<SchedulerDb>(db);
      await settle(typed);
      await withSource(typed, async (sourceId, court) => {
        const decisionId = createSafeId<"caseLawDecision">();
        await db.insert(caseLawDecisions).values({
          id: decisionId,
          caseNumber: `calendar seed ${decisionId}`,
          country: "CZE",
          court,
          language: "cs",
          sourceId: asTestRaw(sourceId),
          decisionDate: "2020-06-15",
        });
        // The seed scans this source next, from its first decision.
        await db
          .update(caseLawCalendarSeedState)
          .set({ phase: "scan", sourceId: asTestRaw(sourceId), cursor: null })
          .where(eq(caseLawCalendarSeedState.slot, 0));
        const waiting = async (pids: number[]) =>
          v.parse(
            v.object({ waiting: v.number() }),
            executedRows(
              await db.execute(sql`
                SELECT count(*)::integer AS waiting FROM pg_stat_activity
                WHERE pid IN (${sql.join(
                  pids.map((pid) => sql`${pid}`),
                  sql`, `,
                )}) AND wait_event_type = 'Lock'
              `),
            ).at(0),
          ).waiting;
        const pidOf = async (connection: Pick<SchedulerDb, "execute">) =>
          v.parse(
            v.object({ pid: v.number() }),
            executedRows(
              await connection.execute(sql`SELECT pg_backend_pid() AS pid`),
            ).at(0),
          ).pid;
        const seederPid = await pidOf(seeder);
        const folderPid = await pidOf(folder);
        const untilWaiting = async (pids: number[], count: number) => {
          for (let poll = 0; poll < 200; poll += 1) {
            // db-await-in-loop: poll the lock waits until the step reaches them.
            if ((await waiting(pids)) >= count) {
              return true;
            }
            // db-await-in-loop: a short database-side pause between polls.
            await db.execute(sql`SELECT pg_sleep(0.02)`);
          }
          return false;
        };
        const release = Promise.withResolvers<undefined>();
        const held = Promise.withResolvers<undefined>();
        // A writer holds the decision the seed must lock first.
        const holding = rowHolder.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT id FROM case_law_decisions WHERE id = ${decisionId} FOR UPDATE`,
          );
          held.resolve(undefined);
          await release.promise;
        });
        await held.promise;
        try {
          const seeding = Result.tryPromise(
            async () =>
              await seeder.execute(
                sql`SELECT * FROM public.seed_case_law_calendar_counts(256)`,
              ),
          );
          expect(await untilWaiting([seederPid], 1)).toBe(true);
          const folding = Result.tryPromise(
            async () =>
              await folder.execute(
                sql`SELECT * FROM public.fold_case_law_calendar_counts(2048)`,
              ),
          );
          // Let the fold reach whatever it waits on, then free the decision.
          await untilWaiting([seederPid, folderPid], 2);
          release.resolve(undefined);
          await holding;
          const [seeded, folded] = await Promise.all([seeding, folding]);
          // The innermost cause: the database's own error.
          const cause = (error: unknown): string => {
            if (!(error instanceof Error)) {
              return String(error);
            }
            return error.cause === undefined
              ? error.message
              : cause(error.cause);
          };
          const outcome = (result: typeof seeded) =>
            result.isOk() ? "ok" : cause(result.error);
          expect([outcome(seeded), outcome(folded)]).toEqual(["ok", "ok"]);
        } finally {
          release.resolve(undefined);
          await holding;
          await db
            .update(caseLawCalendarSeedState)
            .set({ phase: "complete", sourceId: null, cursor: null })
            .where(eq(caseLawCalendarSeedState.slot, 0));
          await db
            .delete(caseLawDecisions)
            .where(eq(caseLawDecisions.id, decisionId));
        }
      });
    });
  }, 30_000); // timeout: three connections meeting on row and advisory locks on real PostgreSQL.

  test("a fold run that finds the calendar lock held keeps folding once it is free", async () => {
    await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      const { db: holder } = openClient({ max: 1 });
      const typed = asTestRaw<SchedulerDb>(db);
      await settle(typed);
      await withSource(typed, async (sourceId, court) => {
        await db
          .insert(caseLawCalendarDeltas)
          .values(Array.from({ length: 3 }, () => delta(sourceId, court)));
        // A seed batch holding the fold lock while it drains its own deltas.
        const release = Promise.withResolvers<undefined>();
        const locked = Promise.withResolvers<undefined>();
        const holding = holder.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(${FOLD_LOCK})`);
          locked.resolve(undefined);
          await release.promise;
        });
        await locked.promise;
        const [job] = await db
          .insert(schedulerJobs)
          .values({
            id: `calendar-fold-${sourceId}`,
            description: "Calendar fold fixture",
            nextRunAt: new Date("2026-12-01T12:00:00Z"),
            schedule: { type: "interval", everyMs: 60_000 },
            task: FOLD_CASE_LAW_POPULATION_COUNTS_TASK,
          })
          .returning();
        try {
          const task = createCaseLawPopulationFoldTask({
            createRuntime: (options) =>
              createScriptBackfillRuntime({
                ...onSuppliedSlot(options, {
                  tryAcquire: async () => true,
                  release: () => {},
                }),
                readVerdict: async () => ({ kind: "normal", signals: [] }),
              }),
          });
          await task({
            db: typed,
            job: job ?? panic("Fold job fixture was not inserted"),
            dueAt: DueSlot.of(
              job ?? panic("Fold job fixture was not inserted"),
            ),
            payload: null,
            runId: createSafeId<"schedulerJobRun">(),
            scheduleContinuation: () => {},
            signal: new AbortController().signal,
            // The holder lets go once the run has found the lock busy.
            logger: asTestRaw({
              ...logger,
              info: (message: string, attributes?: Record<string, unknown>) => {
                if (message === "scheduler.case_law_population_folded") {
                  release.resolve(undefined);
                }
                logger.info(message, asTestRaw(attributes));
              },
            }),
          });
          await holding;
          expect(
            await db
              .select({ id: caseLawCalendarDeltas.id })
              .from(caseLawCalendarDeltas)
              .where(eq(caseLawCalendarDeltas.court, court)),
          ).toEqual([]);
        } finally {
          await db
            .delete(schedulerJobs)
            .where(eq(schedulerJobs.id, `calendar-fold-${sourceId}`));
        }
      });
    });
  }, 30_000); // timeout: a held lock released after a pause, then a full fold run on real PostgreSQL.
});
