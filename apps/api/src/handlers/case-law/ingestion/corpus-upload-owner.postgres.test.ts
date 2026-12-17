/**
 * Every corpus pack in the store has an owner: a decision row that points
 * into it or an upload reservation that names it. Run against a real
 * PostgreSQL and the in-process object store, with one writer's upload held
 * at the store while a second writer of the same decisions and a cleanup run
 * to completion, and the held upload landing afterwards.
 */
import { panic } from "better-result";
import { describe, expect, setSystemTime, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { sha256Hex } from "@stll/sha256/node";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  enqueueStoredCaseLawCorpusKeyCleanupsTx,
  reconcileCaseLawCorpusUploadIntents,
  reserveCaseLawCorpusUploadIntents,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import {
  CORPUS_UPLOAD_INTENT_LEASE_MS,
  corpusUploadLeaseEndsMs,
} from "@/api/lib/legal-search/corpus-upload-lease";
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
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";

const databaseUrl = process.env["DATABASE_URL"];
const enabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

/** Few enough decisions that one batch packs them all into one pack. */
const COHORT = 3;

if (!databaseUrl || !enabled) {
  describe.skip("corpus upload owner (postgres)", () => {
    test("requires the gated PostgreSQL runner", () => {});
  });
} else {
  type OpenClient = Parameters<
    Parameters<typeof withGatedTestClients>[1]
  >[0]["openClient"];

  type Run = {
    sourceId: SafeId<"caseLawSource">;
    scopedDb: ScopedDb;
    observe: <T>(read: (tx: Transaction) => Promise<T>) => Promise<T>;
  };

  /** One test in its own copy of the case-law tables, with one source. */
  const withRun = async <T>(
    openClient: OpenClient,
    run: (run: Run) => Promise<T>,
  ): Promise<T> => {
    const admin = openClient({ max: 1 });
    const { db } = openClient({ max: 16 });
    const observer = openClient({ max: 1 });
    const schemaName = `upload_owner_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    await cloneCaseLawSchema(admin.db, schemaName);
    try {
      const scopedDb = schemaScopedDb(db, schemaName);
      const sourceId = createSafeId<"caseLawSource">();
      await insertIngestSource(scopedDb, sourceId);
      return await run({
        sourceId,
        scopedDb,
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

  /** The test's clock: every reservation's lease and wait has passed. */
  const endEveryLease = async (run: Run): Promise<void> => {
    await run.observe(async (tx) => {
      await tx.execute(
        sql`UPDATE case_law_corpus_upload_intents SET lease_expires_at = now() - interval '1 minute', next_cleanup_at = CASE WHEN next_cleanup_at IS NULL THEN NULL ELSE now() - interval '1 minute' END`,
      );
    });
  };

  const cleanUp = async (run: Run) =>
    await reconcileCaseLawCorpusUploadIntents({
      scopedDb: run.scopedDb,
      signal: new AbortController().signal,
      limit: 100,
    });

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

  describe("corpus upload owner (postgres)", () => {
    test("an upload that lands after another writer took its decisions still has an owner", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const fakeS3 = startFakeS3();
        try {
          await withRun(openClient, async (run) => {
            const decisions = courtListenerIngestFixture({
              count: COHORT,
              namespace: 7103,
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
              // A that ends without uploading fails here, not at the timeout.
              await Promise.race([
                put.reached,
                first.then(() =>
                  panic("A finished without uploading its pack"),
                ),
              ]);

              // B writes the same decisions from a later observation, so its
              // pack would be another one; then cleanup runs to completion.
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
    });

    for (const [clock, skewMs] of [
      ["behind", -2 * CORPUS_UPLOAD_INTENT_LEASE_MS],
      ["ahead", 2 * CORPUS_UPLOAD_INTENT_LEASE_MS],
    ] as const) {
      test(`a lease lasts as long for a writer whose clock is ${clock}`, async () => {
        const trueClock = () => setSystemTime();
        const live = (remainingMs: number | null) => {
          expect(remainingMs).toBeGreaterThan(
            CORPUS_UPLOAD_INTENT_LEASE_MS / 2,
          );
          expect(remainingMs).toBeLessThanOrEqual(
            CORPUS_UPLOAD_INTENT_LEASE_MS,
          );
        };
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const fakeS3 = startFakeS3();
          try {
            await withRun(openClient, async (run) => {
              const decisionId = createSafeId<"caseLawDecision">();
              await run.scopedDb(async (tx) => {
                await tx.insert(caseLawDecisions).values({
                  id: decisionId,
                  sourceId: run.sourceId,
                  caseNumber: "4 As 1/2008",
                  court: "Nejvyšší správní soud",
                  country: "CZE",
                  language: "cs",
                });
              });
              /** This process's clock, off by the skew from the database's. */
              const skewClock = async () => {
                const [row] = await run.observe(
                  async (tx) =>
                    await tx
                      .select({
                        now: sql`clock_timestamp()`.mapWith(
                          caseLawDecisions.createdAt,
                        ),
                      })
                      .from(caseLawDecisions)
                      .limit(1),
                );
                const { now } = row ?? panic("The run stores a decision");
                setSystemTime(new Date(now.getTime() + skewMs));
              };
              const addressesOf = (text: string) => {
                const { written } = planCorpusDocumentWrite({
                  documentId: decisionId,
                  jurisdiction: "CZE",
                  text,
                  sections: null,
                  ast: null,
                  stored: null,
                });
                return written ?? panic("A text has addresses");
              };
              const reserve = async (text: string) => {
                const written = addressesOf(text);
                const reserved = await reserveCaseLawCorpusUploadIntents({
                  scopedDb: run.scopedDb,
                  reservations: [
                    {
                      contentHash: written.contentHash,
                      decisionId,
                      written,
                      packKey: null,
                      origin: "transfer",
                    },
                  ],
                });
                return (
                  reserved.unwrap().get(decisionId) ??
                  panic("The decision has no answer")
                );
              };
              const expectHeld = async () => {
                const other = await reserve("The other writer's text.");
                expect(other.type).toBe("busy");
                live(other.type === "busy" ? other.leaseRemainingMs : null);
                expect((await cleanUp(run)).claimed).toBe(0);
              };

              // Taken on the wrong clock, met on the right one and back.
              await skewClock();
              const first = await reserve("The first writer's text.");
              expect(first.type).toBe("reserved");
              // A lease taken now ends later than the first by what is gone.
              const laterEndMs = corpusUploadLeaseEndsMs();
              live(
                first.type === "reserved"
                  ? CORPUS_UPLOAD_INTENT_LEASE_MS -
                      (laterEndMs - first.leaseEndsMs)
                  : null,
              );
              trueClock();
              await expectHeld();
              await skewClock();
              await expectHeld();

              // Over by the database's clock is over for the wrong one too:
              // the writer takes it, and cleanup only what it left behind.
              await endEveryLease(run);
              expect((await reserve("The other writer's text.")).type).toBe(
                "reserved",
              );
              expect((await cleanUp(run)).claimed).toBe(1);

              // What the wrong clock gives up is due at once on the right one.
              await run.scopedDb(async (tx) => {
                await enqueueStoredCaseLawCorpusKeyCleanupsTx({
                  tx,
                  stored: [{ decisionId, ...addressesOf("A stored text.") }],
                });
              });
              trueClock();
              expect((await cleanUp(run)).claimed).toBe(1);
            });
          } finally {
            trueClock();
            fakeS3.stop();
          }
        });
      });
    }
  });
}
