import { afterAll, beforeAll, expect, test } from "bun:test";
import { asc, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { Transaction } from "@/api/db/root";
import {
  corpusChangeLog,
  corpusGenerationRoutes,
  corpusIndexGenerations,
} from "@/api/db/schema";
import {
  corpusChangeLogHorizonTx,
  pruneCorpusChangeLogPageTx,
} from "@/api/lib/legal-search/corpus-change-log";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

afterAll(async () => {
  await client.close();
});

const GENERATIONS = ["case_law_v7", "case_law_v8", "case_law_v9"] as const;
const DECISION = "0198e331-e578-7000-8000-000000000c01";

type World = {
  /** The xid of each log row; several rows may share one. */
  changes: number[];
  /** Whether each generation is retired. */
  retired: boolean[];
  routes: { generation: number; provedXid: number | null }[];
};

const reset = async () => {
  await db.execute(sql`DELETE FROM ${corpusChangeLog}`);
  await db.execute(sql`DELETE FROM ${corpusGenerationRoutes}`);
  await db.execute(sql`DELETE FROM ${corpusIndexGenerations}`);
};

const seed = async ({ changes, retired, routes }: World) => {
  await db.insert(corpusIndexGenerations).values(
    GENERATIONS.map((generation, index) => ({
      family: "case_law" as const,
      generation,
      cluster: "q09" as const,
      manifestDigest: "f".repeat(64),
      ...(retired[index] === true
        ? {
            status: "retired" as const,
            retiredAt: new Date("2026-01-01T00:00:00.000Z"),
            retireActor: "operator:test",
            retireReason: "test",
          }
        : { status: "building" as const }),
    })),
  );
  if (routes.length > 0) {
    await db.insert(corpusGenerationRoutes).values(
      routes.map(({ generation, provedXid }, index) => ({
        family: "case_law" as const,
        generation: GENERATIONS[generation] ?? GENERATIONS[0],
        route: `route-${index}`,
        provedXid: provedXid === null ? null : String(provedXid),
      })),
    );
  }
  for (const xid of changes) {
    await db.execute(sql`
      INSERT INTO ${corpusChangeLog} (xid, decision_id, family, epoch, op)
      VALUES (${String(xid)}::xid8, ${DECISION}::uuid, 'case_law', 1, 'upsert')
    `);
  }
};

/** What the routes allow, computed apart from the SQL under test. */
const expectedHorizon = ({ retired, routes }: World): number | null => {
  const live = routes.filter(({ generation }) => retired[generation] !== true);
  if (live.length === 0) {
    return null;
  }
  const proved = live.map(({ provedXid }) => provedXid);
  return proved.includes(null)
    ? null
    : Math.min(...proved.filter((xid) => xid !== null));
};

/** One prune page as the ingestion role, the role the scheduler task uses. */
const prunePage = async (after: string | null, limit: number) =>
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
    return await pruneCorpusChangeLogPageTx(asTestRaw<Transaction>(tx), {
      after,
      limit,
    });
  });

const remainingXids = async () =>
  (
    await db
      .select({ xid: corpusChangeLog.xid })
      .from(corpusChangeLog)
      .orderBy(asc(corpusChangeLog.xid), asc(corpusChangeLog.seq))
  ).map(({ xid }) => Number(xid));

const worldArb: fc.Arbitrary<World> = fc.record({
  changes: fc.array(fc.integer({ min: 1, max: 60 }), { maxLength: 40 }),
  retired: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
  routes: fc.array(
    fc.record({
      generation: fc.integer({ min: 0, max: GENERATIONS.length - 1 }),
      provedXid: fc.option(fc.integer({ min: 1, max: 70 }), { nil: null }),
    }),
    { maxLength: 4 },
  ),
});

test("the prune deletes every row below the live routes' horizon, and nothing at or above it", async () => {
  await assertProperty(
    "the prune deletes every row below the live routes' horizon, and nothing at or above it",
    fc.asyncProperty(
      worldArb,
      fc.integer({ min: 1, max: 7 }),
      async (world, limit) => {
        await reset();
        await seed(world);
        const horizon = expectedHorizon(world);
        expect(
          await db.transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
            return await corpusChangeLogHorizonTx(asTestRaw<Transaction>(tx));
          }),
        ).toBe(horizon === null ? null : String(horizon));

        let after: string | null = null;
        let pages = 0;
        for (;;) {
          const page = await prunePage(after, limit);
          expect(page.deleted).toBeLessThanOrEqual(limit);
          // The stored position never moves back.
          if (after !== null && page.prunedThrough !== null) {
            expect(BigInt(page.prunedThrough)).toBeGreaterThanOrEqual(
              BigInt(after),
            );
          }
          after = page.prunedThrough;
          pages += 1;
          if (page.deleted < limit) {
            break;
          }
          expect(pages).toBeLessThanOrEqual(world.changes.length + 1);
        }

        const kept = world.changes
          .filter((xid) => horizon === null || xid >= horizon)
          .toSorted((left, right) => left - right);
        expect(await remainingXids()).toEqual(kept);
        // A later run from the stored position deletes nothing more.
        expect((await prunePage(after, limit)).deleted).toBe(0);
      },
    ),
    { numRuns: 60 },
  );
});

test("the ingestion role cannot append to the change log", async () => {
  await reset();
  const failure = await db
    .transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
      await tx.execute(sql`
        INSERT INTO ${corpusChangeLog} (decision_id, family, epoch, op)
        VALUES (${DECISION}::uuid, 'case_law', 1, 'upsert')
      `);
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(isPgError(failure, PG_ERROR.INSUFFICIENT_PRIVILEGE)).toBe(true);
});
