import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { compareCodeUnit } from "@stll/collation";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexGenerationSeedingPasses,
  corpusIndexProjectionStates,
  corpusIndexRouteDateWalks,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { rewalkBuildingTargetBatchTx } from "@/api/lib/legal-search/case-law-building-target-rewalk";
import { corpusIndexDateWalkedRoutes } from "@/api/lib/legal-search/corpus-index-date-walk-gate";
import { registerCorpusIndexGenerationTx } from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { bootstrapCorpusProjectionDesiredStateBatchTx } from "@/api/lib/legal-search/corpus-index-projection-bootstrap";
import { ensureCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { advanceCorpusIndexRouteDateWalkTx } from "@/api/lib/legal-search/corpus-index-route-date-walk";
import { advanceCorpusIndexGenerationSeedingTx } from "@/api/lib/legal-search/corpus-index-route-seeding";
import { CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000601",
);
/** Ids in the order of `n`, so id order and date order can disagree. */
const decisionId = (n: number) =>
  toSafeId<"caseLawDecision">(
    `0198e331-e578-7000-8000-${String(700 + n).padStart(12, "0")}`,
  );

const GENERATION = "case_law_v13";
const ROUTE = "case_law_v13_usa";
const TARGET = { family: "case_law", generation: GENERATION } as const;
const WALK = { ...TARGET, indexId: ROUTE } as const;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const inTx = async <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

type Decision = {
  n: number;
  country: "USA" | "CZE";
  decisionDate: string | null;
};

/**
 * Decisions that predate the generation, as data no writer touched since:
 * the rows the walk exists to find.
 */
const insertPredating = async (decisions: readonly Decision[]) =>
  await inTx(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    await tx.insert(caseLawDecisions).values(
      decisions.map(({ n, country, decisionDate }) => ({
        id: decisionId(n),
        sourceId: SOURCE_ID,
        ...(country === "USA"
          ? {
              caseNumber: `No. ${String(n)}-1392`,
              court: "Supreme Court of the United States",
              courtId: "scotus",
              language: "en",
            }
          : {
              caseNumber: `${String(n)} As 1/2020`,
              court: "Nejvyšší správní soud",
              language: "cs",
            }),
        country,
        decisionDate,
        contentHash: String(n % 10).repeat(64),
      })),
    );
  });

const register = async () => {
  const manifest = CORPUS_INDEX_MANIFESTS[GENERATION];
  await db.insert(corpusIndexGenerations).values({
    family: manifest.family,
    generation: GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(manifest),
    status: "building",
  });
};

const reset = async () => {
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
};

const walkPage = async (limit: number) =>
  await inTx(
    async (tx) => await advanceCorpusIndexRouteDateWalkTx(tx, WALK, { limit }),
  );

const idPass = async (limit: number) =>
  await inTx(
    async (tx) =>
      await advanceCorpusIndexGenerationSeedingTx(tx, TARGET, { limit }),
  );

/** What a page may change: the walk rows, and the states in insert order. */
const walksAndStates = async () => ({
  walks: await db
    .select()
    .from(corpusIndexRouteDateWalks)
    .orderBy(asc(corpusIndexRouteDateWalks.indexId)),
  states: await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      createdSeq: corpusIndexProjectionStates.createdSeq,
    })
    .from(corpusIndexProjectionStates)
    .orderBy(asc(corpusIndexProjectionStates.createdSeq)),
});

/** The one error a killed page's transaction dies of. */
const KILLED = new Error("killed after the page");

/**
 * A page whose transaction dies after the walk wrote it: it dies of the kill
 * and of nothing else, and the cursor, counts and states are as they were.
 */
const killedPage = async (limit: number) => {
  const before = await walksAndStates();
  const settled = await Promise.allSettled([
    db.transaction(async (raw) => {
      await advanceCorpusIndexRouteDateWalkTx(testTransaction(raw), WALK, {
        limit,
      });
      throw KILLED;
    }),
  ]);
  expect(settled).toHaveLength(1);
  const [died] = settled;
  expect(died?.status).toBe("rejected");
  expect(died?.status === "rejected" ? died.reason : undefined).toBe(KILLED);
  expect(await walksAndStates()).toEqual(before);
};

/** The generation's states in insert order. */
const statesInSeqOrder = async () =>
  (
    await db
      .select({ entityId: corpusIndexProjectionStates.entityId })
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.family, "case_law"),
          eq(corpusIndexProjectionStates.generation, GENERATION),
        ),
      )
      .orderBy(asc(corpusIndexProjectionStates.createdSeq))
  ).map(({ entityId }) => entityId);

const seqRange = async () =>
  (
    await db
      .select({
        first: sql<string>`min(${corpusIndexProjectionStates.createdSeq})::text`,
        last: sql<string>`max(${corpusIndexProjectionStates.createdSeq})::text`,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.generation, GENERATION))
  ).at(0) ?? panic("expected a created_seq range");

/**
 * The order the walk must number the route's decisions in: by date, undated
 * first, then by id. Written from the definition, not from the query.
 */
const dateOrder = (decisions: readonly Decision[]) =>
  decisions
    .filter(({ country }) => country === "USA")
    .toSorted((left, right) => {
      if (left.decisionDate !== right.decisionDate) {
        if (left.decisionDate === null) {
          return -1;
        }
        if (right.decisionDate === null) {
          return 1;
        }
        return compareCodeUnit(left.decisionDate, right.decisionDate);
      }
      return compareCodeUnit(decisionId(left.n), decisionId(right.n));
    })
    .map(({ n }) => decisionId(n));

// timeout: builds the PGlite schema from every migration.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "route-date-walk",
    name: "Route date walk",
  });
}, 120_000);

beforeEach(reset);

afterAll(async () => {
  await client.close();
});

test("case_law_v13 walks its United States route by date, and no other generation walks one", () => {
  expect(
    corpusIndexDateWalkedRoutes(CORPUS_INDEX_MANIFESTS[GENERATION]),
  ).toEqual([ROUTE]);
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    if (manifest.generation !== GENERATION) {
      expect(corpusIndexDateWalkedRoutes(manifest)).toEqual([]);
    }
  }
});

test("the id pass refuses a route walked by date without a walk, with an unfinished one, and runs once it has completed", async () => {
  await insertPredating([
    { n: 1, country: "USA", decisionDate: "2001-05-01" },
    { n: 2, country: "USA", decisionDate: null },
    { n: 3, country: "USA", decisionDate: "1999-01-01" },
  ]);
  await register();

  const noWalk = await idPass(10);
  expect(noWalk).toMatchObject({
    type: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "not_begun" }],
  });
  if (noWalk.type !== "date_walk_pending") {
    return;
  }
  // The refusal names the command that runs the walk.
  expect(noWalk.message).toContain(
    "corpus-generation.ts walk-dates --family case_law --generation case_law_v13",
  );
  // Refused in its own transaction: no pass begun, no state written.
  expect(await db.select().from(corpusIndexGenerationSeedingPasses)).toEqual(
    [],
  );
  expect(await statesInSeqOrder()).toEqual([]);

  expect(await walkPage(2)).toMatchObject({
    type: "advanced",
    walked: 2,
    seeded: 2,
  });
  expect(await idPass(10)).toMatchObject({
    type: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "under_way" }],
  });
  expect(await db.select().from(corpusIndexGenerationSeedingPasses)).toEqual(
    [],
  );

  expect(await walkPage(2)).toMatchObject({ type: "advanced", walked: 1 });
  const completed = await walkPage(2);
  expect(completed).toMatchObject({
    type: "completed",
    walk: { walked: 3, seeded: 3, deferred: 0 },
  });
  expect(completed.type === "completed" && completed.walk.completedAt).not.toBe(
    null,
  );
  expect(await walkPage(2)).toMatchObject({ type: "complete" });

  // The id pass now runs and finds every state the walk made.
  expect(await idPass(10)).toMatchObject({
    type: "advanced",
    walked: 3,
    seeded: 0,
  });
  expect(await idPass(10)).toMatchObject({ type: "completed" });
  expect(await statesInSeqOrder()).toEqual([2, 3, 1].map(decisionId));
});

const REFUSAL =
  "in decision-date order first; run `bun run src/scripts/corpus-generation.ts walk-dates --family case_law --generation case_law_v13`";

const idPageTx = async (tx: Transaction) =>
  await bootstrapCorpusProjectionDesiredStateBatchTx(tx, {
    family: "case_law",
    generation: GENERATION,
    limit: 10,
  });

const idPage = async () => await inTx(idPageTx);

test("the shared id-ordered page is refused until the walk has completed", async () => {
  await insertPredating([
    { n: 1, country: "USA", decisionDate: "2001-05-01" },
    { n: 2, country: "USA", decisionDate: null },
  ]);
  await register();

  expect(await idPage()).toMatchObject({
    status: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "not_begun" }],
    message: expect.stringContaining(`case_law_v13_usa (not begun) ${REFUSAL}`),
  });
  expect(await statesInSeqOrder()).toEqual([]);

  expect(await walkPage(1)).toMatchObject({ type: "advanced", seeded: 1 });
  expect(await idPage()).toMatchObject({
    status: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "under_way" }],
  });
  expect(await statesInSeqOrder()).toEqual([decisionId(2)]);

  expect(await walkPage(1)).toMatchObject({ type: "advanced", seeded: 1 });
  expect(await walkPage(1)).toMatchObject({ type: "completed" });
  // It runs once the walk has completed, and finds every state present.
  expect(await idPage()).toMatchObject({ status: "advanced", seededCount: 0 });
  expect(await statesInSeqOrder()).toEqual([2, 1].map(decisionId));
});

/**
 * Scans of the decisions table the backend has counted and not yet reported,
 * which include this transaction's; a difference of two reads in one
 * transaction is the scans between them.
 */
const decisionScansTx = async (tx: Transaction) =>
  Number(
    (
      await tx
        .select({
          scans: sql<string>`(coalesce(seq_scan, 0) + coalesce(idx_scan, 0))::text`,
        })
        .from(sql`pg_catalog.pg_stat_xact_user_tables`)
        .where(sql`relid = 'public.case_law_decisions'::regclass`)
    ).at(0)?.scans ?? panic("expected the decisions table's statistics"),
  );

/**
 * One rewalk page in its own transaction: what it returned or why it was
 * refused, and how often it scanned the decisions table.
 */
const rewalkPage = async (mode: "dry_run" | "apply") =>
  await inTx(async (tx) => {
    const scansBefore = await decisionScansTx(tx);
    const [page] = await Promise.allSettled([
      rewalkBuildingTargetBatchTx(tx, {
        generation: GENERATION,
        afterEntityId: null,
        limit: 10,
        mode,
      }),
    ]);
    return {
      page:
        page?.status === "rejected"
          ? { refused: String(page.reason) }
          : page?.value,
      decisionScans: (await decisionScansTx(tx)) - scansBefore,
    };
  });

test("the building-target rewalk is refused in every mode before it reads a decision until the walk has completed", async () => {
  await insertPredating([
    { n: 1, country: "USA", decisionDate: "2001-05-01" },
    { n: 2, country: "USA", decisionDate: null },
  ]);
  await register();
  const refusedBeforeReading = async (state: "not_begun" | "under_way") => {
    const refused = {
      page: {
        refused: expect.stringContaining(
          `case_law_v13_usa (${state === "not_begun" ? "not begun" : "under way"}) ${REFUSAL}`,
        ),
      },
      decisionScans: 0,
    };
    expect(await rewalkPage("dry_run")).toEqual(refused);
    expect(await rewalkPage("apply")).toEqual(refused);
  };

  // No walk: both decisions lack a state, so apply would seed.
  await refusedBeforeReading("not_begun");
  // Under way with a gap: one decision still lacks a state.
  expect(await walkPage(1)).toMatchObject({ type: "advanced", seeded: 1 });
  await refusedBeforeReading("under_way");
  // Under way with no gap: apply would seed nothing, and is refused all the same.
  expect(await walkPage(1)).toMatchObject({ type: "advanced", seeded: 1 });
  await refusedBeforeReading("under_way");
  expect(await statesInSeqOrder()).toEqual([2, 1].map(decisionId));

  expect(await walkPage(1)).toMatchObject({ type: "completed" });
  // Once the walk has completed, both modes read the page (the probe counts
  // the reads it is asked about) and find every state present.
  const readsEveryState = async (mode: "dry_run" | "apply") => {
    const { page, decisionScans } = await rewalkPage(mode);
    expect(page).toEqual({
      mode,
      inspected: 2,
      seeded: 0,
      alreadySeeded: 2,
      nextAfterEntityId: null,
    });
    expect(decisionScans).toBeGreaterThan(0);
  };
  await readsEveryState("dry_run");
  await readsEveryState("apply");
});

/** The error the fault-injected transaction rolls back with. */
const ROLLED_BACK = new Error("rolled back after the page");

test("an id-ordered page that meets a deleted walk under the projection fence seeds nothing", async () => {
  await insertPredating([
    { n: 1, country: "USA", decisionDate: "2001-05-01" },
    { n: 2, country: "USA", decisionDate: null },
  ]);
  await register();
  await walkToCompletion([], 5);
  // A decision with no state, so the id page has a row to seed and takes
  // the fence.
  await insertPredating([{ n: 3, country: "USA", decisionDate: "2010-01-01" }]);

  // A status change out of the active set and back, committed after the
  // page's first ask and before it holds the fence, deletes the completed
  // walk. Injected into the fence function itself, inside a transaction
  // that rolls the function back with everything else.
  const injected: { page?: Awaited<ReturnType<typeof idPageTx>> } = {};
  const settled = await Promise.allSettled([
    db.transaction(async (raw) => {
      const tx = testTransaction(raw);
      await tx.execute(
        sql`CREATE OR REPLACE FUNCTION public.lock_corpus_projection_mutations_shared()
            RETURNS void LANGUAGE plpgsql SECURITY INVOKER
            SET search_path = pg_catalog, public AS $$
            BEGIN
              DELETE FROM public.corpus_index_route_date_walks
               WHERE family = 'case_law' AND generation = 'case_law_v13';
              PERFORM pg_catalog.pg_advisory_xact_lock_shared(1937007986, 1);
            END $$`,
      );
      injected.page = await idPageTx(tx);
      throw ROLLED_BACK;
    }),
  ]);
  expect(settled).toHaveLength(1);
  const [rolledBack] = settled;
  expect(rolledBack?.status).toBe("rejected");
  expect(
    rolledBack?.status === "rejected" ? rolledBack.reason : undefined,
  ).toBe(ROLLED_BACK);
  expect(injected.page).toMatchObject({
    status: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "not_begun" }],
    claimedCount: 0,
    seededCount: 0,
  });

  // Without the injection the same page seeds the decision.
  expect(await idPage()).toMatchObject({ status: "advanced", seededCount: 1 });
  expect(await statesInSeqOrder()).toEqual([2, 1, 3].map(decisionId));
});

test("a status change that takes the generation out of the active set deletes its walk", async () => {
  await insertPredating([{ n: 1, country: "USA", decisionDate: null }]);
  await register();
  expect(await walkPage(5)).toMatchObject({ type: "advanced" });
  expect(await db.select().from(corpusIndexRouteDateWalks)).toHaveLength(1);

  await db
    .update(corpusIndexGenerations)
    .set({ status: "retiring" })
    .where(eq(corpusIndexGenerations.generation, GENERATION));
  expect(await db.select().from(corpusIndexRouteDateWalks)).toEqual([]);
  expect(await walkPage(5)).toEqual({ type: "inactive", status: "retiring" });
});

test("registration begins the walk, so a writer's state before the first page does not stop it", async () => {
  await insertPredating([
    { n: 1, country: "USA", decisionDate: "2001-05-01" },
    { n: 2, country: "USA", decisionDate: null },
    { n: 3, country: "USA", decisionDate: "1999-01-01" },
  ]);
  await inTx(async (tx) => await registerCorpusIndexGenerationTx(tx, TARGET));
  expect(await db.select().from(corpusIndexRouteDateWalks)).toMatchObject([
    { ...WALK, afterEntityId: null, walkedCount: 0, completedAt: null },
  ]);
  // Begun, but no page walked: seeding by id is refused as not begun.
  expect(await idPass(10)).toMatchObject({
    type: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "not_begun" }],
  });

  // A writer gives one decision its state before the walk's first page.
  await inTx(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        tx,
        { family: "case_law", entityId: decisionId(1) },
        GENERATION,
      ),
  );
  const walk = await walkToCompletion([], 5);
  expect(walk).toMatchObject({ walked: 3, seeded: 2, deferred: 0 });
  // The writer's state first, then the walk's in date order.
  expect(await statesInSeqOrder()).toEqual([1, 2, 3].map(decisionId));
  expect(await idPass(10)).toMatchObject({ type: "advanced", seeded: 0 });
});

test("a walk does not begin on a route whose states predate it, and the id pass stays refused", async () => {
  await insertPredating([
    { n: 1, country: "USA", decisionDate: "2001-05-01" },
    { n: 2, country: "USA", decisionDate: null },
  ]);
  await register();
  await walkToCompletion([], 5);
  // Back into the active set: the status change deleted the completed walk
  // and kept its states, which no new walk can vouch for.
  const setStatus = async (status: "retiring" | "building") =>
    await db
      .update(corpusIndexGenerations)
      .set({ status })
      .where(eq(corpusIndexGenerations.generation, GENERATION));
  await setStatus("retiring");
  await setStatus("building");
  const before = await walksAndStates();
  expect(before.walks).toEqual([]);
  expect(before.states).toHaveLength(2);

  const refused = await walkPage(5);
  expect(refused).toMatchObject({
    type: "states_predate_walk",
    entityId: expect.stringMatching(
      new RegExp(`^(${decisionId(1)}|${decisionId(2)})$`, "u"),
    ),
    message: expect.stringContaining(
      "case_law/case_law_v13 already holds desired states for case_law_v13_usa",
    ),
  });
  // Nothing begun, nothing seeded, and seeding by id stays refused.
  expect(await walksAndStates()).toEqual(before);
  expect(await idPass(10)).toMatchObject({
    type: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "not_begun" }],
  });
  expect(await idPage()).toMatchObject({ status: "date_walk_pending" });
});

// Within the decision date bounds every country shares (from 1800).
const DATES = [null, "1801-01-01", "1999-12-31", "2000-01-01", "2020-06-15"];

/** A walk's plan: its decisions, and each page's size and whether it dies. */
const walkPlans = fc.record({
  decisions: fc
    .array(
      fc.record({
        country: fc.constantFrom("USA", "USA", "USA", "CZE"),
        decisionDate: fc.constantFrom(...DATES),
      }),
      { minLength: 1, maxLength: 12 },
    )
    .map((rows) => rows.map((row, n): Decision => ({ n: n + 1, ...row }))),
  pages: fc.array(
    fc.record({ limit: fc.integer({ min: 1, max: 4 }), killed: fc.boolean() }),
    { minLength: 1, maxLength: 40 },
  ),
});

/**
 * Walk to completion: the planned pages first, killed or not, then pages of
 * `limit` until the walk completes. Returns the pages it took after the plan.
 */
const walkToCompletion = async (
  pages: readonly { limit: number; killed: boolean }[],
  limit: number,
) => {
  for (const page of pages) {
    // db-await-in-loop: each page is its own transaction, in order.
    await (page.killed ? killedPage(page.limit) : walkPage(page.limit));
  }
  for (let extra = 0; extra < 40; extra += 1) {
    // db-await-in-loop: each page resumes from the cursor the one before stored
    const outcome = await walkPage(limit);
    if (outcome.type === "completed" || outcome.type === "complete") {
      return outcome.walk;
    }
  }
  return panic("the walk did not complete");
};

test(
  "a walk killed at any page numbers every decision once, in the same date order as a walk never killed",
  async () => {
    await assertProperty(
      "a walk killed at any page numbers every decision once, in the same date order as a walk never killed",
      fc.asyncProperty(walkPlans, async ({ decisions, pages }) => {
        const expected = dateOrder(decisions);

        // The walk never killed.
        await reset();
        await insertPredating(decisions);
        await register();
        const clean = await walkToCompletion([], 3);
        const cleanOrder = await statesInSeqOrder();

        // The same decisions, walked by pages of other sizes, some killed.
        await reset();
        await insertPredating(decisions);
        await register();
        const killed = await walkToCompletion(pages, 2);
        const killedOrder = await statesInSeqOrder();

        expect(cleanOrder).toEqual(expected);
        expect(killedOrder).toEqual(expected);
        for (const walk of [clean, killed]) {
          // Every decision of the route walked exactly once, dated or not; no
          // decision of another country walked at all.
          expect(walk).toMatchObject({
            walked: expected.length,
            seeded: expected.length,
            deferred: 0,
          });
        }
        const range = await seqRange();
        expect(
          killed.createdSeqs === null
            ? null
            : [
                String(killed.createdSeqs.first),
                String(killed.createdSeqs.last),
              ],
        ).toEqual(expected.length === 0 ? null : [range.first, range.last]);
      }),
      { numRuns: 25 },
    );
  },
  propertyTestTimeout(300_000),
);
