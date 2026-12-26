import { panic } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql, TransactionRollbackError } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawDroppedCopies,
  caseLawIndexJobs,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
} from "@/api/db/schema";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { settleReplacementTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-reread";
import type { GraphTurn } from "@/api/handlers/case-law/ingestion/pipeline/graph-turns";
import {
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { settleRereadItemTx } from "@/api/lib/case-law/reread-store";
import {
  isCorpusObjectInUseTx,
  reconcileCaseLawCorpusUploadIntents,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  corpusKeys,
  writeCorpusDocument,
} from "@/api/lib/legal-search/corpus-storage";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  guardPostgresSuiteSeeding,
  insertProjectedFixtureDecisions,
} from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";
import { replacementFixture } from "@/api/tests/helpers/decision-reread";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("replacement interleavings", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("replacement interleavings", () => {
    const database = openGatedTestDatabase(databaseUrl);
    guardPostgresSuiteSeeding(database, { generations: ["case_law_v10"] });
    const { db, cleanUp } = database;
    const scopedDb = transactionScopedDb(db);
    const sourceId = createSafeId<"caseLawSource">();
    const ids: SafeId<"caseLawDecision">[] = [];
    const contract = async () =>
      await Promise.resolve(sourceContractForAdapter("cz-ns"));

    beforeAll(async () => {
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: "cz-ns",
        name: "Nejvyšší soud",
        enabled: false,
      });
    });
    cleanUp(async () => {
      await db
        .delete(caseLawRereadRuns)
        .where(eq(caseLawRereadRuns.sourceId, sourceId));
      if (ids.length > 0) {
        await db
          .delete(caseLawCorpusUploadIntents)
          .where(inArray(caseLawCorpusUploadIntents.decisionId, ids));
        await db
          .delete(caseLawDroppedCopies)
          .where(inArray(caseLawDroppedCopies.decisionId, ids));
        await db
          .delete(caseLawIndexJobs)
          .where(inArray(caseLawIndexJobs.decisionId, ids));
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, ids));
      }
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    });

    const seed = async () => {
      const fixture = replacementFixture(sourceId, scopedDb);
      ids.push(fixture.row.id);
      await insertProjectedFixtureDecisions(db, [fixture.row]);
      const options = await fixture.protect();
      expect(options.gate.type).toBe("allow");
      const item = async () =>
        (
          await db
            .select()
            .from(caseLawRereadItems)
            .where(eq(caseLawRereadItems.runId, options.item.runId))
        ).at(0);
      const decision = async () =>
        (
          await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, options.decisionId))
        ).at(0);
      return { options, item, decision, row: fixture.row };
    };

    for (const settlement of ["commit", "rollback"] as const) {
      test(`replacement sets a 30-day deadline and protects all prior keys through mirror ${settlement} and collection`, async () => {
        const { options, item, decision, row } = await seed();
        const storage = startFakeS3();
        try {
          const owner = { documentId: row.id, jurisdiction: row.country };
          const priorKeys = [row.textS3Key, row.normalizedS3Key, row.astS3Key];
          const next = corpusKeys({
            ...owner,
            contentHash: options.gate.preconditions.newDoc.contentHash,
          });
          const nextKeys = [next.textKey, next.sectionsKey, next.astKey];
          const present = (key: string) =>
            [...storage.objects.keys()].some((path) =>
              path.endsWith(`/${key}`),
            );
          (
            await writeCorpusDocument({
              ...owner,
              ...options.prior,
              stored: null,
            })
          ).unwrap();
          expect(priorKeys.every(present)).toBe(true);

          let uploaded = false;
          let interrupted = false;
          const mirrorDb: ScopedDb = async (write) =>
            await scopedDb(async (tx) => {
              const value = await write(tx);
              // Lose the settlement transaction after the PUTs have landed.
              if (settlement === "rollback" && uploaded && !interrupted) {
                interrupted = true;
                tx.rollback();
              }
              return value;
            });
          const result = (
            await processStoredDecision(
              {
                ...options,
                scopedDb: mirrorDb,
                corpus: {
                  ...options.corpus,
                  mode: "dual-write",
                  transfer: {
                    layout: "objects",
                    writeObjects: async (payload, policy) => {
                      const transfer = await writeCorpusDocument(
                        payload,
                        policy,
                      );
                      uploaded = nextKeys.every(present);
                      return transfer;
                    },
                  },
                },
              },
              contract,
            )
          ).unwrap();
          expect(uploaded).toBe(true);
          expect(interrupted).toBe(settlement === "rollback");
          const stored = await decision();
          const recorded = await item();
          expect(recorded?.state).toBe("done");
          expect(recorded?.priorSnapshot).toMatchObject({
            textS3Key: row.textS3Key,
            normalizedS3Key: row.normalizedS3Key,
            astS3Key: row.astS3Key,
            contentHash: row.contentHash,
          });
          const [deadline] = await db
            .select({
              correct: sql<boolean>`${caseLawRereadItems.priorExpiresAt} - ${caseLawRereadItems.completedAt} = interval '30 days'`,
            })
            .from(caseLawRereadItems)
            .where(eq(caseLawRereadItems.runId, options.item.runId));
          expect(deadline?.correct).toBe(true);
          const intents = async () =>
            await db
              .select()
              .from(caseLawCorpusUploadIntents)
              .where(eq(caseLawCorpusUploadIntents.decisionId, row.id));
          if (settlement === "commit") {
            expect(result.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
            expect(stored).toMatchObject({
              corpusMirrorStatus: "settled",
              textS3Key: next.textKey,
              normalizedS3Key: next.sectionsKey,
              astS3Key: next.astKey,
              contentHash: options.gate.preconditions.newDoc.contentHash,
            });
          } else {
            expect(result).toMatchObject({
              status: PROCESS_DECISION_STATUS.RETRYABLE,
              reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
            });
            expect(stored?.corpusMirrorStatus).toBe("pending");
            expect(stored?.fulltext).toBe(options.input.fulltext);
            expect(await intents()).toContainEqual(
              expect.objectContaining({
                textS3Key: next.textKey,
                status: "cleanup",
              }),
            );
            // Abandoned transfers remain reserved until their lease ends.
            await db
              .update(caseLawCorpusUploadIntents)
              .set({
                leaseExpiresAt: sql`now() - interval '1 hour'`,
                nextCleanupAt: sql`now() - interval '1 hour'`,
              })
              .where(eq(caseLawCorpusUploadIntents.decisionId, row.id));
          }

          // A stale upload of the displaced version becomes collectible
          // while only the reread item still references its three objects.
          await db.insert(caseLawCorpusUploadIntents).values({
            id: createSafeId<"caseLawCorpusUploadIntent">(),
            decisionId: row.id,
            textS3Key: row.textS3Key,
            normalizedS3Key: row.normalizedS3Key,
            astS3Key: row.astS3Key,
            status: "cleanup",
            leaseExpiresAt: sql`now() - interval '1 hour'`,
            nextCleanupAt: sql`now() - interval '1 hour'`,
          });
          await reconcileCaseLawCorpusUploadIntents({
            scopedDb,
            limit: 10,
            signal: new AbortController().signal,
          });
          expect(await intents()).toEqual([]);
          expect(priorKeys.every(present)).toBe(true);
          expect(nextKeys.map(present)).toEqual(
            nextKeys.map(() => settlement === "commit"),
          );
          expect((await item())?.priorSnapshot).toEqual(
            recorded?.priorSnapshot,
          );
          const held = await scopedDb(async (tx) => [
            await isCorpusObjectInUseTx(tx, row.textS3Key),
            await isCorpusObjectInUseTx(tx, row.normalizedS3Key),
            await isCorpusObjectInUseTx(tx, row.astS3Key),
          ]);
          expect(held).toEqual([true, true, true]);
        } finally {
          storage.stop();
        }
      });
    }

    const erased = {
      redactedAt: sql`now()`,
      fulltext: null,
      sections: null,
      documentAst: null,
      contentHash: null,
      sourceRaw: null,
      analysis: null,
    };
    for (const reason of ["erased", "withdrawn"] as const) {
      test(`a completed replacement releases its entire prior row when ${reason}`, async () => {
        const { options, item } = await seed();
        (await processStoredDecision(options, contract)).unwrap();
        expect((await item())?.priorSnapshot).toBeTruthy();
        await db
          .update(caseLawDecisions)
          .set(reason === "erased" ? erased : { textWithdrawnAt: sql`now()` })
          .where(eq(caseLawDecisions.id, options.decisionId));
        expect(await item()).toMatchObject({
          priorSnapshot: null,
          priorTextS3Key: null,
          priorNormalizedS3Key: null,
          priorAstS3Key: null,
          priorClearReason: reason,
        });
      });
    }

    test("an item settlement that matches no row rolls the preceding decision update back", async () => {
      const { options, item, decision } = await seed();
      await scopedDb(
        async (tx) =>
          await settleReplacementTx(tx, options.item, { state: "unchanged" }),
      );
      const before = await decision();
      const error = await rejectionOf(
        scopedDb(async (tx) => {
          const updated = await tx
            .update(caseLawDecisions)
            .set({ metadata: { revision: 3 } })
            .where(eq(caseLawDecisions.id, options.decisionId))
            .returning({ id: caseLawDecisions.id });
          expect(updated).toHaveLength(1);
          await settleReplacementTx(tx, options.item, { state: "moved" });
        }),
      );
      expect(error).toBeInstanceOf(TransactionRollbackError);
      expect(await decision()).toEqual(before);
      expect((await item())?.state).toBe("unchanged");
    });

    test("two plans ready for the same item commit one decision and its matching prior state", async () => {
      const { options, item, decision } = await seed();
      const ready = Promise.withResolvers<undefined>();
      let arrivals = 0;
      const graphTurn: GraphTurn = async (write) => {
        arrivals++;
        if (arrivals === 2) {
          ready.resolve(undefined);
        }
        await ready.promise;
        return await write();
      };
      const workers = await Promise.all(
        [20n, 21n].map(
          async (observationOrder) =>
            await processStoredDecision(
              { ...options, observationOrder, graphTurn },
              contract,
            ),
        ),
      );
      for (const worker of workers) {
        worker.unwrap();
      }
      expect(arrivals).toBe(2);
      const stored = await decision();
      const recorded = await item();
      expect(stored?.fulltext).toBe(options.input.fulltext);
      expect(recorded?.state).toBe("done");
      expect(recorded?.priorSnapshot?.observationOrder).toBe("10");
      expect(recorded?.priorSnapshot?.newObservationOrder).toBe(
        stored?.sourceObservationOrder?.toString(),
      );
    });

    for (const change of [
      "settled",
      "metadata",
      "identity",
      "hash",
      "withdrawn",
      "erased",
    ] as const) {
      test(`a competing ${change} change after planning survives admission`, async () => {
        const { options, item, decision } = await seed();
        let winner: Awaited<ReturnType<typeof decision>>;
        const graphTurn: GraphTurn = async (write) => {
          if (change === "settled") {
            expect(
              await scopedDb(
                async (tx) =>
                  await settleRereadItemTx(tx, {
                    ...options.item,
                    outcome: {
                      state: "refused",
                      refusalReason: "original_text_mismatch",
                    },
                  }),
              ),
            ).toBe(true);
          } else {
            const update = () => {
              switch (change) {
                case "metadata":
                  return { metadata: { appeal: { deadline: 5 } } };
                case "identity":
                  return { decisionType: "usnesení" };
                case "hash":
                  return {
                    sourceHash: "a".repeat(64),
                    sourceObservationOrder: 11n,
                  };
                case "withdrawn":
                  return { textWithdrawnAt: sql`now()` };
                case "erased":
                  return erased;
                default:
                  change satisfies never;
                  return panic("Unknown competing write");
              }
            };
            await db
              .update(caseLawDecisions)
              .set(update())
              .where(eq(caseLawDecisions.id, options.decisionId));
          }
          winner = await decision();
          return await write();
        };
        (
          await processStoredDecision({ ...options, graphTurn }, contract)
        ).unwrap();
        expect(winner).toBeDefined();
        expect(await decision()).toEqual(winner);
        const recorded = await item();
        expect(recorded?.state).toBe(
          change === "settled" ? "refused" : "moved",
        );
        expect(recorded?.priorSnapshot).toBeNull();
      });
    }
  });
}
