/**
 * The flip's insert watermark against PostgreSQL with real concurrent
 * sessions: every state insert holds the shared side of the projection
 * mutation fence from before it takes its insert order until it ends, so a
 * state racing the watermark is either committed before the walk reads
 * (visible to it) or takes a value above the watermark (read under the fence).
 * Each wait is shown by the waiting backend's own wait state, never by time.
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { waitFor } from "@stll/test-kit";

import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  type CorpusIndexFlipInsertWatermark,
  readCorpusIndexFlipInsertWatermarkTx,
} from "@/api/lib/legal-search/corpus-index-flip-parity";
import { isRecord } from "@/api/lib/type-guards";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** Interleavings the property races, beyond the forced orderings. */
const RACES = 12;

/** Fixture decisions the forced orderings use before the property's. */
const FORCED_ENTITIES = 6;

type Target = { family: "case_law"; generation: string };
type EntityId = SafeId<"caseLawDecision">;
type Executing = Pick<GatedTestDb, "execute">;

const requireIndexed = (watermark: CorpusIndexFlipInsertWatermark): number =>
  watermark.type === "indexed"
    ? watermark.after
    : panic(`No watermark to compare: ${watermark.type}`);

const backendPid = async (tx: Executing): Promise<number> => {
  const row = executedRows(
    await tx.execute(sql`SELECT pg_catalog.pg_backend_pid() AS pid`),
  ).at(0);
  const pid = isRecord(row) ? row["pid"] : undefined;
  return typeof pid === "number" ? pid : panic("No backend pid");
};

/** Until the backend `pid` waits for an advisory lock: the fence, either side. */
const waitForFenceWait = async (
  observer: Executing,
  pid: Promise<number>,
  description: string,
) => {
  const waiting = await pid;
  await waitFor(
    async () => {
      const row = executedRows(
        await observer.execute(sql`
          SELECT activity.wait_event_type, activity.wait_event,
            EXISTS (
              SELECT 1 FROM pg_catalog.pg_locks held
              WHERE held.pid = activity.pid
                AND held.locktype = 'advisory'
                AND NOT held.granted
            ) AS ungranted
          FROM pg_catalog.pg_stat_activity activity
          WHERE activity.pid = ${waiting}
        `),
      ).at(0);
      return isRecord(row) &&
        row["wait_event_type"] === "Lock" &&
        row["wait_event"] === "advisory" &&
        row["ungranted"] === true
        ? true
        : undefined;
    },
    { description },
  );
};

const insertedRow = (target: Target, entityId: EntityId) => ({
  ...target,
  entityId,
  desiredAction: "erase" as const,
  desiredEpoch: 1n,
});

type InsertHooks = {
  /** The session's pid, once it has one. */
  pid?: (pid: number) => void;
  /** Statements run first in the same transaction, before the insert. */
  before?: (tx: Executing) => Promise<void>;
  /** Run after the insert, with the transaction still open. */
  after?: () => Promise<void>;
  upsert?: "plain" | "on_conflict_do_update";
};

/** States the generation wants erased, in one committed transaction. */
const insertStates = async (
  db: GatedTestDb,
  target: Target,
  entityIds: readonly EntityId[],
  { pid, before, after, upsert = "plain" }: InsertHooks = {},
) =>
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
    pid?.(await backendPid(tx));
    await before?.(tx);
    const rows = entityIds.map((entityId) => insertedRow(target, entityId));
    switch (upsert) {
      case "plain":
        await tx.insert(corpusIndexProjectionStates).values(rows);
        await after?.();
        return;
      case "on_conflict_do_update":
        await tx
          .insert(corpusIndexProjectionStates)
          .values(rows)
          .onConflictDoUpdate({
            target: [
              corpusIndexProjectionStates.family,
              corpusIndexProjectionStates.generation,
              corpusIndexProjectionStates.entityId,
            ],
            set: { updatedAt: sql`excluded.updated_at` },
          });
        await after?.();
        return;
      default:
        upsert satisfies never;
        panic("Unhandled insert shape");
    }
  });

type WatermarkHooks = {
  pid?: (pid: number) => void;
  /** Taken; the transaction stays open, holding the fence, until `release`. */
  taken?: () => void;
  release?: Promise<unknown>;
};

/**
 * The watermark in its own transaction; then, right after it commits,
 * whether a fresh snapshot sees `entityId`'s state, as the walk's first page
 * would.
 */
const takeWatermark = async (
  db: GatedTestDb,
  target: Target,
  entityId: EntityId,
  { pid, taken, release }: WatermarkHooks = {},
) => {
  const after = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
    pid?.(await backendPid(tx));
    const watermark = await readCorpusIndexFlipInsertWatermarkTx(tx, {
      family: target.family,
      serving: target.generation,
      candidate: target.generation,
    });
    if (watermark.isErr()) {
      return panic("The watermark was refused", watermark.error);
    }
    taken?.();
    await release;
    return requireIndexed(watermark.value);
  });
  const row = executedRows(
    await db.execute(sql`
      SELECT count(*)::int AS states FROM ${corpusIndexProjectionStates}
      WHERE ${corpusIndexProjectionStates.family} = ${target.family}
        AND ${corpusIndexProjectionStates.generation} = ${target.generation}
        AND ${corpusIndexProjectionStates.entityId} = ${entityId}
    `),
  ).at(0);
  const states = isRecord(row) ? row["states"] : undefined;
  return {
    after,
    seen: states === 1 ? ("visible" as const) : ("unseen" as const),
  };
};

const createdSeqOf = async (
  db: GatedTestDb,
  target: Target,
  entityId: EntityId,
): Promise<number> => {
  const row = (
    await db
      .select({ createdSeq: corpusIndexProjectionStates.createdSeq })
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.generation, target.generation),
          eq(corpusIndexProjectionStates.entityId, entityId),
        ),
      )
  ).at(0);
  return row?.createdSeq ?? panic("The inserted state took no insert order");
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("corpus index flip insert watermark (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("corpus index flip insert watermark (postgres)", () => {
    test("every state insert joins the fence before it takes its insert order, in every session", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const triggers = executedRows(
          await db.execute(sql`
            SELECT trigger.tgname AS name, trigger.tgenabled AS enabled,
              pg_catalog.pg_get_triggerdef(trigger.oid) AS definition
            FROM pg_catalog.pg_trigger trigger
            WHERE trigger.tgrelid = 'public.corpus_index_projection_states'::regclass
              AND trigger.tgname IN (
                'corpus_projection_states_mutation_fence',
                'corpus_projection_states_created_seq_stamp',
                'corpus_projection_states_created_seq_fixed'
              )
            ORDER BY trigger.tgname
          `),
        );
        // Statement triggers fire before any row trigger of the statement, so
        // every inserted row takes its value with the shared side held; `A`
        // fires them in replica-role sessions too.
        expect(triggers).toEqual([
          {
            name: "corpus_projection_states_created_seq_fixed",
            enabled: "A",
            definition: expect.stringContaining(
              "BEFORE UPDATE OF created_seq ON public.corpus_index_projection_states FOR EACH ROW",
            ),
          },
          {
            name: "corpus_projection_states_created_seq_stamp",
            enabled: "A",
            definition: expect.stringContaining(
              "BEFORE INSERT ON public.corpus_index_projection_states FOR EACH ROW",
            ),
          },
          {
            name: "corpus_projection_states_mutation_fence",
            enabled: "A",
            definition: expect.stringContaining(
              "BEFORE INSERT OR DELETE OR UPDATE ON public.corpus_index_projection_states FOR EACH STATEMENT",
            ),
          },
        ]);
      });
    });

    test(
      "corpus-index-flip.insert-watermark-race",
      async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db: writerDb } = openClient();
          const { db: readerDb } = openClient();
          const { db: observerDb } = openClient();
          const suffix = Number.parseInt(Bun.randomUUIDv7().slice(-8), 16);
          const target = {
            family: "case_law",
            generation: `case_law_v${suffix}`,
          } as const;
          const sourceId = toSafeId<"caseLawSource">(Bun.randomUUIDv7());
          const entityIds = Array.from(
            { length: FORCED_ENTITIES + RACES },
            () => toSafeId<"caseLawDecision">(Bun.randomUUIDv7()),
          );
          const entity = (index: number) =>
            entityIds.at(index) ?? panic(`No fixture entity ${index}`);
          try {
            await writerDb.insert(caseLawSources).values({
              id: sourceId,
              adapterKey: `flip-insert-watermark-${suffix}`,
              name: "Flip insert watermark",
            });
            await writerDb.insert(caseLawDecisions).values(
              entityIds.map((id, index) => ({
                id,
                sourceId,
                caseNumber: `flip-insert-watermark-${suffix}-${index}`,
                court: "Flip watermark court",
                country: "CZE",
                language: "cs",
                projectionEpoch: 1n,
              })),
            );
            await writerDb.insert(corpusIndexGenerations).values({
              ...target,
              cluster: "q09",
              manifestDigest: "e".repeat(64),
              status: "building",
            });

            // A committed state the later cases update.
            await insertStates(writerDb, target, [entity(0)]);

            // The insert's transaction is open when the watermark is asked
            // for: the watermark waits for it, then bounds it.
            {
              const insertedOpen = Promise.withResolvers<undefined>();
              const releaseInsert = Promise.withResolvers<undefined>();
              const watermarkPid = Promise.withResolvers<number>();
              const writing = insertStates(writerDb, target, [entity(1)], {
                after: async () => {
                  insertedOpen.resolve(undefined);
                  await releaseInsert.promise;
                },
              });
              await insertedOpen.promise;
              const reading = takeWatermark(readerDb, target, entity(1), {
                pid: (pid) => watermarkPid.resolve(pid),
              });
              await waitForFenceWait(
                observerDb,
                watermarkPid.promise,
                "the watermark to wait for the open insert",
              );
              releaseInsert.resolve(undefined);
              await writing;
              const read = await reading;
              expect(read.seen).toBe("visible");
              expect(
                await createdSeqOf(writerDb, target, entity(1)),
              ).toBeLessThanOrEqual(read.after);
            }

            // An UPDATE then an INSERT in one transaction: the UPDATE joins
            // the fence, so the watermark waits for the whole transaction,
            // INSERT included.
            {
              const updated = Promise.withResolvers<undefined>();
              const releaseInsert = Promise.withResolvers<undefined>();
              const watermarkPid = Promise.withResolvers<number>();
              const writing = insertStates(writerDb, target, [entity(2)], {
                before: async (tx) => {
                  await tx.execute(sql`
                    UPDATE ${corpusIndexProjectionStates}
                    SET updated_at = clock_timestamp()
                    WHERE ${corpusIndexProjectionStates.generation} = ${target.generation}
                      AND ${corpusIndexProjectionStates.entityId} = ${entity(0)}
                  `);
                  updated.resolve(undefined);
                  await releaseInsert.promise;
                },
              });
              await updated.promise;
              const reading = takeWatermark(readerDb, target, entity(2), {
                pid: (pid) => watermarkPid.resolve(pid),
              });
              await waitForFenceWait(
                observerDb,
                watermarkPid.promise,
                "the watermark to wait for the updating transaction",
              );
              releaseInsert.resolve(undefined);
              await writing;
              const read = await reading;
              expect(read.seen).toBe("visible");
              expect(
                await createdSeqOf(writerDb, target, entity(2)),
              ).toBeLessThanOrEqual(read.after);
            }

            // The watermark holds the fence when the insert comes: the
            // insert waits, then takes a larger value.
            {
              const held = Promise.withResolvers<undefined>();
              const releaseWatermark = Promise.withResolvers<undefined>();
              const writerPid = Promise.withResolvers<number>();
              const holding = takeWatermark(readerDb, target, entity(3), {
                taken: () => held.resolve(undefined),
                release: releaseWatermark.promise,
              });
              await held.promise;
              const writing = insertStates(writerDb, target, [entity(3)], {
                pid: (pid) => writerPid.resolve(pid),
              });
              await waitForFenceWait(
                observerDb,
                writerPid.promise,
                "the insert to wait for the watermark",
              );
              releaseWatermark.resolve(undefined);
              const read = await holding;
              await writing;
              expect(read.seen).toBe("unseen");
              expect(
                await createdSeqOf(writerDb, target, entity(3)),
              ).toBeGreaterThan(read.after);
            }

            // INSERT ... ON CONFLICT DO UPDATE while the watermark holds the
            // fence: it waits too; the row it inserts takes a larger value,
            // and the row it updates keeps its own.
            {
              const before = await createdSeqOf(writerDb, target, entity(0));
              const held = Promise.withResolvers<undefined>();
              const releaseWatermark = Promise.withResolvers<undefined>();
              const writerPid = Promise.withResolvers<number>();
              const holding = takeWatermark(readerDb, target, entity(4), {
                taken: () => held.resolve(undefined),
                release: releaseWatermark.promise,
              });
              await held.promise;
              const writing = insertStates(
                writerDb,
                target,
                [entity(0), entity(4)],
                {
                  pid: (pid) => writerPid.resolve(pid),
                  upsert: "on_conflict_do_update",
                },
              );
              await waitForFenceWait(
                observerDb,
                writerPid.promise,
                "the upsert to wait for the watermark",
              );
              releaseWatermark.resolve(undefined);
              const read = await holding;
              await writing;
              expect(read.seen).toBe("unseen");
              expect(
                await createdSeqOf(writerDb, target, entity(4)),
              ).toBeGreaterThan(read.after);
              expect(await createdSeqOf(writerDb, target, entity(0))).toBe(
                before,
              );
            }

            // Any interleaving: a state at or below the watermark is one the
            // walk's first page sees. Which session starts first, and how
            // many turns of the event loop the other waits, vary; the forced
            // orderings above pin each side of the race.
            let race = FORCED_ENTITIES;
            await assertProperty(
              "corpus-index-flip.insert-watermark-race",
              fc.asyncProperty(
                fc.constantFrom("insert_first", "watermark_first"),
                fc.integer({ min: 0, max: 8 }),
                async (order, turns) => {
                  const entityId = entity(race);
                  race += 1;
                  const later = async <T>(start: () => Promise<T>) => {
                    for (let turn = 0; turn < turns; turn += 1) {
                      // db-await-in-loop: yields only, no query
                      await Promise.resolve();
                    }
                    return await start();
                  };
                  const insert = async () =>
                    await insertStates(writerDb, target, [entityId]);
                  const watermark = async () =>
                    await takeWatermark(readerDb, target, entityId);
                  const racedInsert =
                    order === "insert_first" ? insert() : later(insert);
                  const racedWatermark =
                    order === "insert_first" ? later(watermark) : watermark();
                  const [, read] = await Promise.all([
                    racedInsert,
                    racedWatermark,
                  ]);
                  const createdSeq = await createdSeqOf(
                    writerDb,
                    target,
                    entityId,
                  );
                  if (createdSeq <= read.after) {
                    expect(read.seen).toBe("visible");
                  }
                },
              ),
              { numRuns: RACES },
            );
          } finally {
            await writerDb
              .update(corpusIndexGenerations)
              .set({ status: "retired" })
              .where(eq(corpusIndexGenerations.generation, target.generation));
            await writerDb
              .delete(corpusIndexProjectionStates)
              .where(
                eq(corpusIndexProjectionStates.generation, target.generation),
              );
            await writerDb
              .delete(caseLawDecisions)
              .where(inArray(caseLawDecisions.id, entityIds));
            await writerDb
              .delete(caseLawSources)
              .where(eq(caseLawSources.id, sourceId));
            await writerDb
              .delete(corpusIndexGenerations)
              .where(eq(corpusIndexGenerations.generation, target.generation));
          }
        });
      },
      propertyTestTimeout(120_000),
    );
  });
}
