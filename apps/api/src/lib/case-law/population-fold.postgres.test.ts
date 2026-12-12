import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import {
  caseLawCalendarCounts,
  caseLawDecisions,
  caseLawPopulationCounts,
  caseLawPopulationDeltas,
  caseLawSources,
  systemAuditRuns,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";

import { CASE_LAW_POPULATION_FOLD_BATCH_LIMIT } from "./population-count-limits";
import {
  foldCaseLawPopulationAfterChunk,
  foldCaseLawPopulationStep,
} from "./population-fold";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "population fold across sessions",
  () => {
    test("yields to a population lock and counts decisions once across overlapping scheduler and loader transactions", async () => {
      const url =
        process.env["DATABASE_URL"] ??
        panic("Population fold requires DATABASE_URL");
      await withGatedTestClients(url, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const { db: scheduler } = openClient({ max: 1 });
        const sourceId = createSafeId<"caseLawSource">();
        const subject = createSafeId<"systemScriptRun">();
        const runId = createSafeId<"schedulerJobRun">();
        const fold = async () =>
          await foldCaseLawPopulationAfterChunk({
            rootDb: db,
            subject,
            signal: new AbortController().signal,
          });
        const pending = async () =>
          await db.$count(
            caseLawPopulationDeltas,
            eq(caseLawPopulationDeltas.sourceId, sourceId),
          );
        await db
          .insert(caseLawSources)
          .values(
            caseLawSourceRow({ id: sourceId, adapterKey: `fold-${sourceId}` }),
          );
        try {
          expect((await fold()).outcome).toBe("done");
          await db.insert(caseLawDecisions).values(
            [1, 2].map((number) => ({
              id: createSafeId<"caseLawDecision">(),
              sourceId,
              country: "CZE",
              language: "cs",
              court: "Nejvyšší soud",
              caseNumber: `25 Cdo ${number}/2020`,
              decisionDate: "2020-04-15",
              fulltext: "Rozsudek",
            })),
          );
          const queued = await pending();
          expect(queued).toBeGreaterThan(0);
          await scheduler.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtext('case-law-population-fold'))`,
            );
            // The independent calendar queue can make progress on the first step.
            const first = await fold();
            expect(first.calendarDeltas).toBeGreaterThan(0);
            expect(first.deltas).toBe(0);
            expect(await fold()).toEqual({
              outcome: "contended",
              deltas: 0,
              calendarDeltas: 0,
              steps: 1,
            });
            expect(await pending()).toBe(queued);
            const step = await foldCaseLawPopulationStep(tx, {
              size: CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
              subject: runId,
            });
            expect(step.population).toBe(queued);
            // The scheduler's deletes are still invisible to the loader.
            expect(await pending()).toBe(queued);
            expect(await fold()).toEqual({
              outcome: "contended",
              deltas: 0,
              calendarDeltas: 0,
              steps: 1,
            });
          });
          expect((await fold()).outcome).toBe("done");
          expect(await pending()).toBe(0);
          expect(
            await db
              .select({ total: caseLawPopulationCounts.total })
              .from(caseLawPopulationCounts)
              .where(
                and(
                  eq(caseLawPopulationCounts.sourceId, sourceId),
                  eq(caseLawPopulationCounts.kind, "country"),
                ),
              ),
          ).toEqual([{ total: 2 }]);
          expect(
            await db
              .select({ total: caseLawCalendarCounts.total })
              .from(caseLawCalendarCounts)
              .where(
                and(
                  eq(caseLawCalendarCounts.sourceId, sourceId),
                  eq(caseLawCalendarCounts.granularity, "day"),
                ),
              ),
          ).toEqual([{ total: 2 }]);
        } finally {
          await db
            .delete(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId));
          await fold();
          await db
            .delete(caseLawSources)
            .where(eq(caseLawSources.id, sourceId));
          await db
            .delete(systemAuditRuns)
            .where(eq(systemAuditRuns.subject, subject));
          await db
            .delete(systemAuditRuns)
            .where(eq(systemAuditRuns.subject, runId));
        }
      });
    }, 30_000); // timeout: two sessions and several committed folds.
  },
);
