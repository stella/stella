import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  corpusIndexGenerations,
  corpusIndexProjectionRevisions,
} from "@/api/db/schema";
import { readCorpusIndexProjectionRevisionTx } from "@/api/lib/legal-search/corpus-index-projection-revision";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { sweepSupersededCorpusProjectionRevisions } from "./corpus-projection-revision-sweep";

const TARGETS = [
  { family: "case_law", generation: "case_law_v5" },
  { family: "legislation", generation: "legislation_v2" },
] as const;
type Target = (typeof TARGETS)[number];

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let nextTransactionId = 1_000_000;

/** The sweep's production boundary: a transaction as the ingestion role. */
const ingestionDb: ScopedDb = async <T>(
  work: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
    return await work(asTestRaw<Transaction>(tx));
  });

const revisionsOf = async (target: Target): Promise<number[]> =>
  (
    await db
      .select({ revision: corpusIndexProjectionRevisions.revision })
      .from(corpusIndexProjectionRevisions)
      .where(
        and(
          eq(corpusIndexProjectionRevisions.family, target.family),
          eq(corpusIndexProjectionRevisions.generation, target.generation),
        ),
      )
      .orderBy(asc(corpusIndexProjectionRevisions.revision))
  ).map(({ revision }) => revision);

const latestOf = async (target: Target): Promise<number> =>
  await db.transaction(
    async (tx) =>
      await readCorpusIndexProjectionRevisionTx(
        asTestRaw<Transaction>(tx),
        target,
      ),
  );

/** One committed mutation transaction of the target, as its triggers record it. */
const appendRevisions = async (target: Target, count: number) => {
  if (count === 0) {
    return;
  }
  const rows = Array.from({ length: count }, () => {
    nextTransactionId += 1;
    return { ...target, transactionId: nextTransactionId };
  });
  await db.insert(corpusIndexProjectionRevisions).values(rows);
};

/** Each generation back to the single row a registration seeds. */
const resetRevisions = async () => {
  await db.delete(corpusIndexProjectionRevisions).where(
    inArray(
      corpusIndexProjectionRevisions.generation,
      TARGETS.map(({ generation }) => generation),
    ),
  );
  await appendRevisions(TARGETS[0], 1);
  await appendRevisions(TARGETS[1], 1);
};

const sweepOnce = async (limit: number): Promise<number> => {
  const swept = (
    await sweepSupersededCorpusProjectionRevisions(ingestionDb, limit)
  ).unwrap();
  return swept.type === "deleted"
    ? swept.deleted
    : panic("A single-session engine cannot contend a sweep batch");
};

/** Batches until one comes back short, as the task's run does. */
const drain = async (
  limit: number,
  batches: readonly number[] = [],
): Promise<number[]> => {
  const deleted = await sweepOnce(limit);
  const all = [...batches, deleted];
  return deleted < limit || all.length > 1000 ? all : drain(limit, all);
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(corpusIndexGenerations).values([
    {
      ...TARGETS[0],
      cluster: "q09",
      manifestDigest: "a".repeat(64),
      status: "building",
    },
    {
      ...TARGETS[1],
      cluster: "q09",
      manifestDigest: "b".repeat(64),
      status: "building",
    },
  ]);
});

afterAll(async () => {
  await client.close();
});

test("a generation holding only its latest revision loses nothing", async () => {
  await resetRevisions();
  const before = await Promise.all(TARGETS.map(revisionsOf));
  expect(await sweepOnce(10)).toBe(0);
  expect(await Promise.all(TARGETS.map(revisionsOf))).toEqual(before);
});

test(
  "the sweep keeps each generation's latest revision and only that, in bounded batches",
  async () => {
    await assertProperty(
      "the sweep keeps each generation's latest revision and only that, in bounded batches",
      fc.asyncProperty(
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 1, max: 5 }),
        async (caseLawWrites, legislationWrites, limit) => {
          await resetRevisions();
          await appendRevisions(TARGETS[0], caseLawWrites);
          await appendRevisions(TARGETS[1], legislationWrites);
          const latest = [
            await latestOf(TARGETS[0]),
            await latestOf(TARGETS[1]),
          ];

          const batches = await drain(limit);

          expect(batches.every((deleted) => deleted <= limit)).toBe(true);
          expect(batches.reduce((sum, deleted) => sum + deleted, 0)).toBe(
            caseLawWrites + legislationWrites,
          );
          expect(await Promise.all(TARGETS.map(revisionsOf))).toEqual(
            latest.map((revision) => [revision]),
          );
          expect([
            await latestOf(TARGETS[0]),
            await latestOf(TARGETS[1]),
          ]).toEqual(latest);
          // Idempotent: a drained table gives a later run nothing.
          expect(await sweepOnce(limit)).toBe(0);

          // A later mutation still advances past the kept revision, which then
          // becomes the superseded one.
          await appendRevisions(TARGETS[0], 1);
          const advanced = await latestOf(TARGETS[0]);
          expect(advanced).toBeGreaterThan(latest[0] ?? 0);
          expect(await drain(limit)).toEqual(limit === 1 ? [1, 0] : [1]);
          expect(await revisionsOf(TARGETS[0])).toEqual([advanced]);
        },
      ),
      { numRuns: 25 },
    );
  },
  propertyTestTimeout(60_000),
);
