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
import { and, eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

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

/**
 * Where an insert stands against the watermark, each ordering forced by the
 * database's own locks and the sessions' open transactions, never by time:
 * - `committed_before`: the insert has committed when the watermark is asked;
 * - `open_during`: the insert's transaction is open (row written, not
 *   committed) when the watermark is asked, so the watermark waits for it;
 * - `blocked_until_read`: the watermark holds the fence when the insert
 *   comes, so the insert waits; it stays uncommitted until the walk's first
 *   snapshot has been taken;
 * - `after_read`: the insert starts once the walk's first snapshot is taken.
 * The first two are below the watermark and visible to the walk; the last
 * two above it and not.
 */
const INSERT_ORDERINGS = [
  "committed_before",
  "open_during",
  "blocked_until_read",
  "after_read",
] as const;
type InsertOrdering = (typeof INSERT_ORDERINGS)[number];

/** Sequences of orderings the property runs, and their longest length. */
const PROPERTY_RUNS = 8;
const PROPERTY_SEQUENCE_MAX = 4;

/**
 * `worker`, failing `gate` with its error, so a wait on the gate ends with
 * the worker's failure instead of the test's timeout.
 */
const failingGate = async <T>(
  worker: Promise<T>,
  gate: PromiseWithResolvers<undefined>,
): Promise<T> =>
  await worker.catch((error: unknown) => {
    gate.reject(error);
    throw error;
  });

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
  read?: () => void;
};

/**
 * The watermark in its own transaction; then, right after it commits,
 * whether a fresh snapshot sees `entityId`'s state, as the walk's first page
 * would. `read` runs once that snapshot is taken.
 */
const takeWatermark = async (
  db: GatedTestDb,
  target: Target,
  entityId: EntityId,
  { pid, taken, release, read }: WatermarkHooks = {},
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
  read?.();
  return { after, seen: seenBy(row) };
};

const seenBy = (row: unknown) =>
  isRecord(row) && row["states"] === 1
    ? ("visible" as const)
    : ("unseen" as const);

const seenNow = async (db: GatedTestDb, target: Target, entityId: EntityId) =>
  seenBy(
    executedRows(
      await db.execute(sql`
        SELECT count(*)::int AS states FROM ${corpusIndexProjectionStates}
        WHERE ${corpusIndexProjectionStates.family} = ${target.family}
          AND ${corpusIndexProjectionStates.generation} = ${target.generation}
          AND ${corpusIndexProjectionStates.entityId} = ${entityId}
      `),
    ).at(0),
  );

type Sessions = {
  writerDb: GatedTestDb;
  readerDb: GatedTestDb;
  observerDb: GatedTestDb;
  target: Target;
};

/**
 * One insert of `entityId` raced against one watermark in `ordering`, and
 * the exact outcome that ordering allows: where its value falls against the
 * watermark and whether the walk's first snapshot sees it.
 */
const raceInsert = async (
  { writerDb, readerDb, observerDb, target }: Sessions,
  entityId: EntityId,
  ordering: InsertOrdering,
) => {
  switch (ordering) {
    case "committed_before": {
      await insertStates(writerDb, target, [entityId]);
      const read = await takeWatermark(readerDb, target, entityId);
      return {
        read,
        createdSeq: await createdSeqOf(writerDb, target, entityId),
      };
    }
    case "open_during": {
      const written = Promise.withResolvers<undefined>();
      const commit = Promise.withResolvers<undefined>();
      const watermarkPid = Promise.withResolvers<number>();
      const writing = failingGate(
        insertStates(writerDb, target, [entityId], {
          after: async () => {
            written.resolve(undefined);
            await commit.promise;
          },
        }),
        written,
      );
      await written.promise;
      const reading = takeWatermark(readerDb, target, entityId, {
        pid: (pid) => watermarkPid.resolve(pid),
      });
      await waitForFenceWait(
        observerDb,
        watermarkPid.promise,
        "the watermark to wait for the open insert",
      );
      commit.resolve(undefined);
      await writing;
      const read = await reading;
      return {
        read,
        createdSeq: await createdSeqOf(writerDb, target, entityId),
      };
    }
    case "blocked_until_read": {
      const held = Promise.withResolvers<undefined>();
      const releaseWatermark = Promise.withResolvers<undefined>();
      const snapshotTaken = Promise.withResolvers<undefined>();
      const writerPid = Promise.withResolvers<number>();
      const holding = failingGate(
        takeWatermark(readerDb, target, entityId, {
          taken: () => held.resolve(undefined),
          release: releaseWatermark.promise,
          read: () => snapshotTaken.resolve(undefined),
        }),
        held,
      );
      await held.promise;
      // The insert stays uncommitted until the walk's snapshot is taken.
      const writing = insertStates(writerDb, target, [entityId], {
        pid: (pid) => writerPid.resolve(pid),
        after: async () => {
          await snapshotTaken.promise;
        },
      });
      await waitForFenceWait(
        observerDb,
        writerPid.promise,
        "the insert to wait for the watermark",
      );
      releaseWatermark.resolve(undefined);
      const read = await holding;
      await writing;
      return {
        read,
        createdSeq: await createdSeqOf(writerDb, target, entityId),
      };
    }
    case "after_read": {
      const read = await takeWatermark(readerDb, target, entityId);
      await insertStates(writerDb, target, [entityId]);
      return {
        read,
        createdSeq: await createdSeqOf(writerDb, target, entityId),
      };
    }
    default:
      ordering satisfies never;
      return panic("Unhandled insert ordering");
  }
};

const EXPECTED_SIDE = {
  committed_before: { side: "at_or_below", seen: "visible" },
  open_during: { side: "at_or_below", seen: "visible" },
  blocked_until_read: { side: "above", seen: "unseen" },
  after_read: { side: "above", seen: "unseen" },
} as const satisfies Record<
  InsertOrdering,
  { side: "at_or_below" | "above"; seen: "visible" | "unseen" }
>;

/** The race's outcome against the one its ordering allows. */
const expectRaceOutcome = async (
  sessions: Sessions,
  entityId: EntityId,
  ordering: InsertOrdering,
) => {
  const { read, createdSeq } = await raceInsert(sessions, entityId, ordering);
  expect({
    ordering,
    side: createdSeq > read.after ? "above" : "at_or_below",
    seen: read.seen,
  }).toEqual({ ordering, ...EXPECTED_SIDE[ordering] });
  // Committed by now, whichever side of the watermark it fell on.
  expect(await seenNow(sessions.writerDb, sessions.target, entityId)).toBe(
    "visible",
  );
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
          // A decision per race, made when the race needs it, so the
          // property's run count and shrinking never run out of fixtures.
          let decisions = 0;
          const newEntity = async (): Promise<EntityId> => {
            const id = toSafeId<"caseLawDecision">(Bun.randomUUIDv7());
            decisions += 1;
            await writerDb.insert(caseLawDecisions).values({
              id,
              sourceId,
              caseNumber: `flip-insert-watermark-${suffix}-${decisions}`,
              court: "Flip watermark court",
              country: "CZE",
              language: "cs",
              projectionEpoch: 1n,
            });
            return id;
          };
          try {
            await writerDb.insert(caseLawSources).values({
              id: sourceId,
              adapterKey: `flip-insert-watermark-${suffix}`,
              name: "Flip insert watermark",
            });
            await writerDb.insert(corpusIndexGenerations).values({
              ...target,
              cluster: "q09",
              manifestDigest: "e".repeat(64),
              status: "building",
            });

            // A committed state the later cases update.
            const seeded = await newEntity();
            await insertStates(writerDb, target, [seeded]);

            const sessions = { writerDb, readerDb, observerDb, target };

            // Every ordering once, each with its one allowed outcome.
            for (const ordering of INSERT_ORDERINGS) {
              // db-await-in-loop: the orderings run one after another by design
              await expectRaceOutcome(sessions, await newEntity(), ordering);
            }

            // An UPDATE then an INSERT in one transaction: the UPDATE joins
            // the fence, so the watermark waits for the whole transaction,
            // INSERT included.
            {
              const alongside = await newEntity();
              const updated = Promise.withResolvers<undefined>();
              const releaseInsert = Promise.withResolvers<undefined>();
              const watermarkPid = Promise.withResolvers<number>();
              const inserting = insertStates(writerDb, target, [alongside], {
                before: async (tx) => {
                  await tx.execute(sql`
                    UPDATE ${corpusIndexProjectionStates}
                    SET updated_at = clock_timestamp()
                    WHERE ${corpusIndexProjectionStates.generation} = ${target.generation}
                      AND ${corpusIndexProjectionStates.entityId} = ${seeded}
                  `);
                  updated.resolve(undefined);
                  await releaseInsert.promise;
                },
              });
              const writing = failingGate(inserting, updated);
              await updated.promise;
              const reading = takeWatermark(readerDb, target, alongside, {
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
                await createdSeqOf(writerDb, target, alongside),
              ).toBeLessThanOrEqual(read.after);
            }

            // INSERT ... ON CONFLICT DO UPDATE while the watermark holds the
            // fence: it waits too; the row it inserts takes a larger value,
            // and the row it updates keeps its own.
            {
              const fresh = await newEntity();
              const before = await createdSeqOf(writerDb, target, seeded);
              const held = Promise.withResolvers<undefined>();
              const releaseWatermark = Promise.withResolvers<undefined>();
              const writerPid = Promise.withResolvers<number>();
              const snapshotTaken = Promise.withResolvers<undefined>();
              const holding = failingGate(
                takeWatermark(readerDb, target, fresh, {
                  taken: () => held.resolve(undefined),
                  release: releaseWatermark.promise,
                  read: () => snapshotTaken.resolve(undefined),
                }),
                held,
              );
              await held.promise;
              const writing = insertStates(writerDb, target, [seeded, fresh], {
                pid: (pid) => writerPid.resolve(pid),
                // Uncommitted until the walk's snapshot is taken.
                after: async () => {
                  await snapshotTaken.promise;
                },
                upsert: "on_conflict_do_update",
              });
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
                await createdSeqOf(writerDb, target, fresh),
              ).toBeGreaterThan(read.after);
              expect(await createdSeqOf(writerDb, target, seeded)).toBe(before);
            }

            // Any sequence of orderings: each race's outcome is the one its
            // ordering allows, whatever came before it.
            await assertProperty(
              "corpus-index-flip.insert-watermark-race",
              fc.asyncProperty(
                fc.array(fc.constantFrom(...INSERT_ORDERINGS), {
                  minLength: 1,
                  maxLength: PROPERTY_SEQUENCE_MAX,
                }),
                async (orderings) => {
                  for (const ordering of orderings) {
                    // db-await-in-loop: the races run one after another by design
                    const entityId = await newEntity();
                    // db-await-in-loop: the races run one after another by design
                    await expectRaceOutcome(sessions, entityId, ordering);
                  }
                },
              ),
              { numRuns: PROPERTY_RUNS },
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
              .where(eq(caseLawDecisions.sourceId, sourceId));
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
