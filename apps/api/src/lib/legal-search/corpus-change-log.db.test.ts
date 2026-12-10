import { afterAll, beforeAll, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { Transaction } from "@/api/db/root";
import {
  corpusChangeLog,
  corpusGenerationRoutes,
  corpusIndexGenerations,
} from "@/api/db/schema";
import { executedRows } from "@/api/lib/db/executed-rows";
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

const startRoute = async (generation: string, index: number) =>
  await db.insert(corpusGenerationRoutes).values({
    family: "case_law",
    generation,
    route: `route-${index}`,
  });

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
  // A route starts unproved, then records what its build proved.
  for (const [index, { generation, provedXid }] of routes.entries()) {
    await startRoute(GENERATIONS[generation] ?? GENERATIONS[0], index);
    if (provedXid !== null) {
      await db
        .update(corpusGenerationRoutes)
        .set({ provedXid: String(provedXid) })
        .where(eq(corpusGenerationRoutes.route, `route-${index}`));
    }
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

test("a route starts unproved: an insert with a proved position is refused", async () => {
  await reset();
  await seed({ changes: [], retired: [false, false, false], routes: [] });
  for (const proved of [{ provedXid: "5" }, { provedThrough: 5 }]) {
    const failure = await db
      .insert(corpusGenerationRoutes)
      .values({
        family: "case_law",
        generation: GENERATIONS[0],
        route: "proved-at-insert",
        ...proved,
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isPgError(failure, PG_ERROR.CHECK_VIOLATION)).toBe(true);
  }
  expect(await db.select().from(corpusGenerationRoutes)).toEqual([]);
});

const failureOf = async (write: () => Promise<unknown>) =>
  await write().then(
    () => null,
    (error: unknown) => error,
  );

const proveRoute = async (route: string, provedXid: string | null) =>
  await db
    .update(corpusGenerationRoutes)
    .set({ provedXid })
    .where(eq(corpusGenerationRoutes.route, route));

test("a route proves its first position only after the transaction that created it commits", async () => {
  await reset();
  await seed({ changes: [], retired: [false, false, false], routes: [] });
  const sameTransaction = await failureOf(
    async () =>
      await db.transaction(async (tx) => {
        await tx.insert(corpusGenerationRoutes).values({
          family: "case_law",
          generation: GENERATIONS[0],
          route: "route-0",
        });
        // Even from a savepoint: the route's transaction is still open.
        await tx.transaction(async (savepoint) => {
          await savepoint
            .update(corpusGenerationRoutes)
            .set({ provedXid: "5" })
            .where(eq(corpusGenerationRoutes.route, "route-0"));
        });
      }),
  );
  expect(isPgError(sameTransaction, PG_ERROR.CHECK_VIOLATION)).toBe(true);
  expect(await db.select().from(corpusGenerationRoutes)).toEqual([]);

  await startRoute(GENERATIONS[0], 0);
  await proveRoute("route-0", "5");
  const [route] = await db.select().from(corpusGenerationRoutes);
  expect(route?.provedXid).toBe("5");
});

test("a route's creator is open only while its status reads in progress; an expired status counts as finished", async () => {
  const cases = [
    [null, false],
    ["in progress", true],
    ["committed", false],
    ["aborted", false],
  ] as const;
  for (const [status, open] of cases) {
    const [row] = executedRows(
      await db.execute(
        sql`SELECT public.corpus_generation_routes_creator_open(${status}::text) AS open`,
      ),
    );
    expect(row).toEqual({ open });
  }
});

test("a proved position never moves back, returns to unproved, or changes its creator", async () => {
  await reset();
  await seed({
    changes: [],
    retired: [false, false, false],
    routes: [{ generation: 0, provedXid: 10 }],
  });
  for (const provedXid of ["9", null]) {
    expect(
      isPgError(
        await failureOf(async () => await proveRoute("route-0", provedXid)),
        PG_ERROR.CHECK_VIOLATION,
      ),
    ).toBe(true);
  }
  expect(
    isPgError(
      await failureOf(
        async () =>
          await db
            .update(corpusGenerationRoutes)
            .set({ createdXid: "1" })
            .where(eq(corpusGenerationRoutes.route, "route-0")),
      ),
      PG_ERROR.CHECK_VIOLATION,
    ),
  ).toBe(true);
  await proveRoute("route-0", "10");
  await proveRoute("route-0", "12");
  const [route] = await db.select().from(corpusGenerationRoutes);
  expect(route?.provedXid).toBe("12");
});

test("a route started during a prune run stops the next page", async () => {
  await reset();
  await seed({
    changes: [1, 2, 3, 4, 5, 6, 7, 8],
    retired: [false, false, false],
    routes: [{ generation: 0, provedXid: 9 }],
  });
  const first = await prunePage(null, 3);
  expect(first).toMatchObject({ horizon: "9", deleted: 3 });
  // A build starts its route before it takes its snapshot.
  await startRoute(GENERATIONS[1], 1);
  const next = await prunePage(first.prunedThrough, 3);
  expect(next).toEqual({
    horizon: null,
    deleted: 0,
    prunedThrough: first.prunedThrough,
  });
  expect(await remainingXids()).toEqual([4, 5, 6, 7, 8]);
});
