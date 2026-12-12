import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  caseLawCalendarCounts,
  caseLawCalendarDeltas,
  caseLawDecisions,
  caseLawPopulationCounts,
  caseLawPopulationDeltas,
  caseLawSources,
  systemAuditRuns,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
  CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER,
} from "./population-count-limits";
import {
  CASE_LAW_POPULATION_FOLD_STEPS_PER_CHUNK,
  foldCaseLawPopulationAfterChunk,
} from "./population-fold";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});
afterAll(async () => await client.close());

const pending = async () => ({
  deltas: await db.$count(caseLawPopulationDeltas),
  calendarDeltas: await db.$count(caseLawCalendarDeltas),
});

test("folds both decision queues and audits the committed counts under the script run", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const subject = createSafeId<"systemScriptRun">();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "population-fold" }));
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
  const counts = await pending();
  expect(counts.deltas).toBeGreaterThan(0);
  expect(counts.calendarDeltas).toBeGreaterThan(0);
  expect(
    await foldCaseLawPopulationAfterChunk({
      rootDb: db,
      subject,
      signal: new AbortController().signal,
    }),
  ).toEqual({ outcome: "done", steps: 1, ...counts });
  expect(await pending()).toEqual({ deltas: 0, calendarDeltas: 0 });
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
  expect(
    await db
      .select({ actor: systemAuditRuns.actor, counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.subject, subject)),
  ).toEqual([{ actor: "system:case-law-population-fold", counts }]);
});

test("the step bound drains exactly one maintenance high water", () => {
  expect(CASE_LAW_POPULATION_FOLD_STEPS_PER_CHUNK).toBe(
    Math.ceil(
      CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER /
        CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
    ),
  );
});

test("bounds a backlog and resumes from the remaining deltas", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const subject = createSafeId<"systemScriptRun">();
  const options = { rootDb: db, subject, signal: new AbortController().signal };
  const steps = CASE_LAW_POPULATION_FOLD_STEPS_PER_CHUNK;
  const capacity = steps * CASE_LAW_POPULATION_FOLD_BATCH_LIMIT;
  await db.execute(sql`INSERT INTO public.case_law_population_deltas (kind,country,source_id,value,delta)
    SELECT 'country','CZE',${sourceId},'CZE',1 FROM generate_series(1,${capacity + 1})`);
  expect(await foldCaseLawPopulationAfterChunk(options)).toEqual({
    outcome: "bounded",
    deltas: capacity,
    calendarDeltas: 0,
    steps,
  });
  expect(await pending()).toEqual({ deltas: 1, calendarDeltas: 0 });
  expect(await foldCaseLawPopulationAfterChunk(options)).toEqual({
    outcome: "done",
    deltas: 1,
    calendarDeltas: 0,
    steps: 1,
  });
  expect(await pending()).toEqual({ deltas: 0, calendarDeltas: 0 });
  expect(
    await db
      .select({ total: caseLawPopulationCounts.total })
      .from(caseLawPopulationCounts)
      .where(eq(caseLawPopulationCounts.sourceId, sourceId)),
  ).toEqual([{ total: capacity + 1 }]);
  expect(
    await db.$count(systemAuditRuns, eq(systemAuditRuns.subject, subject)),
  ).toBe(steps + 1);
});

test.each([true, false])(
  "yields immediately on zero progress with calendar busy=%s",
  async (busy) => {
    // A single PGlite session cannot contend with its own advisory lock.
    const rootDb: Parameters<
      typeof foldCaseLawPopulationAfterChunk
    >[0]["rootDb"] = {
      transaction: async (work) =>
        await work({
          execute: async () =>
            await Promise.resolve([
              { population: 0, calendar: 0, done: false, busy },
            ]),
        }),
    };
    expect(
      await foldCaseLawPopulationAfterChunk({
        rootDb,
        subject: createSafeId<"systemScriptRun">(),
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "contended", deltas: 0, calendarDeltas: 0, steps: 1 });
  },
);
