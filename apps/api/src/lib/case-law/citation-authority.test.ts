import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import {
  DECISION_INSTANCE,
  DECISION_INSTANCE_METADATA_KEY,
  storedDecisionInstanceOf,
} from "@stll/api-contract/decision-instance";
import {
  defaultConfig,
  STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP,
} from "@stll/db-load-gate/health";
import type {
  HealthConfig,
  Verdict,
  VerdictKind,
} from "@stll/db-load-gate/health";

import {
  caseLawCitationAuthoritySweep,
  caseLawCitations,
  caseLawCourtDirectoryRanks,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CITATION_AUTHORITY_WRITE_TOLERANCE,
  citationAuthorityBatchConfig,
  type CitationContributionWeight,
  citationContributionWeight,
  createCitationAuthoritySweep,
  hasResolvedCitations,
  invalidateRemovedCitationAuthorityTx,
  recomputeCitationAuthorityBatch,
} from "@/api/lib/case-law/citation-authority";
import {
  type CitationInput,
  citationScore,
} from "@/api/lib/case-law/citation-score";
import { usCourtDirectoryRankRows } from "@/api/lib/case-law/court-ranks";
import { flattenCourtWeightEntries } from "@/api/lib/case-law/court-weights";
import type { CourtWeightEntry } from "@/api/lib/case-law/court-weights";
import { POLARITY } from "@/api/lib/case-law/polarity/consts";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import { createTestPglite } from "@/api/tests/pglite-test-db";

// The materialized citation_authority column must equal citationScore()
// evaluated at the same instant, so moving the blend out of the per-query
// SQL into a precomputed column does not change ranking. `now` is pinned
// on both sides because the value decays continuously with time.
//
// The sweep is now batched, which adds a second thing to pin: batching must be
// arithmetic-neutral. A sweep run one decision at a time and a sweep run in one
// batch have to leave the corpus in the same state, or the bound that makes the
// statement survive a growing corpus has bought a different ranking.

const NOW = new Date("2026-06-05T00:00:00.000Z");

/**
 * What cites the fixture's cited decision, as `citationScore` sees it.
 *
 * Two unclassified citations and one negative treatment: the corpus is mostly
 * unclassified, so the fixture has to carry both cases or the SQL could weigh
 * NULL polarity any way it liked and still match.
 */
const CITED_CITATIONS = [
  {
    citingCourt: "Nejvyšší soud",
    citingCountry: "CZE",
    citingCourtId: null,
    citingInstance: null,
    citingDate: "2025-01-01",
  },
  {
    citingCourt: "Krajský soud",
    citingCountry: "CZE",
    citingCourtId: null,
    citingInstance: null,
    citingDate: "2018-01-01",
  },
  {
    citingCourt: "Nejvyšší soud",
    citingCountry: "CZE",
    citingCourtId: null,
    citingInstance: null,
    citingDate: "2024-01-01",
    polarity: POLARITY.NEGATIVE,
  },
] as const satisfies readonly CitationInput[];

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const sourceId = createSafeId<"caseLawSource">();
const citedId = createSafeId<"caseLawDecision">();
const supremeCitingId = createSafeId<"caseLawDecision">();
const regionalCitingId = createSafeId<"caseLawDecision">();
const overrulingCitingId = createSafeId<"caseLawDecision">();
const orphanId = createSafeId<"caseLawDecision">();

/** The seeded weights, as the migrated table gives them to production. */
const SEED_MAP = courtWeightMapFromSeed();
const SEED_ENTRIES = flattenCourtWeightEntries(SEED_MAP);

type SweepOptions = {
  now?: Date;
  courtWeightEntries?: CourtWeightEntry[];
  contributionWeight?: CitationContributionWeight;
};

type SweepTotals = {
  scanned: number;
  written: number;
  cited: number;
  batches: number;
};

/**
 * Walk one whole pass at the given batch size, and report what it did. Each
 * batch starts where the last one stopped; a short batch ends the pass.
 */
const sweep = async (
  limit: number,
  options: SweepOptions = {},
): Promise<SweepTotals> => {
  const now = options.now ?? NOW;
  const totals = { scanned: 0, written: 0, cited: 0, batches: 0 };
  let after: string | null = null;
  for (let turn = 0; turn < 200; turn += 1) {
    const position: string | null = after;
    const batch: Awaited<ReturnType<typeof recomputeCitationAuthorityBatch>> =
      await db.transaction(
        async (tx) =>
          await recomputeCitationAuthorityBatch(tx, {
            after: position,
            limit,
            now: { type: "pinned", at: now },
            ...(options.contributionWeight
              ? { contributionWeight: options.contributionWeight }
              : {}),
            courtWeightEntries: options.courtWeightEntries ?? SEED_ENTRIES,
          }),
      );
    totals.scanned += batch.scanned;
    totals.written += batch.written;
    totals.cited += batch.cited;
    totals.batches += 1;
    after = batch.lastId;
    if (batch.scanned < limit) {
      return totals;
    }
  }
  throw new Error("the citation-authority sweep did not terminate");
};

/**
 * Put every decision back to the never-computed defaults, so the next pass
 * has to write all of them.
 */
const resetAuthority = async (): Promise<void> => {
  await db.execute(
    sql`UPDATE case_law_decisions SET citation_authority = 0, citation_count = 0`,
  );
};

/** Every decision tuple's header: `xmax` is where an update or lock lands. */
const tupleHeaders = async (): Promise<unknown> =>
  await db.execute(sql`
    SELECT id::text AS id, xmin::text AS xmin, xmax::text AS xmax
      FROM case_law_decisions
     ORDER BY id
  `);

// createTestPglite()'s full in-process build (no PGLITE_TEST_SNAPSHOT) is
// close enough to bun:test's 5s default hook timeout that running this file
// alongside others in the same worker occasionally tips it over; match the
// { timeout: 30_000 } convention used by the other pglite fixtures
// (entity-filters.differential.test.ts, legislation/ingestion.test.ts).
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    // Calendar-only decision dates are UTC midnights in the TypeScript
    // reference implementation. A non-UTC database session must produce the
    // same score instead of applying its local offset during the implicit cast.
    await db.execute(sql.raw("SET TIME ZONE 'Europe/Prague'"));
    // The directory ranks the seed migrations give production.
    await db
      .insert(caseLawCourtDirectoryRanks)
      .values(usCourtDirectoryRankRows());

    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: "test",
      name: "Test source",
    });

    await db.insert(caseLawDecisions).values([
      {
        id: citedId,
        sourceId,
        caseNumber: "1 Cdo 1/2020",
        court: "Okresní soud",
        country: "CZE",
        language: "cs",
        decisionDate: "2020-01-01",
      },
      {
        id: supremeCitingId,
        sourceId,
        caseNumber: "2 Cdo 2/2025",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        decisionDate: "2025-01-01",
      },
      {
        id: regionalCitingId,
        sourceId,
        caseNumber: "3 Co 3/2018",
        court: "Krajský soud",
        country: "CZE",
        language: "cs",
        decisionDate: "2018-01-01",
      },
      {
        id: orphanId,
        sourceId,
        caseNumber: "4 Cdo 4/2021",
        court: "Okresní soud",
        country: "CZE",
        language: "cs",
        decisionDate: "2021-01-01",
      },
      {
        id: overrulingCitingId,
        sourceId,
        caseNumber: "5 Cdo 5/2024",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        decisionDate: "2024-01-01",
      },
    ]);

    await db.insert(caseLawCitations).values([
      {
        citingDecisionId: supremeCitingId,
        citedDecisionId: citedId,
        citationText: "1 Cdo 1/2020",
      },
      {
        citingDecisionId: regionalCitingId,
        citedDecisionId: citedId,
        citationText: "1 Cdo 1/2020",
      },
      {
        citingDecisionId: overrulingCitingId,
        citedDecisionId: citedId,
        citationText: "1 Cdo 1/2020",
        polarity: POLARITY.NEGATIVE,
      },
    ]);

    await sweep(1000);
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await client.close();
});

const authorityOf = async (id: SafeId<"caseLawDecision">): Promise<number> => {
  const [row] = await db
    .select({ a: caseLawDecisions.citationAuthority })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  return row?.a ?? Number.NaN;
};

const countOf = async (id: SafeId<"caseLawDecision">): Promise<number> => {
  const [row] = await db
    .select({ n: caseLawDecisions.citationCount })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  return row?.n ?? Number.NaN;
};

const snapshot = async (): Promise<
  { id: string; authority: number | null; count: number | null }[]
> =>
  await db
    .select({
      id: caseLawDecisions.id,
      authority: caseLawDecisions.citationAuthority,
      count: caseLawDecisions.citationCount,
    })
    .from(caseLawDecisions)
    .orderBy(caseLawDecisions.id);

test("materialized authority equals citationScore() at the same instant", async () => {
  const expected = citationScore([...CITED_CITATIONS], NOW, SEED_MAP);

  // Not vacuous: the negative treatment is a citation the sum has to drop.
  // Ignoring polarity would score the same fixture higher, so a SQL twin that
  // forgot the polarity CASE could not pass the equality below.
  const ignoringPolarity = citationScore(
    CITED_CITATIONS.map(
      ({
        citingCourt,
        citingCountry,
        citingCourtId,
        citingInstance,
        citingDate,
      }) => ({
        citingCourt,
        citingCountry,
        citingCourtId,
        citingInstance,
        citingDate,
      }),
    ),
    NOW,
    SEED_MAP,
  );
  expect(ignoringPolarity).toBeGreaterThan(expected);

  expect(await authorityOf(citedId)).toBeCloseTo(expected, 9);
  // The overruling citation still counts: it is a citation, and the citator
  // exists to surface exactly that one.
  expect(await countOf(citedId)).toBe(3);
});

test("a listing-only citing decision weighs on nothing", async () => {
  // A row the corpus does not publish must not raise a published decision's
  // count or its rank. The live scorer in the search lateral and this
  // materialized column read the same citing side, so they gate it alike.
  const before = await countOf(citedId);
  const beforeAuthority = await authorityOf(citedId);
  expect(before).toBeGreaterThan(0);

  await db
    .update(caseLawDecisions)
    .set({
      metadata: { _stellaPartialObservation: { isListingOnly: true } },
    })
    .where(eq(caseLawDecisions.id, supremeCitingId));
  await sweep(1000);

  expect(await countOf(citedId)).toBe(before - 1);
  expect(await authorityOf(citedId)).toBeLessThan(beforeAuthority);

  // And it weighs again the moment its detail arrives.
  await db
    .update(caseLawDecisions)
    .set({ metadata: {} })
    .where(eq(caseLawDecisions.id, supremeCitingId));
  await sweep(1000);

  expect(await countOf(citedId)).toBe(before);
  expect(await authorityOf(citedId)).toBeCloseTo(beforeAuthority, 9);
});

test("a decision nobody cites is stored as counted, at zero", async () => {
  // NULL says no pass has reached the row, so the pass that does writes the
  // zero it finds.
  await db
    .update(caseLawDecisions)
    .set({ citationCount: null })
    .where(eq(caseLawDecisions.id, orphanId));
  expect(await countOf(orphanId)).toBeNaN();
  await sweep(1000);
  expect(await countOf(orphanId)).toBe(0);
});

test("a removed decision's citations leave no count until the next pass", async () => {
  const counted = await countOf(citedId);
  const uncited = await countOf(orphanId);
  await db.transaction(
    async (tx) =>
      await invalidateRemovedCitationAuthorityTx(tx, supremeCitingId),
  );
  // NaN is how `countOf` reads a row that holds no count.
  expect(await countOf(citedId)).toBeNaN();
  expect(await authorityOf(citedId)).toBe(0);
  expect(await countOf(orphanId)).toBe(uncited);
  await sweep(1000);
  expect(await countOf(citedId)).toBe(counted);
});

test("a decision with no incoming citations has zero authority", async () => {
  expect(await authorityOf(orphanId)).toBe(0);
  expect(await countOf(orphanId)).toBe(0);
  // The citing decisions themselves are not cited by anyone.
  expect(await authorityOf(supremeCitingId)).toBe(0);
  expect(await countOf(supremeCitingId)).toBe(0);
});

test("a more authoritative citing court yields higher authority", async () => {
  // Same single citation, supreme (weight 8) vs regional (weight 4),
  // controlling for date so only court weight differs.
  const supreme = citationScore(
    [
      {
        citingCourt: "Nejvyšší soud",
        citingCountry: "CZE",
        citingCourtId: null,
        citingInstance: null,
        citingDate: "2024-01-01",
      },
    ],
    NOW,
    SEED_MAP,
  );
  const regional = citationScore(
    [
      {
        citingCourt: "Krajský soud",
        citingCountry: "CZE",
        citingCourtId: null,
        citingInstance: null,
        citingDate: "2024-01-01",
      },
    ],
    NOW,
    SEED_MAP,
  );
  expect(supreme).toBeGreaterThan(regional);
});

test("a pass examines every decision once", async () => {
  const [{ n: total } = { n: 0 }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(caseLawDecisions);
  const walked = await sweep(2);
  expect(walked.scanned).toBe(total);
  expect(walked.cited).toBe(1);
  // Not vacuous: the pass took several batches, so the keyset resumed.
  expect(walked.batches).toBeGreaterThan(1);
});

test("a pass over an unchanged graph writes no tuple", async () => {
  // A decision nobody cites holds the zeroes a recompute would write, and a
  // cited one only drifts by its decay. Rewriting either says nothing new and
  // still writes a tuple and every index entry on it, on every pass.
  const before = await tupleHeaders();
  const again = await sweep(1000);
  expect(again.written).toBe(0);
  expect(await tupleHeaders()).toEqual(before);

  // Decay inside the tolerance is not a change worth a write either.
  const halfADayLater = new Date(NOW.getTime() + 43_200_000);
  const drifted = await sweep(1000, { now: halfADayLater });
  expect(drifted.written).toBe(0);
  expect(await tupleHeaders()).toEqual(before);
  // Not vacuous: the value did move, by less than the tolerance.
  const exactLater = citationScore(
    [...CITED_CITATIONS],
    halfADayLater,
    SEED_MAP,
  );
  const stored = await authorityOf(citedId);
  expect(exactLater).not.toBe(stored);
  expect(Math.abs(exactLater - stored)).toBeLessThanOrEqual(
    CITATION_AUTHORITY_WRITE_TOLERANCE,
  );

  // Decay beyond it is written, to the exact value at that instant.
  const yearsLater = new Date("2036-06-05T00:00:00.000Z");
  const decayed = await sweep(1000, { now: yearsLater });
  expect(decayed.written).toBe(1);
  expect(await authorityOf(citedId)).toBeCloseTo(
    citationScore([...CITED_CITATIONS], yearsLater, SEED_MAP),
    9,
  );

  // Restore the fixture's instant for the tests that follow.
  await sweep(1000);
  expect(await authorityOf(citedId)).toBeCloseTo(
    citationScore([...CITED_CITATIONS], NOW, SEED_MAP),
    9,
  );
});

test("batching is arithmetic-neutral", async () => {
  // The bound that makes the statement survive a growing corpus must not buy
  // a different ranking. One decision per batch and the whole corpus in one
  // batch have to leave the same values behind, to the last bit.
  await resetAuthority();
  const oneAtATime = await sweep(1);
  const perBatch = await snapshot();

  await resetAuthority();
  const allAtOnce = await sweep(1000);
  const single = await snapshot();

  expect(oneAtATime.written).toBe(allAtOnce.written);
  expect(oneAtATime.written).toBeGreaterThan(0);
  expect(oneAtATime.batches).toBeGreaterThan(allAtOnce.batches);
  expect(perBatch).toEqual(single);
});

/** The governor's settings, with no busy window and room to halve a small batch. */
const TEST_GOVERNOR = { ...defaultConfig, busyWindows: [], minSize: 1 };
const GOVERNOR_NOW = 1_000_000;

/** A load governor that answers each turn with the next scripted verdict. */
const scriptedVerdicts = (kinds: readonly VerdictKind[]) => {
  let turn = 0;
  return async (): Promise<Verdict> => {
    const kind = kinds[Math.min(turn, kinds.length - 1)] ?? "normal";
    turn += 1;
    return { kind, signals: [] };
  };
};

type GovernedSweepOptions = {
  intervalMs: number;
  initialSize?: number;
  verdicts?: readonly VerdictKind[];
  runBatch?: Parameters<typeof createCitationAuthoritySweep>[0]["runBatch"];
  clock?: () => number;
  config?: HealthConfig;
};

const governedSweep = ({
  config = TEST_GOVERNOR,
  intervalMs,
  initialSize = 2,
  verdicts = ["normal"],
  runBatch = async (work) => await db.transaction(work),
  clock = () => GOVERNOR_NOW,
}: GovernedSweepOptions) =>
  createCitationAuthoritySweep({
    runBatch,
    readVerdict: scriptedVerdicts(verdicts),
    config,
    initialSize,
    intervalMs,
    clock,
  });

const loadSeedEntries = async () => SEED_ENTRIES;

/**
 * Runs a sweep test from an empty position and puts the fixture back after
 * it, failing or not: the daemon ranks at the database's clock, and the
 * tests after this one read the fixture's instant.
 */
const withSweepFixture = async (body: () => Promise<void>): Promise<void> => {
  await db.execute(sql`DELETE FROM case_law_citation_authority_sweep`);
  try {
    await body();
  } finally {
    await sweep(1000);
  }
};

test("the continuous sweep resumes its pass and rests between passes", async () => {
  await withSweepFixture(async () => {
    const [{ n: total } = { n: 0 }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(caseLawDecisions);
    const step = async (intervalMs: number) => {
      const turn = await governedSweep({ intervalMs })(loadSeedEntries);
      if (turn.type !== "ran") {
        throw new Error(`expected an admitted batch, got ${turn.type}`);
      }
      return turn.step;
    };
    const hour = 3_600_000;

    // One pass, a batch per step, each step starting where the last one stopped.
    let scanned = 0;
    let steps = 0;
    for (; steps < 50; steps += 1) {
      const advanced = await step(hour);
      if (advanced?.type !== "advanced") {
        throw new Error(
          `expected an advancing step, got ${String(advanced?.type)}`,
        );
      }
      scanned += advanced.batch.scanned;
      if (advanced.passComplete) {
        break;
      }
    }
    expect(scanned).toBe(total);
    expect(steps).toBeGreaterThan(0);

    // Within the interval the sweep is current, and says so without writing.
    const before = await tupleHeaders();
    expect(await step(hour)).toEqual({ type: "current" });
    expect(await tupleHeaders()).toEqual(before);

    // Once the interval has passed, a new pass starts from the beginning.
    const next = await step(0);
    expect(next?.type).toBe("advanced");
    if (next?.type === "advanced") {
      expect(next.batch.scanned).toBe(2);
    }
  });
});

type ExecuteTx = Parameters<typeof recomputeCitationAuthorityBatch>[0];

/** `tx`, with `answer` standing in for what one kind of statement returns. */
const intercepting = (
  tx: ExecuteTx,
  matches: (text: string) => boolean,
  answer: (result: unknown) => Promise<unknown>,
): ExecuteTx => ({
  execute: async (statement) => {
    const result = await tx.execute(statement);
    return matches(new PgDialect().sqlToQuery(statement).sql)
      ? await answer(result)
      : result;
  },
});
const computesBatch = (text: string) => text.includes("AS moved");
const locksFreeRows = (text: string) => text.includes("SKIP LOCKED");

/** `tx` beside a writer that holds `held`: the lock statement passes over them. */
const heldByAnother = (
  tx: ExecuteTx,
  held: readonly SafeId<"caseLawDecision">[],
) => {
  let passedOver = 0;
  return {
    tx: intercepting(tx, locksFreeRows, async (result) => {
      const rows = executedRows(result);
      const free = rows.filter(
        (row) => !isRecord(row) || !held.some((id) => row["id"] === id),
      );
      passedOver += rows.length - free.length;
      return await Promise.resolve({ rows: free });
    }),
    passedOver: () => passedOver,
  };
};

test("a batch writes the value its rows have once they are locked", async () => {
  await resetAuthority();
  const rolledBack = new Error("rolled back");
  let changes = 0;
  const ran = await Result.tryPromise(
    async () =>
      await db.transaction(async (tx) => {
        const batch = await recomputeCitationAuthorityBatch(
          intercepting(tx, computesBatch, async (result) => {
            // A citation goes between the computation and the lock.
            changes += 1;
            await tx
              .delete(caseLawCitations)
              .where(eq(caseLawCitations.citingDecisionId, supremeCitingId));
            return result;
          }),
          {
            after: null,
            limit: 1000,
            now: { type: "pinned", at: NOW },
            courtWeightEntries: SEED_ENTRIES,
          },
        );
        expect(changes).toBe(1);
        expect(batch).toMatchObject({ written: 1, skipped: [] });
        const [row] = await tx
          .select({
            count: caseLawDecisions.citationCount,
            authority: caseLawDecisions.citationAuthority,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, citedId));
        expect(row?.count).toBe(2);
        expect(row?.authority).toBeCloseTo(
          citationScore(CITED_CITATIONS.slice(1), NOW, SEED_MAP),
          9,
        );
        throw rolledBack;
      }),
  );
  expect(Result.isError(ran) && ran.error.cause).toBe(rolledBack);
  await sweep(1000);
});

test("a decision another writer holds is skipped, and named once two passes in a row skip it", async () => {
  await withSweepFixture(async () => {
    await resetAuthority();
    // One held decision leads the pass, so its skip outlives later batches;
    // the other, with a stale value, is last, so its skip has to survive the
    // earlier batches of the next pass.
    const held = [citedId, overrulingCitingId];
    await db
      .update(caseLawDecisions)
      .set({ citationCount: 5 })
      .where(eq(caseLawDecisions.id, overrulingCitingId));
    /** One pass in batches of two, each by a process of its own. */
    const pass = async (isHeld: boolean) => {
      const again: string[] = [];
      let passedOver = 0;
      const batchBesideWriter: GovernedSweepOptions["runBatch"] = async (
        work,
      ) =>
        await db.transaction(async (tx) => {
          if (!isHeld) {
            return await work(tx);
          }
          const beside = heldByAnother(tx, held);
          const step = await work(beside.tx);
          passedOver += beside.passedOver();
          return step;
        });
      for (let batches = 1; batches < 50; batches += 1) {
        // db-await-in-loop: each batch starts where the last one stopped
        const turn = await governedSweep({
          intervalMs: 0,
          runBatch: batchBesideWriter,
        })(loadSeedEntries);
        const step =
          turn.type === "ran" && turn.step?.type === "advanced"
            ? turn.step
            : panic(`expected an advanced batch, got ${turn.type}`);
        again.push(...step.skippedAgain);
        if (step.passComplete) {
          return { again, total: step.skippedTotal, passedOver, batches };
        }
      }
      return panic("the pass did not end");
    };

    const first = await pass(true);
    expect(first).toMatchObject({ again: [], total: 2, passedOver: 2 });
    expect(first.batches).toBeGreaterThan(1);
    expect(await countOf(citedId)).toBe(0);
    expect(await countOf(overrulingCitingId)).toBe(5);

    expect(await pass(true)).toMatchObject({ again: held, total: 2 });

    // Once free they are written, and no longer listed.
    expect(await pass(false)).toMatchObject({ again: [], total: 0 });
    expect(await countOf(citedId)).toBe(3);
    expect(await countOf(overrulingCitingId)).toBe(0);
    const positions = await db
      .select({ skipped: caseLawCitationAuthoritySweep.skippedDecisionIds })
      .from(caseLawCitationAuthoritySweep);
    expect(positions).toEqual([{ skipped: [] }]);
  });
});

test("authority batches grow only while they stay under 50 ms", async () => {
  await withSweepFixture(async () => {
    const sizesAt = async (durationMs: number) => {
      let now = GOVERNOR_NOW;
      const advance = governedSweep({
        intervalMs: 0,
        initialSize: 100,
        config: citationAuthorityBatchConfig(TEST_GOVERNOR),
        clock: () => {
          now += durationMs;
          return now;
        },
      });
      const sizes = [];
      for (let turn = 0; turn < 6; turn += 1) {
        // db-await-in-loop: each turn is sized by the batches before it
        const ran = await advance(loadSeedEntries);
        sizes.push(ran.type === "ran" ? ran.size : panic(ran.type));
      }
      return sizes;
    };
    const short = await sizesAt(25);
    expect(short[0]).toBe(100);
    expect(short.at(-1)).toBeGreaterThan(100);
    const long = await sizesAt(100);
    expect(long.slice(0, 5)).toEqual([100, 50, 25, 13, 10]);
  });
});

test("the load governor holds the sweep while the database is stopped or unreadable", async () => {
  await withSweepFixture(async () => {
    let batches = 0;
    const advance = governedSweep({
      intervalMs: 0,
      verdicts: ["stop", "unknown", "stop", "normal"],
      runBatch: async (work) => {
        batches += 1;
        return await db.transaction(work);
      },
    });
    const before = await tupleHeaders();

    const holds = [
      await advance(loadSeedEntries),
      await advance(loadSeedEntries),
      await advance(loadSeedEntries),
    ];
    expect(holds.map(({ type }) => type)).toEqual(["held", "held", "held"]);
    expect(batches).toBe(0);
    expect(await tupleHeaders()).toEqual(before);
    // Each hold in a row waits longer than the last.
    const holdUntil = holds.map((turn) =>
      turn.type === "held" ? turn.holdUntil : Number.NaN,
    );
    expect(holdUntil[0]).toBeGreaterThan(GOVERNOR_NOW);
    expect(holdUntil[1]).toBeGreaterThan(holdUntil[0] ?? Number.NaN);
    expect(holdUntil[2]).toBeGreaterThan(holdUntil[1] ?? Number.NaN);

    // The batch runs once the database has room again.
    const resumed = await advance(loadSeedEntries);
    expect(resumed.type).toBe("ran");
    expect(batches).toBe(1);
  });
});

test("a degraded database halves the sweep's batch and widens its gap", async () => {
  await withSweepFixture(async () => {
    const advance = governedSweep({
      intervalMs: 0,
      initialSize: 8,
      verdicts: ["normal", "degraded", "degraded", "normal"],
    });
    const turns = [];
    for (let turn = 0; turn < 4; turn += 1) {
      // db-await-in-loop: each turn reads the next verdict after the last batch
      turns.push(await advance(loadSeedEntries));
    }
    expect(
      turns.map((turn) =>
        turn.type === "ran" ? [turn.size, turn.sleepMs] : turn.type,
      ),
    ).toEqual([
      [8, TEST_GOVERNOR.minSleepMs],
      [4, TEST_GOVERNOR.minSleepMs * 2],
      [2, TEST_GOVERNOR.minSleepMs * 4],
      [2, TEST_GOVERNOR.minSleepMs * 2],
    ]);
    // The admitted size bounds the rows the batch reads.
    const overread = turns.filter(
      (turn) =>
        turn.type === "ran" &&
        turn.step?.type === "advanced" &&
        turn.step.batch.scanned > turn.size,
    );
    expect(overread).toEqual([]);
  });
});

test("a batch slower than the governor's target shrinks the next one", async () => {
  await withSweepFixture(async () => {
    // Every reading of the clock is two target durations after the last, so
    // each batch takes twice the target.
    let now = GOVERNOR_NOW;
    const advance = governedSweep({
      intervalMs: 0,
      initialSize: 8,
      clock: () => {
        now += 2 * TEST_GOVERNOR.targetDurationMs;
        return now;
      },
    });
    const sizes = [];
    for (let turn = 0; turn < 3; turn += 1) {
      // db-await-in-loop: each turn is sized by the batch before it
      const ran = await advance(loadSeedEntries);
      sizes.push(ran.type === "ran" ? ran.size : ran.type);
    }
    expect(sizes).toEqual([8, 4, 2]);
  });
});

test("polls between passes keep the size the last slow batch earned", async () => {
  await withSweepFixture(async () => {
    let now = GOVERNOR_NOW;
    const advance = governedSweep({
      intervalMs: 3_600_000,
      initialSize: 1000,
      clock: () => {
        now += 2 * TEST_GOVERNOR.targetDurationMs;
        return now;
      },
    });
    const turns = [];
    for (let turn = 0; turn < 4; turn += 1) {
      // db-await-in-loop: each turn is sized by the batch before it
      turns.push(await advance(loadSeedEntries));
    }
    expect(
      turns.map((turn) =>
        turn.type === "ran" ? [turn.step?.type, turn.size] : turn.type,
      ),
    ).toEqual([
      ["advanced", 1000],
      ["current", 500],
      ["current", 500],
      ["current", 500],
    ]);
  });
});

test("an unrankable corpus idles the sweep inside the admitted batch", async () => {
  await withSweepFixture(async () => {
    const rolledBack = new Error("rolled back");
    const advance = governedSweep({
      intervalMs: 0,
      // With no citation resolved: the work's own result, then roll back.
      runBatch: async (work) => {
        let value: Awaited<ReturnType<typeof work>> | undefined;
        const ran = await Result.tryPromise(
          async () =>
            await db.transaction(async (tx) => {
              await tx.execute(
                sql`UPDATE case_law_citations SET cited_decision_id = NULL`,
              );
              value = await work(tx);
              throw rolledBack;
            }),
        );
        expect(Result.isError(ran) && ran.error.cause).toBe(rolledBack);
        return value ?? panic("the batch ran no work");
      },
    });
    const idle = await advance(loadSeedEntries);
    expect(idle.type === "ran" ? idle.step : idle.type).toEqual({
      type: "idle",
    });
    expect(await db.transaction(hasResolvedCitations)).toBe(true);
  });
});

/** The size of the batch that runs after a statement timeout and `verdicts`. */
const sizeAfterStatementTimeout = async (
  verdicts: readonly VerdictKind[],
): Promise<number | string> => {
  let canceled = false;
  const advance = governedSweep({
    intervalMs: 0,
    initialSize: 8,
    verdicts: ["normal", ...verdicts],
    runBatch: async (work) =>
      await db.transaction(async (tx) => {
        if (!canceled) {
          canceled = true;
          await tx.execute(
            sql`DO $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = 'query_canceled'; END $$`,
          );
        }
        return await work(tx);
      }),
  });

  const failed = await advance(loadSeedEntries);
  expect(failed.type).toBe("failed");
  const positions = await db.execute(
    sql`SELECT count(*)::int AS n FROM case_law_citation_authority_sweep`,
  );
  expect(positions.rows).toEqual([{ n: 0 }]);

  let next = await advance(loadSeedEntries);
  while (next.type === "held") {
    // db-await-in-loop: the hold ends on the next scripted verdict
    next = await advance(loadSeedEntries);
  }
  return next.type === "ran" ? next.size : next.type;
};

test("a statement timeout shrinks the sweep's next batch and keeps its position", async () => {
  await withSweepFixture(async () => {
    expect(await sizeAfterStatementTimeout(["normal"])).toBe(6);
  });
});

test("a statement timeout still shrinks the batch that runs after a hold", async () => {
  await withSweepFixture(async () => {
    expect(await sizeAfterStatementTimeout(["stop", "unknown", "normal"])).toBe(
      6,
    );
  });
});

test("a sweep whose smallest batch keeps timing out holds between tries, then stops", async () => {
  await withSweepFixture(async () => {
    let now = GOVERNOR_NOW;
    let batches = 0;
    const advance = governedSweep({
      intervalMs: 0,
      initialSize: TEST_GOVERNOR.minSize,
      clock: () => now,
      runBatch: async (work) =>
        await db.transaction(async (tx) => {
          batches += 1;
          await tx.execute(
            sql`DO $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = 'query_canceled'; END $$`,
          );
          return await work(tx);
        }),
    });
    const turns: string[] = [];
    const waits: number[] = [];
    for (
      let turn = 0;
      turn <= 2 * STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP;
      turn++
    ) {
      // db-await-in-loop: each turn's decision depends on the last one
      const next = await advance(loadSeedEntries);
      turns.push(next.type);
      if (next.type === "held") {
        waits.push(next.holdUntil - now);
        now = next.holdUntil;
      }
    }
    expect(turns).toEqual([
      ...Array.from({ length: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP }, () => [
        "failed",
        "held",
      ]).flat(),
      "stopped",
    ]);
    expect(waits).toEqual(
      Array.from(
        { length: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP },
        (_, index) => TEST_GOVERNOR.holdBackoffMs * 2 ** index,
      ),
    );
    expect(batches).toBe(STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1);
    // A stopped sweep runs nothing more.
    expect(await advance(loadSeedEntries)).toMatchObject({
      type: "stopped",
      reason: "statement_timeout_at_min_size",
      timeouts: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
    });
    expect(batches).toBe(STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1);
  });
});

// A batch's cost follows the citations its decisions carry, so one landmark
// decision can time out even alone in a minimum-size batch. The sweep must
// pass every decision before it, then hold durably on the landmark and stop
// with a typed stop: never retry it in place nor skip it.
test("a single landmark decision that times out alone holds, then stops the sweep before it", async () => {
  await withSweepFixture(async () => {
    // The last decision in the sweep's order stands in for the landmark, so
    // the sweep has decisions before it to pass; the slice holding it is
    // the one that times out.
    const [landmark] = await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .orderBy(sql`${caseLawDecisions.id} DESC`)
      .limit(1);
    const landmarkId = landmark?.id ?? panic("the fixture holds no decision");
    let now = GOVERNOR_NOW;
    let landmarkTries = 0;
    const advance = governedSweep({
      intervalMs: 3_600_000,
      initialSize: TEST_GOVERNOR.minSize,
      clock: () => now,
      runBatch: async (work) =>
        await db.transaction(async (tx) => {
          const before = await tx.execute(
            sql`SELECT cursor_decision_id::text AS cursor FROM case_law_citation_authority_sweep`,
          );
          const after = before.rows.at(0)?.["cursor"] ?? null;
          const step = await work(tx);
          if (step?.type !== "advanced") {
            return step;
          }
          // Whether this batch's slice held the landmark, in the keyset's
          // own order.
          const held = await tx.execute(sql`
            SELECT EXISTS (
              SELECT 1 FROM case_law_decisions
               WHERE id = ${landmarkId}
                 AND (${after}::text IS NULL OR id > ${after}::uuid)
                 AND id <= ${step.batch.lastId}::uuid
            ) AS held
          `);
          if (held.rows.at(0)?.["held"] === true) {
            landmarkTries += 1;
            await tx.execute(
              sql`DO $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = 'query_canceled'; END $$`,
            );
          }
          return step;
        }),
    });
    const waits: number[] = [];
    let last = await advance(loadSeedEntries);
    for (let turn = 0; turn < 1000 && last.type !== "stopped"; turn++) {
      if (last.type === "held") {
        waits.push(last.holdUntil - now);
        now = last.holdUntil;
      }
      // db-await-in-loop: each turn's decision depends on the last one
      last = await advance(loadSeedEntries);
    }
    expect(last).toMatchObject({
      type: "stopped",
      reason: "statement_timeout_at_min_size",
      timeouts: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
    });
    // Durable holds between the landmark's tries, doubling from the base.
    expect(waits.slice(-STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP)).toEqual(
      Array.from(
        { length: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP },
        (_, index) => TEST_GOVERNOR.holdBackoffMs * 2 ** index,
      ),
    );
    // At the minimum size the landmark runs alone: once per hold and once
    // more before the stop, never again in place.
    expect(landmarkTries).toBe(STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1);
    // Every decision before the landmark was passed; the cursor rests just
    // before it, so the landmark is neither skipped nor written.
    const position = await db.execute(sql`
      WITH swept AS (
        SELECT (SELECT cursor_decision_id
                  FROM case_law_citation_authority_sweep) AS cursor
      )
      SELECT
        (SELECT count(*)::int FROM case_law_decisions
          WHERE id < ${landmarkId}::uuid) AS before,
        (SELECT count(*)::int FROM case_law_decisions
          WHERE id < ${landmarkId}::uuid
            AND (swept.cursor IS NULL OR id > swept.cursor)) AS unswept,
        (swept.cursor IS NULL OR swept.cursor < ${landmarkId}::uuid)
          AS short_of_landmark
      FROM swept
    `);
    expect(position.rows.at(0)).toMatchObject({
      unswept: 0,
      short_of_landmark: true,
    });
    expect(position.rows.at(0)?.["before"]).toBeGreaterThan(0);
    // A stopped sweep runs nothing more.
    const tries = landmarkTries;
    expect((await advance(loadSeedEntries)).type).toBe("stopped");
    expect(landmarkTries).toBe(tries);
  });
});

test.each(["another failure", "a lost lock"] as const)(
  "%s between timeouts never clears the sweep's timeout count",
  async (between) => {
    await withSweepFixture(async () => {
      let now = GOVERNOR_NOW;
      let batches = 0;
      let timeouts = 0;
      const advance = governedSweep({
        intervalMs: 0,
        initialSize: TEST_GOVERNOR.minSize,
        clock: () => now,
        runBatch: async (work) =>
          await db.transaction(async (tx) => {
            batches += 1;
            // Every other try fails some other way, or another replica holds
            // the sweep's lock and this one runs no batch.
            if (batches % 2 === 1) {
              if (between === "a lost lock") {
                return null;
              }
              await tx.execute(
                sql`DO $$ BEGIN RAISE EXCEPTION 'could not obtain lock' USING ERRCODE = 'lock_not_available'; END $$`,
              );
            }
            timeouts += 1;
            await tx.execute(
              sql`DO $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = 'query_canceled'; END $$`,
            );
            return await work(tx);
          }),
      });
      let last = await advance(loadSeedEntries);
      for (
        let turn = 0;
        turn < 8 * STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP;
        turn++
      ) {
        if (last.type === "stopped") {
          break;
        }
        if (last.type === "held") {
          now = last.holdUntil;
        }
        // db-await-in-loop: each turn's decision depends on the last one
        last = await advance(loadSeedEntries);
      }
      expect(last).toMatchObject({
        type: "stopped",
        timeouts: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
      });
      expect(timeouts).toBe(STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1);
    });
  },
);

test("the contribution weight is a seam the aggregate reads through", async () => {
  // The ranking's open question — whether a citation that overrules should
  // count for less than one that follows — has to be answerable by changing
  // this expression alone. Doubling it must double the weighted sum and touch
  // nothing else, including the citation count.
  const doubled: CitationContributionWeight = (options) =>
    sql`2 * (${citationContributionWeight(options)})`;
  await sweep(1000, { contributionWeight: doubled });

  const expected = citationScore([...CITED_CITATIONS], NOW, SEED_MAP);
  // score = ln(1 + sum), so doubling the sum is ln(1 + 2*(e^score - 1)).
  expect(await authorityOf(citedId)).toBeCloseTo(
    Math.log(1 + 2 * (Math.E ** expected - 1)),
    9,
  );
  expect(await countOf(citedId)).toBe(3);

  await sweep(1000);
  expect(await authorityOf(citedId)).toBeCloseTo(expected, 9);
});

test("courtWeightEntries option drives the SQL instead of the legacy tiers", async () => {
  // Bug fix regression: DB-seeded court weights (case_law_court_weights,
  // loaded via loadCourtWeightEntriesForSql()) were never threaded into the
  // recompute's SQL, so it silently always used LEGACY_COURT_TIERS regardless
  // of what was seeded. A court name that matches none of the legacy CZ/SK
  // patterns (so the fallback would score it at DEFAULT_WEIGHT=1) but matches
  // CUSTOM_ENTRIES at weight 7 proves the entries actually drove the SQL.
  const customCitedId = createSafeId<"caseLawDecision">();
  const customCitingId = createSafeId<"caseLawDecision">();
  const CUSTOM_ENTRIES = [
    {
      country: "CZE",
      pattern: /^Custom Seeded Court$/u,
      instance: null,
      tier: 5,
      tierLabel: "seeded-only",
      weight: 7,
    },
  ];

  await db.insert(caseLawDecisions).values([
    {
      id: customCitedId,
      sourceId,
      caseNumber: "5 Cdo 5/2020",
      court: "Okresní soud",
      country: "CZE",
      language: "cs",
      decisionDate: "2020-01-01",
    },
    {
      id: customCitingId,
      sourceId,
      caseNumber: "6 Cdo 6/2025",
      court: "Custom Seeded Court",
      country: "CZE",
      language: "cs",
      decisionDate: "2025-01-01",
    },
  ]);
  await db.insert(caseLawCitations).values({
    citingDecisionId: customCitingId,
    citedDecisionId: customCitedId,
    citationText: "5 Cdo 5/2020",
  });

  await sweep(1000, { courtWeightEntries: CUSTOM_ENTRIES });

  expect(await authorityOf(customCitedId)).toBeCloseTo(
    citationScore(
      [
        {
          citingCourt: "Custom Seeded Court",
          citingCountry: "CZE",
          citingCourtId: null,
          citingInstance: null,
          citingDate: "2025-01-01",
        },
      ],
      NOW,
      new Map([["CZE", CUSTOM_ENTRIES]]),
    ),
    9,
  );
  // Sanity check: under the seeded weights this citing court matches no
  // pattern (DEFAULT_WEIGHT=1), which differs from the custom weight (7)
  // enough that the assertion above cannot pass by coincidence.
  expect(await authorityOf(customCitedId)).not.toBeCloseTo(
    citationScore(
      [
        {
          citingCourt: "Custom Seeded Court",
          citingCountry: "CZE",
          citingCourtId: null,
          citingInstance: null,
          citingDate: "2025-01-01",
        },
      ],
      NOW,
      SEED_MAP,
    ),
    2,
  );
});

test("an authority's citing decision weighs by the instance it states, as citationScore reads it", async () => {
  // One cited decision per citing decision, so each stored authority is one
  // citation's weight. The stored metadata is what the pipeline writes; a
  // value outside the instance enum states none, in SQL as in TypeScript.
  const court = "Úřad pro ochranu hospodářské soutěže";
  const stated = [
    {
      metadata: { [DECISION_INSTANCE_METADATA_KEY]: DECISION_INSTANCE.SECOND },
    },
    { metadata: { [DECISION_INSTANCE_METADATA_KEY]: DECISION_INSTANCE.FIRST } },
    { metadata: {} },
    { metadata: { [DECISION_INSTANCE_METADATA_KEY]: "2" } },
  ].map(({ metadata }, index) => ({
    metadata,
    subjectId: createSafeId<"caseLawDecision">(),
    citingId: createSafeId<"caseLawDecision">(),
    index,
  }));
  await db.insert(caseLawDecisions).values(
    stated.flatMap(({ metadata, subjectId, citingId, index }) => [
      {
        id: subjectId,
        sourceId,
        caseNumber: `7 Cdo ${String(index)}/2020`,
        court: "Okresní soud",
        country: "CZE",
        language: "cs",
        decisionDate: "2020-01-01",
      },
      {
        id: citingId,
        sourceId,
        caseNumber: `ÚOHS-R${String(index)}/2025`,
        court,
        country: "CZE",
        language: "cs",
        decisionDate: "2025-01-01",
        metadata,
      },
    ]),
  );
  await db.insert(caseLawCitations).values(
    stated.map(({ subjectId, citingId, index }) => ({
      citingDecisionId: citingId,
      citedDecisionId: subjectId,
      citationText: `7 Cdo ${String(index)}/2020`,
    })),
  );

  await sweep(1000);

  const scored = await Promise.all(
    stated.map(async ({ metadata, subjectId }) => ({
      stored: await authorityOf(subjectId),
      expected: citationScore(
        [
          {
            citingCourt: court,
            citingCountry: "CZE",
            citingCourtId: null,
            citingInstance: storedDecisionInstanceOf(metadata),
            citingDate: "2025-01-01",
          },
        ],
        NOW,
        SEED_MAP,
      ),
    })),
  );
  for (const { stored, expected } of scored) {
    expect(stored).toBeCloseTo(expected, 9);
  }
  const [second, first, unstated, unknown] = scored.map(({ stored }) => stored);
  // Not vacuous: the second instance outweighs the first, and a decision that
  // states none, or a value outside the enum, weighs as the first.
  expect(second).toBeGreaterThan(first ?? Number.POSITIVE_INFINITY);
  expect(unstated).toBeCloseTo(first ?? Number.NaN, 9);
  expect(unknown).toBeCloseTo(first ?? Number.NaN, 9);
});

test("a United States citing court weighs its directory tier, by id", async () => {
  // One cited decision per directory rank, each cited once by an entry of
  // that rank: the apex, a circuit, a trial court, and an attorney general's
  // opinions below every court.
  const citing = [
    { courtId: "scotus", court: "Supreme Court of the United States" },
    { courtId: "ca1", court: "Court of Appeals for the First Circuit" },
    { courtId: "mad", court: "District Court, D. Massachusetts" },
    { courtId: "ag", court: "United States Attorneys General" },
  ].map(({ court, courtId }) => ({
    court,
    courtId,
    citedId: createSafeId<"caseLawDecision">(),
    citingId: createSafeId<"caseLawDecision">(),
  }));
  await db.insert(caseLawDecisions).values(
    citing.flatMap(({ citedId: cited, citingId, court, courtId }) => [
      {
        id: cited,
        sourceId,
        caseNumber: `usa-cited-${courtId}`,
        court: "Supreme Court of the United States",
        courtId: "scotus",
        country: "USA",
        language: "en",
        decisionDate: "2020-01-01",
      },
      {
        id: citingId,
        sourceId,
        caseNumber: `usa-citing-${courtId}`,
        court,
        courtId,
        country: "USA",
        language: "en",
        decisionDate: "2025-01-01",
      },
    ]),
  );
  await db.insert(caseLawCitations).values(
    citing.map(({ citedId: cited, citingId, courtId }) => ({
      citingDecisionId: citingId,
      citedDecisionId: cited,
      citationText: `usa-cited-${courtId}`,
    })),
  );

  await sweep(1000);

  const scored = await Promise.all(
    citing.map(async ({ citedId: cited, court, courtId }) => {
      const citation = {
        citingCourt: court,
        citingCountry: "USA",
        citingCourtId: courtId,
        citingInstance: null,
        citingDate: "2025-01-01",
      };
      return {
        courtId,
        stored: await authorityOf(cited),
        byId: citationScore([citation], NOW, SEED_MAP),
        // What the same citation scores under the name registry alone.
        byName: citationScore(
          [{ ...citation, citingCountry: "XNM", citingCourtId: null }],
          NOW,
          SEED_MAP,
        ),
      };
    }),
  );
  for (const { courtId, stored, byId } of scored) {
    expect([courtId, Math.abs(stored - byId) < 1e-9]).toEqual([courtId, true]);
  }
  // Weights 8, 5, 2 and 1: every rank scores apart, and the circuit and the
  // trial court are ones the name registry would have weighed at the default.
  expect(new Set(scored.map(({ byId }) => byId)).size).toBe(citing.length);
  expect(
    scored.filter(({ byId, byName }) => byId !== byName).map((s) => s.courtId),
  ).toEqual(["ca1", "mad"]);
});

test("an unseeded registry recomputes at the default weight", async () => {
  // A registry with no rows renders no CASE branches, and a branchless
  // `CASE ... ELSE 1 END` is a syntax error: the whole recompute failed
  // instead of weighing every citing court at the default nothing ranks.
  try {
    await sweep(1000, { courtWeightEntries: [] });

    const unranked = citationScore([...CITED_CITATIONS], NOW, new Map());
    expect(await authorityOf(citedId)).toBeCloseTo(unranked, 9);
    // Not vacuous: the seeded registry ranks the same citations higher, so the
    // equality above cannot pass on a sweep that ranked them after all.
    expect(unranked).not.toBeCloseTo(
      citationScore([...CITED_CITATIONS], NOW, SEED_MAP),
      2,
    );
  } finally {
    // The corpus is shared with every test below, so a failed assertion must
    // not leave them reading authority computed against an empty registry.
    await sweep(1000);
  }
});

test("an unrankable corpus is detected before a sweep walks it", async () => {
  expect(await db.transaction(hasResolvedCitations)).toBe(true);
});

test("the cited decision's own age does not change its authority", async () => {
  // Two decisions with identical citation sets, published twenty-nine years
  // apart. Authority reads the citing side only, so they have to score the
  // same value: the removed divisor — the cited decision's own age — put the
  // older one far below the newer for nothing but having existed longer.
  const oldId = createSafeId<"caseLawDecision">();
  const youngId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values([
    {
      id: oldId,
      sourceId,
      caseNumber: "7 Cdo 7/1995",
      court: "Okresní soud",
      country: "CZE",
      language: "cs",
      decisionDate: "1995-01-01",
    },
    {
      id: youngId,
      sourceId,
      caseNumber: "8 Cdo 8/2024",
      court: "Okresní soud",
      country: "CZE",
      language: "cs",
      decisionDate: "2024-01-01",
    },
  ]);
  await db.insert(caseLawCitations).values([
    {
      citingDecisionId: supremeCitingId,
      citedDecisionId: oldId,
      citationText: "7 Cdo 7/1995",
    },
    {
      citingDecisionId: regionalCitingId,
      citedDecisionId: oldId,
      citationText: "7 Cdo 7/1995",
    },
    {
      citingDecisionId: supremeCitingId,
      citedDecisionId: youngId,
      citationText: "8 Cdo 8/2024",
    },
    {
      citingDecisionId: regionalCitingId,
      citedDecisionId: youngId,
      citationText: "8 Cdo 8/2024",
    },
  ]);

  await sweep(1000);

  // Not vacuous: the fixture differs precisely where the removed term read.
  const dates = await db
    .select({ id: caseLawDecisions.id, date: caseLawDecisions.decisionDate })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, [oldId, youngId]));
  expect(new Set(dates.map((row) => row.date)).size).toBe(2);

  const older = await authorityOf(oldId);
  expect(older).toBe(await authorityOf(youngId));
  expect(older).toBeGreaterThan(0);
  expect(await countOf(oldId)).toBe(await countOf(youngId));
});
