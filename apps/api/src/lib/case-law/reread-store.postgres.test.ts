/**
 * Sealed fixed-list re-read runs, item lifecycle hooks (erasure, withdrawal
 * including markTextWithdrawn-only stop, retention sweep with SKIP LOCKED and
 * bounded overdue count, decision-mark triggers per role, prior_state mark
 * guard), seal concurrency, isolation-level guard, state-machine guards,
 * non-superuser owner deletion under FORCE RLS, and dropped-copy removal of
 * old standalone objects against the migrated Postgres schema.
 *
 * Runs in the Postgres job; skipped elsewhere.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";
import { waitFor } from "@stll/test-kit";

import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawDroppedCopies,
  caseLawIndexJobs,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
  caseLawWithdrawalHolds,
  corpusAddressHolds,
} from "@/api/db/schema";
import type { CaseLawRereadPriorState } from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  claimNext,
  releaseReread,
  stopReread,
} from "@/api/lib/case-law/reread-ledger";
import {
  clearExpiredRereadPriorStates,
  clearRereadPriorStateForDecisionsTx,
  createSealedRereadRunTx,
  settleRereadItemTx,
} from "@/api/lib/case-law/reread-store";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  guardPostgresSuiteSeeding,
  insertProjectedFixtureDecisions,
} from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";
import {
  rereadFixtureDigests,
  rereadFixtureEntries,
} from "@/api/tests/helpers/decision-reread";
import {
  interruptedScopedDb,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const buildPriorState = (
  decisionId: SafeId<"caseLawDecision">,
  keys: ReturnType<typeof corpusKeys>,
  sourceRawS3Key: string,
  contentHash: string,
): CaseLawRereadPriorState => ({
  decisionState: JSON.stringify({ row: { contentHash } }),
  textS3Key: keys.textKey,
  normalizedS3Key: keys.sectionsKey,
  astS3Key: keys.astKey,
  sourceRawS3Key,
  parsedSourceRawS3Key: sourceRawS3Key,
  contentHash,
  caseNumber: `21 Cdo ${decisionId.slice(0, 6)}/2025`,
  caseNumberType: "docket",
  ecli: null,
  court: "Nejvyšší soud",
  courtId: null,
  decisionDate: "2025-04-15",
  decisionType: "rozsudek",
  sourceDocumentId: `reread-doc-${decisionId}`,
  judge: null,
  identifiers: [
    { type: "docket", value: `21 Cdo ${decisionId.slice(0, 6)}/2025` },
  ],
  parserVersion: 1,
  observationOrder: "10",
  newObservationOrder: "11",
});

const extractPgError = (
  error: unknown,
): { sqlstate: string | undefined; message: string } => {
  const candidate =
    typeof error === "object" &&
    error !== null &&
    "cause" in error &&
    error.cause
      ? error.cause
      : error;
  let sqlstate: string | undefined;
  if (typeof candidate === "object" && candidate !== null) {
    if ("errno" in candidate && typeof candidate.errno === "string") {
      sqlstate = candidate.errno;
    } else if ("code" in candidate && typeof candidate.code === "string") {
      sqlstate = candidate.code;
    }
  }
  let message: string;
  if (candidate instanceof Error) {
    message = candidate.message;
  } else if (error instanceof Error) {
    message = error.message;
  } else {
    message = String(error);
  }
  return { sqlstate, message };
};

const expectPgError = async (
  promise: Promise<unknown>,
  expectedSqlstate: string,
  expectedMessage: RegExp,
): Promise<void> => {
  const error = await rejectionOf(promise);
  expect(error).toBeDefined();
  const { sqlstate, message } = extractPgError(error);
  expect(sqlstate).toBe(expectedSqlstate);
  expect(message).toMatch(expectedMessage);
};

const waitForBlockedBy = async (
  observer: {
    unsafe: <T>(query: string, params?: unknown[]) => Promise<T>;
  },
  contenderPid: number,
  blockerPid: number,
): Promise<void> => {
  await waitFor(
    async () => {
      const rows = await observer.unsafe<{ blocked: boolean }[]>(
        `SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked`,
        [contenderPid, blockerPid],
      );
      return rows.at(0)?.blocked === true ? true : undefined;
    },
    {
      description: `pid ${contenderPid} to be blocked by pid ${blockerPid}`,
      timeoutMs: 5000,
    },
  );
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law reread store and lifecycle (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("case-law reread store and lifecycle (postgres)", () => {
    const database = openGatedTestDatabase(databaseUrl);
    guardPostgresSuiteSeeding(database, { generations: ["case_law_v10"] });
    const { db, cleanUp } = database;
    const sourceId = createSafeId<"caseLawSource">();
    const runIds: SafeId<"caseLawRereadRun">[] = [];
    const decisionIds: SafeId<"caseLawDecision">[] = [];
    const heldAddresses: string[] = [];
    const scopedDb = transactionScopedDb(db);
    let sourceSeeded = false;

    afterEach(async () => {
      if (runIds.length) {
        await db
          .delete(caseLawRereadRuns)
          .where(inArray(caseLawRereadRuns.id, runIds.splice(0)));
      }
    });
    cleanUp(async () => {
      if (runIds.length > 0) {
        await db
          .delete(caseLawRereadRuns)
          .where(inArray(caseLawRereadRuns.id, runIds));
      }
      if (heldAddresses.length > 0) {
        await db
          .delete(corpusAddressHolds)
          .where(inArray(corpusAddressHolds.address, heldAddresses));
      }
      if (decisionIds.length > 0) {
        await db
          .delete(caseLawDecisionAliases)
          .where(
            inArray(caseLawDecisionAliases.retiredDecisionId, decisionIds),
          );
        await db
          .delete(caseLawWithdrawalHolds)
          .where(inArray(caseLawWithdrawalHolds.decisionId, decisionIds));
        await db
          .delete(caseLawCorpusTombstones)
          .where(inArray(caseLawCorpusTombstones.decisionId, decisionIds));
        await db
          .delete(caseLawDroppedCopies)
          .where(inArray(caseLawDroppedCopies.decisionId, decisionIds));
        await db
          .delete(caseLawCorpusUploadIntents)
          .where(inArray(caseLawCorpusUploadIntents.decisionId, decisionIds));
        await db
          .delete(caseLawIndexJobs)
          .where(inArray(caseLawIndexJobs.decisionId, decisionIds));
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, decisionIds));
      }
      if (sourceSeeded) {
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      }
    });

    const ensureSource = async () => {
      if (!sourceSeeded) {
        sourceSeeded = true;
        await db.insert(caseLawSources).values({
          id: sourceId,
          adapterKey: "cz-ns",
          name: "Nejvyšší soud — re-read fixture",
          enabled: false,
        });
      }
    };

    test("expired claims exhaust the attempt budget and close the run", async () => {
      const decision = await seedDecision("Rozsudek soudu.");
      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([decision.id]),
          }),
      );
      runIds.push(runId);
      for (const attempts of [1, 2, 3]) {
        expect(await claimNext(scopedDb, runId, 1)).toMatchObject({ attempts });
        await db
          .update(caseLawRereadItems)
          .set({ leaseUntil: new Date(0) })
          .where(eq(caseLawRereadItems.runId, runId));
        expect(await claimNext(scopedDb, runId, 1)).toBe("retry");
      }
      expect(await claimNext(scopedDb, runId, 1)).toBe(1);
      const [run] = await db
        .select()
        .from(caseLawRereadRuns)
        .where(eq(caseLawRereadRuns.id, runId));
      expect(run).toMatchObject({
        status: "stopped",
        stopReason: "technical",
        settledCount: 1,
      });
      const [item] = await db
        .select()
        .from(caseLawRereadItems)
        .where(eq(caseLawRereadItems.runId, runId));
      expect(item).toMatchObject({
        state: "refused",
        attempts: 3,
        settleNo: 1,
        leaseUntil: null,
      });
      await expectPgError(
        db
          .update(caseLawRereadRuns)
          .set({ status: "active", stopReason: null })
          .where(eq(caseLawRereadRuns.id, runId)),
        "23514",
        /Invalid reread stop/u,
      );
    });

    test("a busy release refunds the attempt, a failed one keeps it, and a stop is final", async () => {
      const decision = await seedDecision("Rozsudek soudu.");
      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([decision.id]),
          }),
      );
      runIds.push(runId);
      const claim = async () => {
        const item = await claimNext(scopedDb, runId, 1);
        if (typeof item !== "object") {
          return expect.unreachable("the run has a free item");
        }
        return item;
      };
      const state = async () => {
        const [row] = await db
          .select({
            attempts: caseLawRereadItems.attempts,
            leaseUntil: caseLawRereadItems.leaseUntil,
            status: caseLawRereadRuns.status,
            stopReason: caseLawRereadRuns.stopReason,
            technicalStreak: caseLawRereadRuns.technicalStreak,
          })
          .from(caseLawRereadItems)
          .innerJoin(
            caseLawRereadRuns,
            eq(caseLawRereadRuns.id, caseLawRereadItems.runId),
          )
          .where(eq(caseLawRereadRuns.id, runId));
        return row;
      };

      const busy = await claim();
      await scopedDb(async (tx) => await releaseReread(tx, busy, true));
      expect(await state()).toMatchObject({
        attempts: 0,
        leaseUntil: null,
        technicalStreak: 0,
      });

      const failed = await claim();
      await scopedDb(async (tx) => await releaseReread(tx, failed, false));
      // The lease is gone, so a second release of the same claim is a no-op.
      await scopedDb(async (tx) => await releaseReread(tx, failed, false));
      expect(await state()).toMatchObject({
        attempts: 1,
        leaseUntil: null,
        technicalStreak: 1,
      });

      await scopedDb(async (tx) => await stopReread(tx, runId, "technical"));
      await scopedDb(async (tx) => await stopReread(tx, runId, "later"));
      expect(await state()).toMatchObject({
        status: "stopped",
        stopReason: "technical",
      });
      expect(await claimNext(scopedDb, runId, 1)).toBe(1);
    });

    test.each(["technical", "cap", "completed"])(
      "a stop is final whether the run works or is paused, whatever its reason (%s)",
      async (reason) => {
        const pair = [
          await seedDecision("Rozsudek."),
          await seedDecision("Usnesení."),
        ];
        for (const settled of [0, 1]) {
          const { runId } = await scopedDb(
            async (tx) =>
              await createSealedRereadRunTx(tx, {
                sourceId,
                parserVersion: 1,
                stopAfter: 1,
                entries: rereadFixtureEntries(pair.map((d) => d.id)),
              }),
          );
          runIds.push(runId);
          const readRun = async () => {
            const [run] = await db
              .select({
                status: caseLawRereadRuns.status,
                stopReason: caseLawRereadRuns.stopReason,
              })
              .from(caseLawRereadRuns)
              .where(eq(caseLawRereadRuns.id, runId));
            return run;
          };
          if (settled === 1) {
            const item = await claimNext(scopedDb, runId, 1);
            if (typeof item !== "object") {
              expect.unreachable("the run has a free item");
            }
            await scopedDb(
              async (tx) =>
                await settleRereadItemTx(tx, {
                  runId,
                  seq: item.seq,
                  outcome: { state: "moved" },
                }),
            );
            expect(await claimNext(scopedDb, runId, 1)).toBe(0);
            expect(await readRun()).toEqual({
              status: "paused",
              stopReason: null,
            });
          }

          await scopedDb(async (tx) => await stopReread(tx, runId, reason));

          expect(await readRun()).toEqual({
            status: "stopped",
            stopReason: reason,
          });
          expect(await claimNext(scopedDb, runId, 1)).toBe(1);
        }
      },
    );

    const seedDecision = async (bodyText: string) => {
      await ensureSource();
      const id = createSafeId<"caseLawDecision">();
      decisionIds.push(id);
      const contentHash = sha256Hex(bodyText);
      const keys = corpusKeys({
        documentId: id,
        jurisdiction: "CZE",
        contentHash,
      });
      const sourceRawS3Key = `case-law/raw/CZE/${sourceId}/${id}/v1.html`;
      heldAddresses.push(keys.textKey, keys.sectionsKey, keys.astKey);
      await insertProjectedFixtureDecisions(db, [
        {
          id,
          sourceId,
          sourceDocumentId: `reread-doc-${id}`,
          country: "CZE",
          court: "Nejvyšší soud",
          language: "cs",
          caseNumber: `21 Cdo ${id.slice(0, 6)}/2025`,
          fulltext: bodyText,
          contentHash,
          textS3Key: keys.textKey,
          normalizedS3Key: keys.sectionsKey,
          astS3Key: keys.astKey,
          sourceRawS3Key,
        },
      ]);
      return { id, keys, sourceRawS3Key, contentHash };
    };

    const markItemDoneWithPrior = async (
      runId: SafeId<"caseLawRereadRun">,
      seq: number,
      priorSnapshot: CaseLawRereadPriorState,
      priorExpiresAt: ReturnType<typeof sql>,
    ) => {
      await db
        .update(caseLawRereadItems)
        .set({
          state: "done",
          completedAt: sql`now()`,
          priorSnapshot,
          priorTextS3Key: priorSnapshot.textS3Key,
          priorNormalizedS3Key: priorSnapshot.normalizedS3Key,
          priorAstS3Key: priorSnapshot.astS3Key,
          priorExpiresAt,
        })
        .where(
          and(
            eq(caseLawRereadItems.runId, runId),
            eq(caseLawRereadItems.seq, seq),
          ),
        );
    };

    const readItem = async (runId: SafeId<"caseLawRereadRun">, seq: number) =>
      (
        await db
          .select({
            decisionId: caseLawRereadItems.decisionId,
            state: caseLawRereadItems.state,
            priorSnapshot: caseLawRereadItems.priorSnapshot,
            priorExpiresAt: caseLawRereadItems.priorExpiresAt,
            priorClearedAt: caseLawRereadItems.priorClearedAt,
            priorClearReason: caseLawRereadItems.priorClearReason,
          })
          .from(caseLawRereadItems)
          .where(
            and(
              eq(caseLawRereadItems.runId, runId),
              eq(caseLawRereadItems.seq, seq),
            ),
          )
      ).at(0);

    test("run and item INSERT guards, REPEATABLE READ seal refusal, SQLSTATE 23514 mutations, denied request role, and non-superuser owner delete under FORCE RLS", async () => {
      const ownerInfo = await db.execute(sql`
        SELECT r.rolsuper, r.rolbypassrls, r.rolname = current_user AS is_current
        FROM pg_roles AS r
        JOIN pg_class AS c ON c.relowner = r.oid
        WHERE c.oid = 'public.case_law_reread_runs'::regclass
      `);
      expect(ownerInfo).toEqual([
        { rolsuper: false, rolbypassrls: false, is_current: true },
      ]);

      const first = await seedDecision(
        "Rozsudek Nejvyššího soudu ze dne 15. 4. 2025.",
      );
      const second = await seedDecision(
        "Usnesení Nejvyššího soudu ze dne 22. 4. 2025.",
      );
      const extra = await seedDecision(
        "Další usnesení Nejvyššího soudu ze dne 29. 4. 2025.",
      );

      // Run INSERT must start unsealed and status='active'.
      await expectPgError(
        db.insert(caseLawRereadRuns).values({
          parserVersion: 1,
          id: createSafeId<"caseLawRereadRun">(),
          sourceId,
          listedCount: 0,
          sealedAt: sql`now()`,
        }),
        "23514",
        /Cannot insert an already-sealed case-law reread run/u,
      );
      await expectPgError(
        db.insert(caseLawRereadRuns).values({
          parserVersion: 1,
          id: createSafeId<"caseLawRereadRun">(),
          sourceId,
          listedCount: 0,
          status: "completed",
          sealedAt: null,
        }),
        "23514",
        /must start active/u,
      );

      // Item INSERT must start pending without prior_state.
      const unsealedRun = createSafeId<"caseLawRereadRun">();
      runIds.push(unsealedRun);
      await db.insert(caseLawRereadRuns).values({
        parserVersion: 1,
        id: unsealedRun,
        sourceId,
        listedCount: 1,
        sealedAt: null,
      });
      await expectPgError(
        db.insert(caseLawRereadItems).values({
          ...rereadFixtureDigests,
          runId: unsealedRun,
          seq: 1,
          decisionId: first.id,
          state: "done",
          completedAt: sql`now()`,
        }),
        "23514",
        /must start pending/u,
      );
      await expectPgError(
        db.insert(caseLawRereadItems).values({
          ...rereadFixtureDigests,
          runId: unsealedRun,
          seq: 1,
          decisionId: first.id,
          priorSnapshot: buildPriorState(
            first.id,
            first.keys,
            first.sourceRawS3Key,
            first.contentHash,
          ),
          priorTextS3Key: first.keys.textKey,
          priorNormalizedS3Key: first.keys.sectionsKey,
          priorAstS3Key: first.keys.astKey,
          priorExpiresAt: sql`now() + interval '30 days'`,
        }),
        "23514",
        /with prior_state/u,
      );

      // Sealing under REPEATABLE READ is refused with 23514.
      await db.insert(caseLawRereadItems).values({
        ...rereadFixtureDigests,
        runId: unsealedRun,
        seq: 1,
        decisionId: first.id,
      });
      await expectPgError(
        db.transaction(async (tx) => {
          await tx.execute(
            sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`,
          );
          await tx
            .update(caseLawRereadRuns)
            .set({ sealedAt: sql`now()` })
            .where(eq(caseLawRereadRuns.id, unsealedRun));
        }),
        "23514",
        /requires read committed/u,
      );

      await db
        .delete(caseLawRereadRuns)
        .where(eq(caseLawRereadRuns.id, unsealedRun));
      const { runId, listedCount } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([first.id, second.id]),
            stopAfter: 200,
          }),
      );
      runIds.push(runId);
      expect(listedCount).toBe(2);

      // Request role (`stella`) is denied SELECT on both tables.
      await expectPgError(
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL ROLE stella`);
          await tx.select().from(caseLawRereadRuns).limit(1);
        }),
        "42501",
        /permission denied/iu,
      );
      await expectPgError(
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL ROLE stella`);
          await tx.select().from(caseLawRereadItems).limit(1);
        }),
        "42501",
        /permission denied/iu,
      );

      // Adding an item after sealing fails with 23514.
      await expectPgError(
        db.insert(caseLawRereadItems).values({
          ...rereadFixtureDigests,
          runId,
          seq: 3,
          decisionId: extra.id,
        }),
        "23514",
        /Cannot insert items into a sealed case-law reread run/u,
      );

      // Deleting an individual item while the run exists fails with 23514.
      await expectPgError(
        db
          .delete(caseLawRereadItems)
          .where(
            and(
              eq(caseLawRereadItems.runId, runId),
              eq(caseLawRereadItems.seq, 1),
            ),
          ),
        "23514",
        /Cannot delete individual items from a case-law reread run/u,
      );

      // Unsealing and altering listed_count separately fail with 23514.
      await expectPgError(
        db
          .update(caseLawRereadRuns)
          .set({ sealedAt: null })
          .where(eq(caseLawRereadRuns.id, runId)),
        "23514",
        /Cannot unseal or alter immutable metadata/u,
      );
      await expectPgError(
        db
          .update(caseLawRereadRuns)
          .set({ listedCount: 99 })
          .where(eq(caseLawRereadRuns.id, runId)),
        "23514",
        /Cannot unseal or alter immutable metadata/u,
      );

      for (const metadata of [{ stopAfter: 201 }, { parserVersion: 2 }]) {
        await expectPgError(
          db
            .update(caseLawRereadRuns)
            .set(metadata)
            .where(eq(caseLawRereadRuns.id, runId)),
          "23514",
          /Cannot unseal or alter immutable metadata/u,
        );
      }
      const storedRun = await db
        .select({
          stopAfter: caseLawRereadRuns.stopAfter,
          parserVersion: caseLawRereadRuns.parserVersion,
        })
        .from(caseLawRereadRuns)
        .where(eq(caseLawRereadRuns.id, runId));
      expect(storedRun).toEqual([{ stopAfter: 200, parserVersion: 1 }]);

      for (const digests of [
        { inputDigest: "3".repeat(64) },
        { outputDigest: "4".repeat(64) },
      ]) {
        await expectPgError(
          db
            .update(caseLawRereadItems)
            .set(digests)
            .where(
              and(
                eq(caseLawRereadItems.runId, runId),
                eq(caseLawRereadItems.seq, 1),
              ),
            ),
          "23514",
          /Immutable reread item/u,
        );
      }
      const storedDigests = await db
        .select({
          inputDigest: caseLawRereadItems.inputDigest,
          outputDigest: caseLawRereadItems.outputDigest,
        })
        .from(caseLawRereadItems)
        .where(
          and(
            eq(caseLawRereadItems.runId, runId),
            eq(caseLawRereadItems.seq, 1),
          ),
        );
      expect(storedDigests).toEqual([rereadFixtureDigests]);

      // Altering item identity fails with 23514.
      await expectPgError(
        db
          .update(caseLawRereadItems)
          .set({ decisionId: extra.id })
          .where(
            and(
              eq(caseLawRereadItems.runId, runId),
              eq(caseLawRereadItems.seq, 1),
            ),
          ),
        "23514",
        /Cannot alter run_id, seq, or decision_id/u,
      );

      // Completing a run while items are still pending fails with 23514.
      await expectPgError(
        db
          .update(caseLawRereadRuns)
          .set({ status: "completed" })
          .where(eq(caseLawRereadRuns.id, runId)),
        "23514",
        /Cannot complete case-law reread run while items are still pending/u,
      );

      // Finish items; finished items cannot transition back to pending.
      await db
        .update(caseLawRereadItems)
        .set({ state: "unchanged", completedAt: sql`now()` })
        .where(
          and(
            eq(caseLawRereadItems.runId, runId),
            eq(caseLawRereadItems.seq, 1),
          ),
        );
      await expectPgError(
        db
          .update(caseLawRereadItems)
          .set({ state: "pending", completedAt: null })
          .where(
            and(
              eq(caseLawRereadItems.runId, runId),
              eq(caseLawRereadItems.seq, 1),
            ),
          ),
        "23514",
        /Cannot transition finished case-law reread item/u,
      );
      await db
        .update(caseLawRereadItems)
        .set({ state: "moved", completedAt: sql`now()` })
        .where(
          and(
            eq(caseLawRereadItems.runId, runId),
            eq(caseLawRereadItems.seq, 2),
          ),
        );
      await db
        .update(caseLawRereadRuns)
        .set({ status: "completed" })
        .where(eq(caseLawRereadRuns.id, runId));

      // Deleting the decision does NOT cascade-delete the listed item.
      await db
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.id, first.id));
      expect((await readItem(runId, 1))?.decisionId).toBe(first.id);

      // Non-superuser owner deletes the whole run under FORCE RLS (cascading items).
      await db.delete(caseLawRereadRuns).where(eq(caseLawRereadRuns.id, runId));
      const remainingItems = await db
        .select({ seq: caseLawRereadItems.seq })
        .from(caseLawRereadItems)
        .where(eq(caseLawRereadItems.runId, runId));
      expect(remainingItems).toEqual([]);
    });

    test("settlement requires all three matching pointers and freezes each until clearing", async () => {
      const row = await seedDecision("Dovolání se odmítá.");
      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([row.id]),
          }),
      );
      runIds.push(runId);
      const snapshot = buildPriorState(
        row.id,
        row.keys,
        row.sourceRawS3Key,
        row.contentHash,
      );
      const keys = {
        priorTextS3Key: row.keys.textKey,
        priorNormalizedS3Key: row.keys.sectionsKey,
        priorAstS3Key: row.keys.astKey,
      };
      const expiresAt = sql`now() + interval '30 days'`;
      await expectPgError(
        db
          .update(caseLawRereadItems)
          .set({ state: "done", completedAt: sql`now()` })
          .where(eq(caseLawRereadItems.runId, runId)),
        "23514",
        /prior_keys_match_state/u,
      );
      for (const key of Object.keys(keys)) {
        for (const replacement of [null, "other"]) {
          // db-await-in-loop: each rejected transition must leave the item pending
          await expectPgError(
            db
              .update(caseLawRereadItems)
              .set({
                state: "done",
                completedAt: sql`now()`,
                priorExpiresAt: expiresAt,
                priorSnapshot: snapshot,
                ...keys,
                [key]: replacement,
              })
              .where(eq(caseLawRereadItems.runId, runId)),
            "23514",
            /prior_keys_match_state/u,
          );
        }
      }
      await markItemDoneWithPrior(runId, 1, snapshot, expiresAt);
      for (const key of Object.keys(keys)) {
        // db-await-in-loop: probe each column separately
        await expectPgError(
          db
            .update(caseLawRereadItems)
            .set({ [key]: "other" })
            .where(eq(caseLawRereadItems.runId, runId)),
          "23514",
          /Cannot alter a finished/u,
        );
      }
      await expectPgError(
        db
          .update(caseLawRereadItems)
          .set({ priorExpiresAt: sql`now()` })
          .where(eq(caseLawRereadItems.runId, runId)),
        "23514",
        /Cannot alter a finished/u,
      );
      expect((await readItem(runId, 1))?.priorSnapshot).toEqual(snapshot);
    });

    test("prior_state mark guard refuses redacted, withdrawn, retired, and missing decisions, and serializes with erasure in both orders across two connections", async () => {
      const redacted = await seedDecision("Rozhodnutí již vymazané.");
      const withdrawn = await seedDecision("Rozhodnutí již stažené.");
      const retired = await seedDecision("Rozhodnutí již nahrazené.");
      const canonical = await seedDecision("Kanonické rozhodnutí pro alias.");
      const deleted = await seedDecision("Rozhodnutí již odstraněné.");
      const raceA = await seedDecision("Souběh výmazu a snímku — pořadí A.");
      const raceB = await seedDecision("Souběh výmazu a snímku — pořadí B.");

      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([
              redacted.id,
              withdrawn.id,
              retired.id,
              deleted.id,
              raceA.id,
              raceB.id,
            ]),
          }),
      );
      runIds.push(runId);

      // Mark decisions before attempting to store prior_state.
      await db.execute(
        sql`UPDATE case_law_decisions SET redacted_at = now(), fulltext = NULL, content_hash = NULL, sections = NULL, document_ast = NULL, analysis = NULL, source_raw = NULL WHERE id = ${redacted.id}`,
      );
      await db.execute(
        sql`UPDATE case_law_decisions SET text_withdrawn_at = now() WHERE id = ${withdrawn.id}`,
      );
      await db.insert(caseLawDecisionAliases).values({
        retiredDecisionId: retired.id,
        canonicalDecisionId: canonical.id,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
      });
      await db.execute(
        sql`DELETE FROM case_law_decisions WHERE id = ${deleted.id}`,
      );

      const futureExpiry = sql`now() + interval '30 days'`;
      for (const [seq, target, pattern] of [
        [1, redacted, /marked case-law decision/u],
        [2, withdrawn, /marked case-law decision/u],
        [3, retired, /marked case-law decision/u],
        [4, deleted, /missing or invisible case-law decision/u],
      ] as const) {
        await expectPgError(
          markItemDoneWithPrior(
            runId,
            seq,
            buildPriorState(
              target.id,
              target.keys,
              target.sourceRawS3Key,
              target.contentHash,
            ),
            futureExpiry,
          ),
          "23514",
          pattern,
        );
      }

      // Two-connection races between erasure and snapshot write, both orders.
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const connA = openClient().sql;
        const connB = openClient().sql;
        const observer = openClient().sql;

        // Order A: erasure first -> holds decision lock -> snapshot write waits
        // on FOR SHARE -> after erasure commits, snapshot write fails 23514.
        let pidA = 0;
        let pidB = 0;
        let releaseEraseA!: () => void;
        const eraseHoldA = new Promise<void>((resolve) => {
          releaseEraseA = resolve;
        });
        let eraseLockedA!: () => void;
        const eraseReadyA = new Promise<void>((resolve) => {
          eraseLockedA = resolve;
        });

        const eraseTxA = connA.begin(async (tx) => {
          const rows = await tx.unsafe<{ pid: number }[]>(
            `SELECT pg_backend_pid() AS pid`,
          );
          pidA = rows.at(0)?.pid ?? 0;
          await tx.unsafe(
            `UPDATE case_law_decisions SET redacted_at = now(), fulltext = NULL, content_hash = NULL, sections = NULL, document_ast = NULL, analysis = NULL, source_raw = NULL WHERE id = $1`,
            [raceA.id],
          );
          eraseLockedA();
          await eraseHoldA;
        });
        await eraseReadyA;

        let snapPidReadyA!: () => void;
        const snapPidStartedA = new Promise<void>((resolve) => {
          snapPidReadyA = resolve;
        });
        const priorA = JSON.stringify(
          buildPriorState(
            raceA.id,
            raceA.keys,
            raceA.sourceRawS3Key,
            raceA.contentHash,
          ),
        );
        const snapTxA = connB.begin(async (tx) => {
          const rows = await tx.unsafe<{ pid: number }[]>(
            `SELECT pg_backend_pid() AS pid`,
          );
          pidB = rows.at(0)?.pid ?? 0;
          snapPidReadyA();
          await tx.unsafe(
            `UPDATE case_law_reread_items SET state = 'done', completed_at = now(), prior_state = $1::text::jsonb, prior_text_s3_key = $2, prior_normalized_s3_key = $3, prior_ast_s3_key = $4, prior_expires_at = now() + interval '30 days' WHERE run_id = $5 AND seq = 5`,
            [
              priorA,
              raceA.keys.textKey,
              raceA.keys.sectionsKey,
              raceA.keys.astKey,
              runId,
            ],
          );
        });
        await snapPidStartedA;
        await waitForBlockedBy(observer, pidB, pidA);
        // Listening before the release: the refusal can arrive before the
        // other connection's commit does.
        const snapshotRefused = expectPgError(
          snapTxA,
          "23514",
          /marked case-law decision/u,
        );
        releaseEraseA();
        await eraseTxA;
        await snapshotRefused;
        expect((await readItem(runId, 5))?.priorSnapshot).toBeNull();

        // Order B: snapshot first -> trigger takes FOR SHARE on decision ->
        // erasure waits -> after snapshot commits, erasure runs and clearing
        // trigger clears prior_state to NULL ('erased').
        let releaseSnapB!: () => void;
        const snapHoldB = new Promise<void>((resolve) => {
          releaseSnapB = resolve;
        });
        let snapLockedB!: () => void;
        const snapReadyB = new Promise<void>((resolve) => {
          snapLockedB = resolve;
        });
        const priorB = JSON.stringify(
          buildPriorState(
            raceB.id,
            raceB.keys,
            raceB.sourceRawS3Key,
            raceB.contentHash,
          ),
        );
        const snapTxB = connB.begin(async (tx) => {
          const rows = await tx.unsafe<{ pid: number }[]>(
            `SELECT pg_backend_pid() AS pid`,
          );
          pidB = rows.at(0)?.pid ?? 0;
          await tx.unsafe(
            `UPDATE case_law_reread_items SET state = 'done', completed_at = now(), prior_state = $1::text::jsonb, prior_text_s3_key = $2, prior_normalized_s3_key = $3, prior_ast_s3_key = $4, prior_expires_at = now() + interval '30 days' WHERE run_id = $5 AND seq = 6`,
            [
              priorB,
              raceB.keys.textKey,
              raceB.keys.sectionsKey,
              raceB.keys.astKey,
              runId,
            ],
          );
          snapLockedB();
          await snapHoldB;
        });
        await snapReadyB;

        let erasePidReadyB!: () => void;
        const erasePidStartedB = new Promise<void>((resolve) => {
          erasePidReadyB = resolve;
        });
        const eraseTxB = connA.begin(async (tx) => {
          const rows = await tx.unsafe<{ pid: number }[]>(
            `SELECT pg_backend_pid() AS pid`,
          );
          pidA = rows.at(0)?.pid ?? 0;
          erasePidReadyB();
          await tx.unsafe(
            `UPDATE case_law_decisions SET redacted_at = now(), fulltext = NULL, content_hash = NULL, sections = NULL, document_ast = NULL, analysis = NULL, source_raw = NULL WHERE id = $1`,
            [raceB.id],
          );
        });
        await erasePidStartedB;
        await waitForBlockedBy(observer, pidA, pidB);
        releaseSnapB();
        await snapTxB;
        await eraseTxB;

        const itemB = await readItem(runId, 6);
        expect(itemB?.priorSnapshot).toBeNull();
        expect(itemB?.priorClearReason).toBe("erased");
      });
    });

    test("concurrent seal and item insert serialize cleanly in both commit orders across two connections (observed via pg_blocking_pids)", async () => {
      const d1 = await seedDecision(
        "První rozhodnutí pro test souběhu pečeti.",
      );
      const d2 = await seedDecision(
        "Druhé rozhodnutí pro test souběhu pečeti.",
      );

      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const connA = openClient().sql;
        const connB = openClient().sql;
        const observer = openClient().sql;

        // Order A: seal UPDATE first -> concurrent INSERT blocked by pidA -> fails 23514.
        const runA = createSafeId<"caseLawRereadRun">();
        runIds.push(runA);
        await db.insert(caseLawRereadRuns).values({
          parserVersion: 1,
          id: runA,
          sourceId,
          listedCount: 1,
          sealedAt: null,
        });
        await db.insert(caseLawRereadItems).values({
          ...rereadFixtureDigests,
          runId: runA,
          seq: 1,
          decisionId: d1.id,
        });

        let pidA = 0;
        let pidB = 0;
        let releaseSealA!: () => void;
        const sealReadyA = new Promise<void>((resolve) => {
          releaseSealA = resolve;
        });
        let sealLockedA!: () => void;
        const sealStartedA = new Promise<void>((resolve) => {
          sealLockedA = resolve;
        });

        const txA = connA.begin(async (tx) => {
          const rows = await tx.unsafe<{ pid: number }[]>(
            `SELECT pg_backend_pid() AS pid`,
          );
          pidA = rows.at(0)?.pid ?? 0;
          await tx.unsafe(
            `UPDATE case_law_reread_runs SET sealed_at = now() WHERE id = $1`,
            [runA],
          );
          sealLockedA();
          await sealReadyA;
        });
        await sealStartedA;

        let insertPidReadyA!: () => void;
        const insertPidStartedA = new Promise<void>((resolve) => {
          insertPidReadyA = resolve;
        });
        const insertB = connB.begin(async (tx) => {
          const rows = await tx.unsafe<{ pid: number }[]>(
            `SELECT pg_backend_pid() AS pid`,
          );
          pidB = rows.at(0)?.pid ?? 0;
          insertPidReadyA();
          await tx.unsafe(
            `INSERT INTO case_law_reread_items (run_id, seq, decision_id, input_digest, output_digest) VALUES ($1, 2, $2, $3, $4)`,
            [
              runA,
              d2.id,
              rereadFixtureDigests.inputDigest,
              rereadFixtureDigests.outputDigest,
            ],
          );
        });
        await insertPidStartedA;
        await waitForBlockedBy(observer, pidB, pidA);
        const insertRefused = expectPgError(
          insertB,
          "23514",
          /Cannot insert items into a sealed case-law reread run/u,
        );
        releaseSealA();
        await txA;
        await insertRefused;

        // Order B: concurrent INSERT holds FOR SHARE first -> seal blocked by pidB -> fails 23514.
        const runB = createSafeId<"caseLawRereadRun">();
        runIds.push(runB);
        await db.insert(caseLawRereadRuns).values({
          parserVersion: 1,
          id: runB,
          sourceId,
          listedCount: 1,
          sealedAt: null,
        });
        await db.insert(caseLawRereadItems).values({
          ...rereadFixtureDigests,
          runId: runB,
          seq: 1,
          decisionId: d1.id,
        });

        let releaseInsertB!: () => void;
        const insertReadyB = new Promise<void>((resolve) => {
          releaseInsertB = resolve;
        });
        let insertLockedB!: () => void;
        const insertStartedB = new Promise<void>((resolve) => {
          insertLockedB = resolve;
        });

        const txB = connB.begin(async (tx) => {
          const rows = await tx.unsafe<{ pid: number }[]>(
            `SELECT pg_backend_pid() AS pid`,
          );
          pidB = rows.at(0)?.pid ?? 0;
          await tx.unsafe(
            `INSERT INTO case_law_reread_items (run_id, seq, decision_id, input_digest, output_digest) VALUES ($1, 2, $2, $3, $4)`,
            [
              runB,
              d2.id,
              rereadFixtureDigests.inputDigest,
              rereadFixtureDigests.outputDigest,
            ],
          );
          insertLockedB();
          await insertReadyB;
        });
        await insertStartedB;

        let sealPidReadyB!: () => void;
        const sealPidStartedB = new Promise<void>((resolve) => {
          sealPidReadyB = resolve;
        });
        const sealA = connA.begin(async (tx) => {
          const rows = await tx.unsafe<{ pid: number }[]>(
            `SELECT pg_backend_pid() AS pid`,
          );
          pidA = rows.at(0)?.pid ?? 0;
          sealPidReadyB();
          await tx.unsafe(
            `UPDATE case_law_reread_runs SET sealed_at = now() WHERE id = $1`,
            [runB],
          );
        });
        await sealPidStartedB;
        await waitForBlockedBy(observer, pidA, pidB);
        const sealRefused = expectPgError(
          sealA,
          "23514",
          /item count \(2\) does not match listed_count \(1\)/u,
        );
        releaseInsertB();
        await txB;
        await sealRefused;
      });
    });

    test("erasure clears kept prior state and marks both old and new standalone objects owed", async () => {
      const target = await seedDecision(
        "Původní znění rozhodnutí před opětovným přečtením.",
      );
      const neighbor = await seedDecision(
        "Sousední rozhodnutí, které nesmí být dotčeno výmazem.",
      );

      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([target.id, neighbor.id]),
          }),
      );
      runIds.push(runId);

      const newText = "Nové znění rozhodnutí po opětovném přečtení.";
      const newHash = sha256Hex(newText);
      const newKeys = corpusKeys({
        documentId: target.id,
        jurisdiction: "CZE",
        contentHash: newHash,
      });
      heldAddresses.push(newKeys.textKey, newKeys.sectionsKey, newKeys.astKey);

      await db
        .update(caseLawDecisions)
        .set({
          fulltext: newText,
          contentHash: newHash,
          textS3Key: newKeys.textKey,
          normalizedS3Key: newKeys.sectionsKey,
          astS3Key: newKeys.astKey,
        })
        .where(eq(caseLawDecisions.id, target.id));

      const expiresAt = sql`now() + interval '30 days'`;
      await markItemDoneWithPrior(
        runId,
        1,
        buildPriorState(
          target.id,
          target.keys,
          target.sourceRawS3Key,
          target.contentHash,
        ),
        expiresAt,
      );
      await markItemDoneWithPrior(
        runId,
        2,
        buildPriorState(
          neighbor.id,
          neighbor.keys,
          neighbor.sourceRawS3Key,
          neighbor.contentHash,
        ),
        expiresAt,
      );

      const deletedNewKeys: string[] = [];
      const outcome = await redactCaseLawDecision({
        reason: "takedown",
        decisionId: target.id,
        scopedDb,
        deleteCorpus: async (keys) => {
          const present = [keys.textKey, keys.sectionsKey, keys.astKey].filter(
            (key): key is string => key !== null,
          );
          deletedNewKeys.push(...present);
          return { type: "deleted", keys: present };
        },
        sweepRaw: async () => ({ type: "swept", legacy: "none" }),
      });
      expect(outcome.isOk()).toBe(true);

      const targetItem = await readItem(runId, 1);
      expect(targetItem?.priorSnapshot).toBeNull();
      expect(targetItem?.priorClearReason).toBe("erased");
      expect((await readItem(runId, 2))?.priorSnapshot).not.toBeNull();
      expect(deletedNewKeys.toSorted()).toEqual(
        [newKeys.textKey, newKeys.sectionsKey, newKeys.astKey].toSorted(),
      );

      const afterErasureDropped = await db
        .select({
          address: caseLawDroppedCopies.address,
          owedSince: caseLawDroppedCopies.owedSince,
          nextAttemptAt: caseLawDroppedCopies.nextAttemptAt,
        })
        .from(caseLawDroppedCopies)
        .where(eq(caseLawDroppedCopies.decisionId, target.id));
      expect(
        afterErasureDropped.map(({ address }) => address).toSorted(),
      ).toEqual(
        [
          target.keys.textKey,
          target.keys.sectionsKey,
          target.keys.astKey,
        ].toSorted(),
      );
      expect(
        afterErasureDropped.every(
          ({ owedSince, nextAttemptAt }) =>
            owedSince instanceof Date && nextAttemptAt instanceof Date,
        ),
      ).toBe(true);
    });

    test("withdrawal clears kept prior state right after markTextWithdrawn (before emptyRowTx) as well as on emptyRowTx", async () => {
      const canonical = await seedDecision(
        "Kanonické rozhodnutí určené ke stažení přes emptyRowTx.",
      );
      const retiredAlias = await seedDecision(
        "Alias nahrazený před stažením kanonického rozhodnutí.",
      );
      const markOnlyTarget = await seedDecision(
        "Rozhodnutí zastavené hned po prvním kroku markTextWithdrawn.",
      );
      const neighbor = await seedDecision(
        "Sousední rozhodnutí, které zůstává beze změny.",
      );

      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([
              canonical.id,
              retiredAlias.id,
              markOnlyTarget.id,
              neighbor.id,
            ]),
          }),
      );
      runIds.push(runId);

      const expiresAt = sql`now() + interval '30 days'`;
      for (const [index, entry] of [
        canonical,
        retiredAlias,
        markOnlyTarget,
        neighbor,
      ].entries()) {
        await markItemDoneWithPrior(
          runId,
          index + 1,
          buildPriorState(
            entry.id,
            entry.keys,
            entry.sourceRawS3Key,
            entry.contentHash,
          ),
          expiresAt,
        );
      }

      // Retiring retiredAlias clears its prior_state immediately via alias trigger.
      await db.insert(caseLawDecisionAliases).values({
        retiredDecisionId: retiredAlias.id,
        canonicalDecisionId: canonical.id,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
      });
      expect((await readItem(runId, 2))?.priorSnapshot).toBeNull();
      expect((await readItem(runId, 2))?.priorClearReason).toBe("retired");

      // Path 1: emptyRowTx (PARSE_YIELDED_NO_DOCUMENT) clears canonical.
      const emptyOutcome = await withdrawCaseLawDecisionDocument({
        decisionId: canonical.id,
        removal: DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT,
        reason: "stored payload yielded no document",
        scopedDb,
        sendDeletes: async () => [],
      });
      expect(emptyOutcome.isOk() && emptyOutcome.value).toEqual({
        type: "withdrawn",
      });
      expect((await readItem(runId, 1))?.priorSnapshot).toBeNull();
      expect((await readItem(runId, 1))?.priorClearReason).toBe("withdrawn");

      // Path 2: inspect immediately after the first transaction (markTextWithdrawn),
      // before emptyWithdrawnRow opens -> prior_state is ALREADY cleared.
      let clearedAfterMarkOnly = false;
      const interrupted = interruptedScopedDb(scopedDb, {
        nth: 2,
        between: async () => {
          const midItem = await readItem(runId, 3);
          clearedAfterMarkOnly =
            midItem?.priorSnapshot === null &&
            midItem.priorClearReason === "withdrawn";
        },
      });
      const markedOutcome = await withdrawCaseLawDecisionDocument({
        decisionId: markOnlyTarget.id,
        removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
        reason: "supplement erased",
        scopedDb: interrupted,
        sendDeletes: async () => [],
      });
      expect(markedOutcome.isOk() && markedOutcome.value).toEqual({
        type: "withdrawn",
      });
      expect(clearedAfterMarkOnly).toBe(true);

      // Neighbor is untouched.
      expect((await readItem(runId, 4))?.priorSnapshot).not.toBeNull();
    });

    test("decision-mark triggers succeed under FORCE RLS for both owner and stella_ingestion roles, and refuse restoring cleared prior state", async () => {
      const ownerRedacted = await seedDecision(
        "Rozhodnutí označené vlastníkem přímým SQL výmazem.",
      );
      const ingestionWithdrawn = await seedDecision(
        "Rozhodnutí označené rolí stella_ingestion přímým SQL stažením.",
      );
      const sqlRetired = await seedDecision(
        "Rozhodnutí označené jako nahrazené aliasem.",
      );
      const sqlDeleted = await seedDecision("Rozhodnutí smazané přímým SQL.");
      const live = await seedDecision(
        "Živé rozhodnutí s platnou třicetidenní lhůtou.",
      );

      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([
              ownerRedacted.id,
              ingestionWithdrawn.id,
              sqlRetired.id,
              sqlDeleted.id,
              live.id,
            ]),
          }),
      );
      runIds.push(runId);

      const futureExpiry = sql`now() + interval '29 days'`;
      for (const [index, item] of [
        ownerRedacted,
        ingestionWithdrawn,
        sqlRetired,
        sqlDeleted,
        live,
      ].entries()) {
        await markItemDoneWithPrior(
          runId,
          index + 1,
          buildPriorState(
            item.id,
            item.keys,
            item.sourceRawS3Key,
            item.contentHash,
          ),
          futureExpiry,
        );
      }

      await db.execute(
        sql`UPDATE case_law_decisions SET redacted_at = now(), fulltext = NULL, content_hash = NULL, sections = NULL, document_ast = NULL, analysis = NULL, source_raw = NULL WHERE id = ${ownerRedacted.id}`,
      );
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
        await tx.execute(
          sql`UPDATE case_law_decisions SET text_withdrawn_at = now() WHERE id = ${ingestionWithdrawn.id}`,
        );
      });
      await db.insert(caseLawDecisionAliases).values({
        retiredDecisionId: sqlRetired.id,
        canonicalDecisionId: live.id,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
      });
      await db.execute(
        sql`DELETE FROM case_law_decisions WHERE id = ${sqlDeleted.id}`,
      );

      expect((await readItem(runId, 1))?.priorClearReason).toBe("erased");
      expect((await readItem(runId, 2))?.priorClearReason).toBe("withdrawn");
      expect((await readItem(runId, 3))?.priorClearReason).toBe("retired");
      expect((await readItem(runId, 4))?.priorClearReason).toBe("missing");

      await expectPgError(
        db
          .update(caseLawRereadItems)
          .set({
            priorSnapshot: buildPriorState(
              ownerRedacted.id,
              ownerRedacted.keys,
              ownerRedacted.sourceRawS3Key,
              ownerRedacted.contentHash,
            ),
            priorTextS3Key: ownerRedacted.keys.textKey,
            priorNormalizedS3Key: ownerRedacted.keys.sectionsKey,
            priorAstS3Key: ownerRedacted.keys.astKey,
            priorExpiresAt: futureExpiry,
            priorClearedAt: null,
            priorClearReason: null,
          })
          .where(
            and(
              eq(caseLawRereadItems.runId, runId),
              eq(caseLawRereadItems.seq, 1),
            ),
          ),
        "23514",
        /Cannot store prior_state for marked case-law decision/u,
      );

      expect((await readItem(runId, 5))?.priorSnapshot).not.toBeNull();
    });

    test("background cleanup SKIP LOCKED does not block or deadlock against concurrent erasure of a decision listed in two runs", async () => {
      const shared = await seedDecision(
        "Rozhodnutí obsažené ve dvou různých bězích opětovného přečtení.",
      );
      const other = await seedDecision(
        "Samostatné expirované rozhodnutí uvolněné během souběžného výmazu.",
      );

      const { runId: run1 } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([shared.id]),
          }),
      );
      await scopedDb(async (tx) => await stopReread(tx, run1, "operator"));
      const { runId: run2 } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([shared.id, other.id]),
          }),
      );
      runIds.push(run1, run2);

      const expiredAt = sql`now() - interval '2 days'`;
      await markItemDoneWithPrior(
        run1,
        1,
        buildPriorState(
          shared.id,
          shared.keys,
          shared.sourceRawS3Key,
          shared.contentHash,
        ),
        expiredAt,
      );
      await markItemDoneWithPrior(
        run2,
        1,
        buildPriorState(
          shared.id,
          shared.keys,
          shared.sourceRawS3Key,
          shared.contentHash,
        ),
        expiredAt,
      );
      await markItemDoneWithPrior(
        run2,
        2,
        buildPriorState(
          other.id,
          other.keys,
          other.sourceRawS3Key,
          other.contentHash,
        ),
        expiredAt,
      );

      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const erasureClient = openClient();
        const cleanupClient = openClient();

        let releaseErasure!: () => void;
        const erasureHold = new Promise<void>((resolve) => {
          releaseErasure = resolve;
        });
        let erasureLocked!: () => void;
        const erasureReady = new Promise<void>((resolve) => {
          erasureLocked = resolve;
        });

        const erasureTx = erasureClient.db.transaction(async (tx) => {
          const cleared = await clearRereadPriorStateForDecisionsTx(tx, {
            decisionIds: [shared.id],
            reason: "erased",
          });
          expect(cleared).toBe(2);
          erasureLocked();
          await erasureHold;
        });
        await erasureReady;

        const cleanupResult = await clearExpiredRereadPriorStates({
          scopedDb: transactionScopedDb(cleanupClient.db),
          batchLimit: 10,
          maxBatches: 1,
        });
        expect(cleanupResult.expired).toBe(1);
        expect(cleanupResult.batches).toBe(1);

        releaseErasure();
        await erasureTx;
      });

      expect((await readItem(run1, 1))?.priorClearReason).toBe("erased");
      expect((await readItem(run2, 1))?.priorClearReason).toBe("erased");
      expect((await readItem(run2, 2))?.priorClearReason).toBe("expired");
    });

    test("expired retention sweep loops across batches, respects abort signal, and bounds overdue count at limit+1", async () => {
      const decisions = await Promise.all(
        Array.from(
          { length: 6 },
          async (_, index) =>
            await seedDecision(`Expirovaná kopie číslo ${index + 1} v dávce.`),
        ),
      );
      const live = await seedDecision("Živá kopie mimo lhůtu expirace.");

      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([
              ...decisions.map(({ id }) => id),
              live.id,
            ]),
          }),
      );
      runIds.push(runId);

      for (const [index, item] of decisions.entries()) {
        const expiresAt =
          index < 4
            ? sql`now() - interval '2 days'`
            : sql`now() - interval '1 hour'`;
        await markItemDoneWithPrior(
          runId,
          index + 1,
          buildPriorState(
            item.id,
            item.keys,
            item.sourceRawS3Key,
            item.contentHash,
          ),
          expiresAt,
        );
      }
      await markItemDoneWithPrior(
        runId,
        7,
        buildPriorState(
          live.id,
          live.keys,
          live.sourceRawS3Key,
          live.contentHash,
        ),
        sql`now() + interval '29 days'`,
      );

      const aborted = new AbortController();
      aborted.abort();
      expect(
        await clearExpiredRereadPriorStates({
          scopedDb,
          signal: aborted.signal,
          batchLimit: 2,
          maxBatches: 5,
        }),
      ).toEqual({ expired: 0, batches: 0, overdue: 0, overdueCapped: false });

      // 4 overdue exist; batchLimit=2, maxBatches=1 clears 2, leaving 2 overdue.
      // With overdueLimit=1, reports overdue=1, overdueCapped=true ("at least 1").
      const firstPass = await clearExpiredRereadPriorStates({
        scopedDb,
        batchLimit: 2,
        maxBatches: 1,
        overdueLimit: 1,
      });
      expect(firstPass).toEqual({
        expired: 2,
        batches: 1,
        overdue: 1,
        overdueCapped: true,
      });

      const secondPass = await clearExpiredRereadPriorStates({
        scopedDb,
        batchLimit: 2,
        maxBatches: 5,
        overdueLimit: 1,
      });
      expect(secondPass).toEqual({
        expired: 4,
        batches: 3,
        overdue: 0,
        overdueCapped: false,
      });

      for (const seq of [1, 2, 3, 4, 5, 6]) {
        const row = await readItem(runId, seq);
        expect(row?.priorSnapshot).toBeNull();
        expect(row?.priorClearReason).toBe("expired");
      }
      // Restoring an expired (live decision) cleared prior_state is refused by the seal guard.
      await expectPgError(
        db
          .update(caseLawRereadItems)
          .set({
            priorSnapshot: buildPriorState(
              decisions[0]!.id,
              decisions[0]!.keys,
              decisions[0]!.sourceRawS3Key,
              decisions[0]!.contentHash,
            ),
            priorTextS3Key: decisions[0]!.keys.textKey,
            priorNormalizedS3Key: decisions[0]!.keys.sectionsKey,
            priorAstS3Key: decisions[0]!.keys.astKey,
            priorExpiresAt: sql`now() + interval '30 days'`,
            priorClearedAt: null,
            priorClearReason: null,
          })
          .where(
            and(
              eq(caseLawRereadItems.runId, runId),
              eq(caseLawRereadItems.seq, 1),
            ),
          ),
        "23514",
        /Cannot restore or alter a cleared prior_state/u,
      );
      expect((await readItem(runId, 7))?.priorSnapshot).not.toBeNull();
    });

    test("clearRereadPriorStateForDecisionsTx panics and rolls back when the last allowed round is still full", async () => {
      const decision = await seedDecision(
        "Rozhodnutí pro test překročení limitu kol.",
      );
      const { runId: runA } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([decision.id]),
          }),
      );
      await scopedDb(async (tx) => await stopReread(tx, runA, "operator"));
      const { runId: runB } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([decision.id]),
          }),
      );
      runIds.push(runA, runB);
      const snap = buildPriorState(
        decision.id,
        decision.keys,
        decision.sourceRawS3Key,
        decision.contentHash,
      );
      await markItemDoneWithPrior(
        runA,
        1,
        snap,
        sql`now() + interval '30 days'`,
      );
      await markItemDoneWithPrior(
        runB,
        1,
        snap,
        sql`now() + interval '30 days'`,
      );

      const clearFailure = await rejectionOf(
        scopedDb(
          async (tx) =>
            await clearRereadPriorStateForDecisionsTx(tx, {
              decisionIds: [decision.id],
              reason: "withdrawn",
              batchLimit: 1,
              maxRounds: 1,
            }),
        ),
      );
      expect(String(clearFailure)).toMatch(/exceeded/u);

      // The caller's transaction rolled back, so neither snapshot was cleared.
      expect((await readItem(runA, 1))?.priorSnapshot).not.toBeNull();
      expect((await readItem(runB, 1))?.priorSnapshot).not.toBeNull();
    });

    test("clearExpiredRereadPriorStates refuses maxBatches above the hard pass cap", async () => {
      const capFailure = await rejectionOf(
        clearExpiredRereadPriorStates({
          scopedDb,
          maxBatches: 11,
        }),
      );
      expect(String(capFailure)).toMatch(/maxBatches/u);
    });
  });
}
