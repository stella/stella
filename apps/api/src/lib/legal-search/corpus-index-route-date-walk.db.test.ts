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
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { bootstrapCorpusProjectionDesiredStateBatchTx } from "@/api/lib/legal-search/corpus-index-projection-bootstrap";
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

/** A page whose transaction dies after the walk wrote it: nothing commits. */
const killedPage = async (limit: number) => {
  const settled = await Promise.allSettled([
    db.transaction(async (raw) => {
      await advanceCorpusIndexRouteDateWalkTx(testTransaction(raw), WALK, {
        limit,
      });
      throw new Error("killed after the page");
    }),
  ]);
  expect(settled.map(({ status }) => status)).toEqual(["rejected"]);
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

test("every id-ordered page, the shared one and the building-target rewalk, is refused until the walk has completed", async () => {
  await insertPredating([
    { n: 1, country: "USA", decisionDate: "2001-05-01" },
    { n: 2, country: "USA", decisionDate: null },
  ]);
  await register();
  const idPage = async () =>
    await inTx(
      async (tx) =>
        await bootstrapCorpusProjectionDesiredStateBatchTx(tx, {
          family: "case_law",
          generation: GENERATION,
          limit: 10,
        }),
    );
  const rewalk = async () =>
    await inTx(
      async (tx) =>
        await rewalkBuildingTargetBatchTx(tx, {
          generation: GENERATION,
          afterEntityId: null,
          limit: 10,
          mode: "apply",
        }),
    );
  const refusal =
    "case_law_v13_usa (not begun) in decision-date order first; run `bun run src/scripts/corpus-generation.ts walk-dates --family case_law --generation case_law_v13`";

  expect(await idPage()).toMatchObject({
    status: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "not_begun" }],
  });
  expect(await idPage()).toMatchObject({
    message: expect.stringContaining(refusal),
  });
  expect(
    (await Promise.allSettled([rewalk()])).map((settled) =>
      settled.status === "rejected" ? String(settled.reason) : "fulfilled",
    ),
  ).toEqual([expect.stringContaining(refusal)]);
  expect(await statesInSeqOrder()).toEqual([]);

  expect(await walkPage(1)).toMatchObject({ type: "advanced", seeded: 1 });
  expect(await idPage()).toMatchObject({
    status: "date_walk_pending",
    walks: [{ indexId: ROUTE, state: "under_way" }],
  });
  expect(await statesInSeqOrder()).toEqual([decisionId(2)]);

  expect(await walkPage(1)).toMatchObject({ type: "advanced", seeded: 1 });
  expect(await walkPage(1)).toMatchObject({ type: "completed" });
  // Both run once the walk has completed, and find every state present.
  expect(await idPage()).toMatchObject({ status: "advanced", seededCount: 0 });
  expect(await rewalk()).toMatchObject({ seeded: 0, alreadySeeded: 2 });
  expect(await statesInSeqOrder()).toEqual([2, 1].map(decisionId));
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
