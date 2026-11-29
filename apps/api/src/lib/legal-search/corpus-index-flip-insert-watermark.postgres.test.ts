/**
 * The flip's insert watermark against PostgreSQL with real concurrent
 * sessions: every state insert holds the shared side of the projection
 * mutation fence from before it takes its insert order until it ends, so a
 * state racing the watermark is either committed before the walk reads
 * (visible to it) or takes a value above the watermark (read under the fence).
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { settledWithin, WaitTimeoutError } from "@stll/test-kit";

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

/** Interleavings the property races, beyond the two forced orderings. */
const RACES = 12;

const requireIndexed = (watermark: CorpusIndexFlipInsertWatermark): number =>
  watermark.type === "indexed"
    ? watermark.after
    : panic("The insert-order index is not ready");

type Target = { family: "case_law"; generation: string };

/** One state the generation wants erased, in its own committed transaction. */
const insertState = async (
  db: GatedTestDb,
  target: Target,
  entityId: SafeId<"caseLawDecision">,
  hooks: { inserted?: () => void; release?: Promise<unknown> } = {},
) =>
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
    await tx.insert(corpusIndexProjectionStates).values({
      ...target,
      entityId,
      desiredAction: "erase",
      desiredEpoch: 1n,
    });
    hooks.inserted?.();
    await hooks.release;
  });

/**
 * The watermark in its own transaction, which stays open (holding the fence)
 * until `release` settles; then, right after it commits, whether a fresh
 * snapshot sees `entityId`'s state, as the walk's first page would.
 */
const takeWatermark = async (
  db: GatedTestDb,
  target: Target,
  entityId: string,
  hooks: { taken?: () => void; release?: Promise<unknown> } = {},
) => {
  const after = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
    const watermark = await readCorpusIndexFlipInsertWatermarkTx(tx, {
      family: target.family,
      serving: target.generation,
      candidate: target.generation,
    });
    if (watermark.isErr()) {
      return panic("The watermark was refused", watermark.error);
    }
    hooks.taken?.();
    await hooks.release;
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
  entityId: string,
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

/** A wait that did not settle within its bound, as `false`. */
const notSettled = (error: unknown): false => {
  if (error instanceof WaitTimeoutError) {
    return false;
  }
  throw error;
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("corpus index flip insert watermark (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("corpus index flip insert watermark (postgres)", () => {
    test("every state insert joins the fence before it takes its insert order", async () => {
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
        // every inserted row takes its value with the shared side held.
        expect(triggers).toEqual([
          {
            name: "corpus_projection_states_created_seq_fixed",
            enabled: "O",
            definition: expect.stringContaining(
              "BEFORE UPDATE OF created_seq ON public.corpus_index_projection_states FOR EACH ROW",
            ),
          },
          {
            name: "corpus_projection_states_created_seq_stamp",
            enabled: "O",
            definition: expect.stringContaining(
              "BEFORE INSERT ON public.corpus_index_projection_states FOR EACH ROW",
            ),
          },
          {
            name: "corpus_projection_states_mutation_fence",
            enabled: "O",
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
          const suffix = Number.parseInt(Bun.randomUUIDv7().slice(-8), 16);
          const target = {
            family: "case_law",
            generation: `case_law_v${suffix}`,
          } as const;
          const sourceId = toSafeId<"caseLawSource">(Bun.randomUUIDv7());
          const entityIds = Array.from({ length: RACES + 2 }, () =>
            toSafeId<"caseLawDecision">(Bun.randomUUIDv7()),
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

            // The insert's transaction is open when the watermark is asked
            // for: the watermark waits for it, then bounds it.
            const inserted = Promise.withResolvers<undefined>();
            const releaseInsert = Promise.withResolvers<undefined>();
            const writing = insertState(writerDb, target, entity(0), {
              inserted: () => inserted.resolve(undefined),
              release: releaseInsert.promise,
            });
            await inserted.promise;
            const taken = Promise.withResolvers<undefined>();
            const reading = takeWatermark(readerDb, target, entity(0), {
              taken: () => taken.resolve(undefined),
            });
            const tookWhileOpen = await settledWithin(
              taken.promise.then(() => true),
              {
                description: "watermark while an insert is open",
                timeoutMs: 500,
              },
            ).catch(notSettled);
            expect(tookWhileOpen).toBe(false);
            releaseInsert.resolve(undefined);
            await writing;
            const first = await reading;
            expect(first.seen).toBe("visible");
            expect(
              await createdSeqOf(writerDb, target, entity(0)),
            ).toBeLessThanOrEqual(first.after);

            // The watermark holds the fence when the insert comes: the
            // insert waits, then takes a larger value.
            const held = Promise.withResolvers<undefined>();
            const releaseWatermark = Promise.withResolvers<undefined>();
            const holding = takeWatermark(readerDb, target, entity(1), {
              taken: () => held.resolve(undefined),
              release: releaseWatermark.promise,
            });
            await held.promise;
            const blockedInserted = Promise.withResolvers<undefined>();
            const blocked = insertState(writerDb, target, entity(1), {
              inserted: () => blockedInserted.resolve(undefined),
            });
            const insertedWhileHeld = await settledWithin(
              blockedInserted.promise.then(() => true),
              {
                description: "insert while the watermark holds the fence",
                timeoutMs: 500,
              },
            ).catch(notSettled);
            expect(insertedWhileHeld).toBe(false);
            releaseWatermark.resolve(undefined);
            const second = await holding;
            await blocked;
            expect(second.seen).toBe("unseen");
            expect(
              await createdSeqOf(writerDb, target, entity(1)),
            ).toBeGreaterThan(second.after);

            // Any interleaving: a state the walk's first page cannot see
            // holds a value above the watermark. Which session starts first,
            // and how many turns of the event loop the other waits, vary.
            let race = 2;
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
                    await insertState(writerDb, target, entityId);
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
                  // At or below the watermark only when the walk would see it.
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
