/**
 * The fences around a new decision's staged corpus payloads, against a real
 * PostgreSQL and the in-process object store, with every pause held at a
 * real boundary (a request held at the store, a transaction step held by the
 * interleaving scheduler) and every wait read from the server's lock graph.
 *
 * A stage reserves a decision's payload addresses before the decision has a
 * row, so nothing a cleanup or a row writer locks can stand in for its
 * reservation. Each test sets up one interleaving that breaks an invariant
 * without a fence:
 * - a retry, staged or serial, may not commit rows into a pack a cleanup is
 *   deleting;
 * - an upload that lands after its reservation was released early still has
 *   an owner, so no pack is left in the store that nothing names;
 * - a row and an active staged reservation for its decision never coexist,
 *   because that is the state a row write's claim deadlocks a withdrawal in.
 */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/node";
import { settledWithin } from "@stll/test-kit";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  cancelCaseLawCorpusUploadIntents,
  claimStagedCaseLawCorpusUploadsTx,
  reconcileCaseLawCorpusUploadIntents,
  reserveNewCaseLawCorpusUploadIntents,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type { WriteCorpusResult } from "@/api/lib/legal-search/corpus-storage";
import { isRecord } from "@/api/lib/type-guards";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { courtListenerIngestFixture } from "@/api/tests/helpers/case-law-ingest-fixture";
import {
  applyIngestStream,
  cloneCaseLawSchema,
  dropCaseLawSchema,
  insertIngestSource,
  objectStoreCorpus,
  schemaScopedDb,
  // Not a React hook: it pins a transaction's search path to the run's copy.
  useCaseLawSchema as pinRunSchema,
} from "@/api/tests/helpers/case-law-ingest-schema";
import {
  type FakeS3,
  type FakeS3Hold,
  startFakeS3,
} from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

const databaseUrl = process.env["DATABASE_URL"];
const enabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

/** Long enough for a loaded runner; every wait ends on a state, not a timer. */
const STATE_WAIT_MS = 60_000;

/** Few enough decisions that one stage packs them all into one pack. */
const COHORT = 3;

if (!databaseUrl || !enabled) {
  describe.skip("corpus stage fences (postgres)", () => {
    test("requires the gated PostgreSQL runner", () => {});
  });
} else {
  type OpenClient = Parameters<
    Parameters<typeof withGatedTestClients>[1]
  >[0]["openClient"];

  type Run = {
    schemaName: string;
    sourceId: SafeId<"caseLawSource">;
    scopedDb: ScopedDb;
    /** Cleanup's handle; records the backend each of its transactions ran on. */
    safeDb: SafeDb;
    safeDbPids: number[];
    /** Reads the server's lock graph and the run's tables, outside any run. */
    observe: <T>(read: (tx: Transaction) => Promise<T>) => Promise<T>;
  };

  const backendPid = async (tx: Pick<Transaction, "execute">) => {
    const row = executedRows(
      await tx.execute(sql`SELECT pg_catalog.pg_backend_pid() AS pid`),
    ).at(0);
    return isRecord(row) && typeof row["pid"] === "number"
      ? row["pid"]
      : panic("pg_backend_pid returned no pid");
  };

  /** One test in its own copy of the case-law tables, with one source. */
  const withRun = async <T>(
    openClient: OpenClient,
    run: (run: Run) => Promise<T>,
  ): Promise<T> => {
    const admin = openClient({ max: 1 });
    const { db } = openClient({ max: 16 });
    const observer = openClient({ max: 1 });
    const schemaName = `stage_fence_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    await cloneCaseLawSchema(admin.db, schemaName);
    try {
      const scopedDb = schemaScopedDb(db, schemaName);
      const sourceId = createSafeId<"caseLawSource">();
      await insertIngestSource(scopedDb, sourceId);
      const safeDbPids: number[] = [];
      const safeDb = asTestRaw<SafeDb>(
        async (callback: (tx: Transaction) => Promise<unknown>) =>
          await Result.tryPromise({
            try: async () =>
              await db.transaction(async (tx) => {
                await pinRunSchema(tx, schemaName);
                safeDbPids.push(await backendPid(tx));
                return await callback(tx);
              }),
            catch: (cause) => cause,
          }),
      );
      return await run({
        schemaName,
        sourceId,
        scopedDb,
        safeDb,
        safeDbPids,
        observe: async (read) =>
          await observer.db.transaction(async (tx) => {
            await pinRunSchema(tx, schemaName);
            return await read(tx);
          }),
      });
    } finally {
      await dropCaseLawSchema(admin.db, schemaName);
    }
  };

  /** Whether any backend waits on a lock the given backend holds. */
  const blocksAnother = async (run: Run, pid: number): Promise<boolean> =>
    await run.observe(async (tx) => {
      const row = executedRows(
        await tx.execute(
          sql`SELECT count(*)::int AS waiting FROM pg_catalog.pg_stat_activity WHERE ${pid} = ANY(pg_catalog.pg_blocking_pids(pid))`,
        ),
      ).at(0);
      return isRecord(row) && typeof row["waiting"] === "number"
        ? row["waiting"] > 0
        : panic("pg_stat_activity returned no count");
    });

  const PACK_PREFIX = "/packs/";

  /** The pack objects in the store, as their keys inside the bucket. */
  const storedPacks = (fakeS3: FakeS3): string[] =>
    [...fakeS3.objects.keys()]
      .filter((key) => key.includes(PACK_PREFIX))
      .map((key) => key.slice(key.indexOf("/") + 1));

  const packRefs = async (run: Run): Promise<string[]> =>
    await run.observe(async (tx) =>
      (
        await tx
          .select({ packKey: caseLawCorpusPackRefs.packKey })
          .from(caseLawCorpusPackRefs)
          // SAFETY: one test's copy of the tables holds a few decisions' refs.
          .limit(1000)
      ).map(({ packKey }) => packKey),
    );

  const intentPacks = async (run: Run): Promise<string[]> =>
    await run.observe(async (tx) =>
      (
        await tx
          .select({ packKey: caseLawCorpusUploadIntents.packKey })
          .from(caseLawCorpusUploadIntents)
          // SAFETY: one test's copy of the tables holds a few reservations.
          .limit(1000)
      ).flatMap(({ packKey }) => (packKey === null ? [] : [packKey])),
    );

  /** Active reservations whose decision has a committed row: always none. */
  const activeBesideRows = async (run: Run): Promise<number> =>
    await run.observe(
      async (tx) =>
        (
          await tx
            .select({ id: caseLawCorpusUploadIntents.id })
            .from(caseLawCorpusUploadIntents)
            .innerJoin(
              caseLawDecisions,
              eq(caseLawDecisions.id, caseLawCorpusUploadIntents.decisionId),
            )
            .where(
              eq(
                caseLawCorpusUploadIntents.status,
                CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
              ),
            )
            // SAFETY: one test's copy of the tables holds a few reservations.
            .limit(1000)
        ).length,
    );

  /** The test's clock: every reservation's lease and retry time has passed. */
  const endEveryLease = async (run: Run): Promise<void> => {
    await run.observe(async (tx) => {
      await tx.execute(
        sql`UPDATE case_law_corpus_upload_intents SET lease_expires_at = now() - interval '1 minute', next_cleanup_at = CASE WHEN next_cleanup_at IS NULL THEN NULL ELSE now() - interval '1 minute' END`,
      );
    });
  };

  const cleanUp = async (run: Run) =>
    await reconcileCaseLawCorpusUploadIntents({
      safeDb: run.safeDb,
      limit: 100,
    });

  /** Settles when the work settles or the backend holds another one waiting. */
  const settledOrBlocking = async (
    run: Run,
    work: Promise<unknown>,
    pid: number,
    description: string,
  ): Promise<"settled" | "blocking"> => {
    let settled = false;
    const markSettled = () => {
      settled = true;
      return undefined;
    };
    void work.then(markSettled, markSettled);
    return await waitForExternalState({
      description,
      intervalMs: 5,
      timeoutMs: STATE_WAIT_MS,
      read: async () =>
        settled
          ? ("settled" as const)
          : (await blocksAnother(run, pid)) && ("blocking" as const),
      onTimeout: () => panic(`Timed out waiting: ${description}`),
    });
  };

  /**
   * Waits for a barrier the work is to reach. Work that settles without
   * reaching it, or that neither reaches it nor settles within
   * `STATE_WAIT_MS`, fails the wait with how it ended, so the test ends in
   * its `finally` instead of hanging there until its timeout.
   */
  const reachedBefore = async <T>(
    barrier: Promise<T>,
    work: Promise<unknown>,
    description: string,
  ): Promise<T> => {
    const first = await settledWithin(
      Promise.race([
        barrier.then((value) => ({ type: "reached" as const, value })),
        work.then(
          (value) => ({ type: "fulfilled" as const, value }),
          (error: unknown) => ({ type: "rejected" as const, value: error }),
        ),
      ]),
      {
        description: `${description}, or the work to settle`,
        timeoutMs: STATE_WAIT_MS,
      },
    );
    return first.type === "reached"
      ? first.value
      : panic(
          `Never reached: ${description}; the work ${first.type} first with ${Bun.inspect(first.value, { depth: 4 })}`,
        );
  };

  /**
   * The same decisions observed again with a changed text, under a source
   * hash of the stored width.
   */
  const revised = (decisions: readonly IngestionResult[]): IngestionResult[] =>
    decisions.map((decision) => ({
      ...decision,
      fulltext: `${decision.fulltext ?? ""} Revised.`,
      rawHash: sha256Hex(`${decision.rawHash}|revised`),
    }));

  /** How many decisions hold a row written from one of these observations. */
  const rowsFrom = async (
    run: Run,
    decisions: readonly IngestionResult[],
  ): Promise<number> =>
    await run.observe(
      async (tx) =>
        (
          await tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              inArray(
                caseLawDecisions.sourceHash,
                decisions.map(({ rawHash }) => rawHash),
              ),
            )
        ).length,
    );

  /**
   * A lands its pack and stops before any row; a cleanup of A's lapsed
   * reservations is held at the store with its deletes not yet applied; B
   * retries the same records, so the same cohort and the same pack key.
   * Overlapping (`retryConcurrency` above 1), B stages the pack before its
   * rows. Serial, B inserts its rows pending, and its flush reserves them as
   * rows that exist before it puts the pack. Either way no row may end up
   * reaching into the pack the cleanup deletes.
   */
  const retryRacingCleanup = async ({
    namespace,
    retryConcurrency,
  }: {
    namespace: number;
    retryConcurrency: number;
  }) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const fakeS3 = startFakeS3();
      try {
        await withRun(openClient, async (run) => {
          const decisions = courtListenerIngestFixture({
            count: COHORT,
            namespace,
          });
          // A lands its pack, then stops before writing any row.
          const aLanded = Promise.withResolvers<undefined>();
          const aGone = Promise.withResolvers<undefined>();
          const held: FakeS3Hold[] = [];
          const inFlight: Promise<unknown>[] = [];
          try {
            const first = applyIngestStream({
              scopedDb: run.scopedDb,
              sourceId: run.sourceId,
              decisions,
              concurrency: 16,
              corpus: objectStoreCorpus(async (write) => {
                const written = await write();
                aLanded.resolve(undefined);
                await aGone.promise;
                return written;
              }),
            });
            inFlight.push(first);
            await reachedBefore(aLanded.promise, first, "A lands its pack");
            const landed = storedPacks(fakeS3);
            expect(landed).toHaveLength(1);
            const pack = landed.at(0) ?? panic("A's pack did not land");

            // A's leases end. Cleanup reads that nothing reaches the pack,
            // and its deletes are held at the store, before they apply:
            // one per reservation, every reservation naming the pack.
            await endEveryLease(run);
            const deletes = Array.from({ length: COHORT }, () =>
              fakeS3.holdNext({ method: "DELETE", keyIncludes: PACK_PREFIX }),
            );
            held.push(...deletes);
            const cleanup = cleanUp(run);
            inFlight.push(cleanup);
            await reachedBefore(
              Promise.all(deletes.map(async (hold) => await hold.reached)),
              cleanup,
              "cleanup sends a delete for each of A's reservations",
            );
            const cleanupPid =
              run.safeDbPids.at(-1) ?? panic("Cleanup ran on no backend");

            // B retries the same records: the same cohort, the same pack.
            const second = applyIngestStream({
              scopedDb: run.scopedDb,
              sourceId: run.sourceId,
              decisions,
              concurrency: retryConcurrency,
              corpus: objectStoreCorpus(),
              firstOrder: 2n,
            });
            inFlight.push(second);
            await settledOrBlocking(
              run,
              second,
              cleanupPid,
              "the retry settles or waits on the cleanup",
            );
            for (const hold of deletes) {
              hold.release();
            }
            await cleanup;
            await second;
            expect(await rowsFrom(run, decisions)).toBe(COHORT);

            // Every pack a row reaches into is in the store.
            const referenced = await packRefs(run);
            expect(referenced).toContain(pack);
            const stored = new Set(storedPacks(fakeS3));
            expect(referenced.filter((key) => !stored.has(key))).toEqual([]);
          } finally {
            // Nothing outlives the run's tables: every held request and
            // parked writer goes on, and all of it settles before the drop.
            aGone.resolve(undefined);
            for (const hold of held) {
              hold.release();
            }
            await Promise.allSettled(inFlight);
          }
        });
      } finally {
        fakeS3.stop();
      }
    });
  };

  describe("corpus stage fences (postgres)", () => {
    test("a retry never commits rows into a pack a cleanup is deleting", async () => {
      await retryRacingCleanup({ namespace: 7101, retryConcurrency: 16 });
    }, 120_000); // timeout: waits up to STATE_WAIT_MS for the retry to settle or block, plus each participant's settle and teardown

    test("a serial retry never settles rows into a pack a cleanup is deleting", async () => {
      // One record at a time: rows inserted pending, then the flush reserves
      // them as existing rows and puts the same pack key.
      await retryRacingCleanup({ namespace: 7106, retryConcurrency: 1 });
    }, 120_000); // timeout: waits up to STATE_WAIT_MS for the retry to settle or block, plus each participant's settle and teardown

    test("an upload that lands after its reservation was released early still has an owner", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const fakeS3 = startFakeS3();
        try {
          await withRun(openClient, async (run) => {
            const decisions = courtListenerIngestFixture({
              count: COHORT,
              namespace: 7102,
            });
            // A reserves and starts its upload; the store holds the PUT
            // before it applies, with A's reservations active.
            const put = fakeS3.holdNext({
              method: "PUT",
              keyIncludes: PACK_PREFIX,
            });
            const first = applyIngestStream({
              scopedDb: run.scopedDb,
              sourceId: run.sourceId,
              decisions,
              concurrency: 16,
              corpus: objectStoreCorpus(),
            });
            try {
              await reachedBefore(put.reached, first, "A puts its pack");

              // B writes the same decisions from a later observation, so its
              // pack is another one; then cleanup runs to completion.
              const later = revised(decisions);
              await applyIngestStream({
                scopedDb: run.scopedDb,
                sourceId: run.sourceId,
                decisions: later,
                concurrency: 16,
                corpus: objectStoreCorpus(),
                firstOrder: 2n,
              });
              expect(await rowsFrom(run, later)).toBe(COHORT);
              // B found A's reservations busy and wrote unstaged; its rows
              // did not commit beside them.
              expect(await activeBesideRows(run)).toBe(0);
              await cleanUp(run);

              // A's upload lands now, and A finishes against B's rows.
              put.release();
              await put.completed;
              await first;

              // Once every lease has ended and cleanup ran, nothing in the
              // store is a pack no row and no reservation names.
              await endEveryLease(run);
              await cleanUp(run);
              const owned = new Set([
                ...(await packRefs(run)),
                ...(await intentPacks(run)),
              ]);
              expect(
                storedPacks(fakeS3).filter((key) => !owned.has(key)),
              ).toEqual([]);
            } finally {
              // A settles before the run's tables are dropped.
              put.release();
              await Promise.allSettled([first]);
            }
          });
        } finally {
          fakeS3.stop();
        }
      });
    }, 120_000); // timeout: waits for A's held PUT, B's stream and two cleanups, plus A's settle and teardown

    describe("a row and an active staged reservation for it", () => {
      const sections = [
        { index: 0, type: "ruling" as const, title: null, text: "Rozsudek." },
      ];
      const plannedWrite = (
        decisionId: SafeId<"caseLawDecision">,
      ): WriteCorpusResult => {
        const plan = planCorpusDocumentWrite({
          text: "Rozsudek.",
          sections,
          ast: null,
          documentId: decisionId,
          jurisdiction: "CZE",
          stored: null,
        });
        return plan.type === "put"
          ? plan.written
          : panic("A fresh payload plans a put");
      };
      const minimalRow = (
        decisionId: SafeId<"caseLawDecision">,
        sourceId: SafeId<"caseLawSource">,
      ) => ({
        id: decisionId,
        sourceId,
        caseNumber: "4 As 1/2008",
        court: "Nejvyšší správní soud",
        country: "CZE",
        language: "cs",
      });
      const reserveFor = async (
        tx: Transaction,
        decisionId: SafeId<"caseLawDecision">,
        written: WriteCorpusResult,
      ) =>
        await reserveNewCaseLawCorpusUploadIntents({
          scopedDb: asTestRaw<ScopedDb>(
            async (callback: (inner: Transaction) => Promise<unknown>) =>
              await callback(tx),
          ),
          reservations: [
            {
              decisionId,
              contentHash: written.contentHash,
              written,
              packKey: `legal-corpus/packs/fence-${decisionId}`,
              origin: "transfer",
            },
          ],
        });
      const coexisting = async (
        run: Run,
        decisionId: SafeId<"caseLawDecision">,
      ) =>
        await run.observe(async (tx) => {
          const rows = await tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, decisionId));
          const active = await tx
            .select({ id: caseLawCorpusUploadIntents.id })
            .from(caseLawCorpusUploadIntents)
            .where(
              and(
                eq(caseLawCorpusUploadIntents.decisionId, decisionId),
                eq(
                  caseLawCorpusUploadIntents.status,
                  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
                ),
              ),
            );
          return rows.length > 0 && active.length > 0;
        });
      const resetDecision = async (
        run: Run,
        decisionId: SafeId<"caseLawDecision">,
      ) => {
        await run.observe(async (tx) => {
          await tx
            .delete(caseLawCorpusUploadIntents)
            .where(eq(caseLawCorpusUploadIntents.decisionId, decisionId));
          await tx
            .delete(caseLawDecisions)
            .where(inArray(caseLawDecisions.id, [decisionId]));
        });
      };

      test("never coexist: a stage reserving while the row is inserted sees it", async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          await withRun(openClient, async (run) => {
            const decisionId = createSafeId<"caseLawDecision">();
            const written = plannedWrite(decisionId);
            const graphDb = openClient({ max: 1 }).db;
            await withInterleaving({
              databaseUrl,
              // The row insert, in the graph transaction every insert runs in.
              a: {
                transaction: async <T>(
                  work: (tx: Transaction) => Promise<T>,
                ): Promise<T> =>
                  await runCitationGraphTransaction<Transaction, T>(
                    async (graphWork) => await graphDb.transaction(graphWork),
                    async (tx) => await work(tx),
                  ),
                steps: [
                  {
                    name: "insert",
                    run: async (tx) => {
                      await pinRunSchema(tx, run.schemaName);
                      await tx
                        .insert(caseLawDecisions)
                        .values(minimalRow(decisionId, run.sourceId));
                    },
                  },
                ],
              },
              // A stage that checked for the row before it was committed.
              b: {
                steps: [
                  {
                    name: "reserve",
                    run: async (tx) => {
                      await pinRunSchema(tx, run.schemaName);
                      await reserveFor(tx, decisionId, written);
                    },
                  },
                ],
              },
              schedules: [["a.insert", "b.reserve", "a.commit", "b.commit"]],
              reset: async () => {
                await resetDecision(run, decisionId);
              },
              readState: async () => await coexisting(run, decisionId),
              invariant: ({ state, outcomes }) => {
                expect(outcomes.a.status).toBe("committed");
                expect(outcomes.b.status).toBe("committed");
                expect(state).toBe(false);
              },
              timeoutMs: STATE_WAIT_MS,
            });
          });
        });
      }, 120_000); // timeout: one schedule bounded by STATE_WAIT_MS, plus its reset, state read and teardown

      test("control: if they did coexist, a row write's claim and a withdrawal deadlock", async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          await withRun(openClient, async (run) => {
            const decisionId = createSafeId<"caseLawDecision">();
            const written = plannedWrite(decisionId);
            let intentId: SafeId<"caseLawCorpusUploadIntent"> | undefined;
            await withInterleaving({
              databaseUrl,
              // The withdrawal: the row, then its reservations.
              a: {
                steps: [
                  {
                    name: "update",
                    run: async (tx) => {
                      await pinRunSchema(tx, run.schemaName);
                      await tx
                        .update(caseLawDecisions)
                        .set({ court: "Nejvyšší soud" })
                        .where(eq(caseLawDecisions.id, decisionId));
                    },
                  },
                  {
                    name: "cancel",
                    run: async (tx) => {
                      await cancelCaseLawCorpusUploadIntents({
                        tx,
                        decisionIds: [decisionId],
                      });
                    },
                  },
                ],
              },
              // A stale row write: its claim, then its insert.
              b: {
                steps: [
                  {
                    name: "claim",
                    run: async (tx) => {
                      await pinRunSchema(tx, run.schemaName);
                      await claimStagedCaseLawCorpusUploadsTx(tx, [
                        {
                          decisionId,
                          intentId: intentId ?? panic("No staged reservation"),
                          written,
                        },
                      ]);
                    },
                  },
                  {
                    name: "insert",
                    run: async (tx) => {
                      await tx
                        .insert(caseLawDecisions)
                        .values(minimalRow(decisionId, run.sourceId));
                    },
                  },
                ],
              },
              schedules: [
                [
                  "b.claim",
                  "a.update",
                  "b.insert",
                  "a.cancel",
                  "a.commit",
                  "b.commit",
                ],
              ],
              // The state built directly: an active staged reservation, then
              // the row.
              reset: async () => {
                await resetDecision(run, decisionId);
                const reserved = await run.observe(
                  async (tx) => await reserveFor(tx, decisionId, written),
                );
                intentId =
                  (reserved.type === "reserved"
                    ? reserved.intents.get(decisionId)
                    : undefined) ?? panic("The stage reserved nothing");
                await run.observe(async (tx) => {
                  await tx
                    .insert(caseLawDecisions)
                    .values(minimalRow(decisionId, run.sourceId));
                });
              },
              readState: async () => undefined,
              invariant: ({ outcomes }) => {
                expect(
                  [outcomes.a.status, outcomes.b.status].includes("deadlock"),
                ).toBe(true);
              },
              timeoutMs: STATE_WAIT_MS,
            });
          });
        });
      }, 120_000); // timeout: one schedule bounded by STATE_WAIT_MS, plus its reset, deadlock resolution and teardown
    });
  });
}
