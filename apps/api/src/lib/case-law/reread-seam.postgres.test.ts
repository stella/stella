/**
 * Postgres integration tests for PR 2 v2:
 * - Migration guards and mark triggers on `prior_*_s3_key` columns (Point 1)
 * - 30-day holds via `CORPUS_OBJECT_USE_COLUMNS` / `isCorpusObjectInUseTx` for
 *   standalone objects, immediate release on erasure/withdrawal,
 *   `corpus_address_holds` recording on 30-day expiry, and two consecutive
 *   re-reads within 30 days keeping BOTH old versions held (Point B + Point 8).
 */
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import {
  caseLawDecisions,
  caseLawDroppedCopies,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
  corpusAddressHolds,
} from "@/api/db/schema";
import type { CaseLawRereadPriorState } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  clearExpiredRereadPriorStates,
  createSealedRereadRunTx,
  settleRereadItemTx,
} from "@/api/lib/case-law/reread-store";
import { isCorpusObjectInUseTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { rereadFixtureEntries } from "@/api/tests/helpers/decision-reread";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

import { stopReread } from "./reread-ledger";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law reread prior key guards and 30-day holds (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("case-law reread prior key guards and 30-day holds (postgres)", () => {
    const { db } = openGatedTestDatabase(databaseUrl);

    test("prior_*_s3_key columns hold old objects in isCorpusObjectInUseTx across two consecutive rereads within 30 days, clear on withdrawal, and record holds on expiry", async () => {
      const scopedDb = transactionScopedDb(db);
      const sourceId = createSafeId<"caseLawSource">();
      const decisionId = createSafeId<"caseLawDecision">();
      const v0Hash = sha256Hex(`reread-seam-v0-${decisionId}`);
      const v0Keys = corpusKeys({
        documentId: decisionId,
        jurisdiction: "CZE",
        contentHash: v0Hash,
      });
      const rawKey = `case-law/raw/${sourceId}/documents/${decisionId}/payloads/${v0Hash}`;

      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: "cz-ns",
        name: "Reread Seam Test Source",
        enabled: false,
      });
      await db.insert(caseLawDecisions).values({
        id: decisionId,
        sourceId,
        country: "CZE",
        language: "cs",
        court: "Nejvyšší soud",
        caseNumber: `26 Cdo ${decisionId.slice(0, 6)}/2021`,
        caseNumberType: "case-number",
        slug: `reread-seam-${decisionId}`,
        sourceUrl: `https://example.invalid/ns/${decisionId}`,
        documentUrl: `https://example.invalid/ns/${decisionId}`,
        contentHash: v0Hash,
        textS3Key: v0Keys.textKey,
        normalizedS3Key: v0Keys.sectionsKey,
        astS3Key: v0Keys.astKey,
        sourceRawS3Key: rawKey,
        corpusMirrorStatus: "settled",
      });

      const v0Snap: CaseLawRereadPriorState = {
        decisionState: JSON.stringify({ row: { contentHash: v0Hash } }),
        textS3Key: v0Keys.textKey,
        normalizedS3Key: v0Keys.sectionsKey,
        astS3Key: v0Keys.astKey,
        sourceRawS3Key: rawKey,
        parsedSourceRawS3Key: rawKey,
        contentHash: v0Hash,
        caseNumber: `26 Cdo ${decisionId.slice(0, 6)}/2021`,
        caseNumberType: "docket",
        ecli: null,
        court: "Nejvyšší soud",
        courtId: null,
        decisionDate: "2021-06-15",
        decisionType: "usnesení",
        sourceDocumentId: null,
        judge: null,
        identifiers: [],
        parserVersion: 1,
        observationOrder: "1",
        newObservationOrder: "2",
      };

      const v1Hash = sha256Hex(`v1-${decisionId}`);
      const v1Keys = corpusKeys({
        documentId: decisionId,
        jurisdiction: "CZE",
        contentHash: v1Hash,
      });
      const v1Snap: CaseLawRereadPriorState = {
        ...v0Snap,
        decisionState: JSON.stringify({ row: { contentHash: v1Hash } }),
        textS3Key: v1Keys.textKey,
        normalizedS3Key: v1Keys.sectionsKey,
        astS3Key: v1Keys.astKey,
        contentHash: v1Hash,
      };
      const v2Hash = sha256Hex(`v2-${decisionId}`);
      const v2Keys = corpusKeys({
        documentId: decisionId,
        jurisdiction: "CZE",
        contentHash: v2Hash,
      });

      const { runId: run1 } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([decisionId]),
          }),
      );
      await scopedDb(async (tx) => await stopReread(tx, run1, "operator"));
      const { runId: run2 } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion: 1,
            entries: rereadFixtureEntries([decisionId]),
          }),
      );

      try {
        await scopedDb(async (tx) => {
          await tx
            .update(caseLawDecisions)
            .set({
              contentHash: v2Hash,
              textS3Key: v2Keys.textKey,
              normalizedS3Key: v2Keys.sectionsKey,
              astS3Key: v2Keys.astKey,
            })
            .where(eq(caseLawDecisions.id, decisionId));
          // Both clocks use the same transaction timestamp. Deadlines are
          // immutable, so seed the two ages when the items first settle.
          await tx
            .update(caseLawRereadItems)
            .set({
              state: "done",
              completedAt: sql`now() - interval '30 days 1 hour'`,
              priorSnapshot: v0Snap,
              priorTextS3Key: v0Keys.textKey,
              priorNormalizedS3Key: v0Keys.sectionsKey,
              priorAstS3Key: v0Keys.astKey,
              priorExpiresAt: sql`now() - interval '1 hour'`,
            })
            .where(eq(caseLawRereadItems.runId, run1));
          await tx
            .update(caseLawRereadItems)
            .set({
              state: "done",
              completedAt: sql`now() - interval '29 days 23 hours'`,
              priorSnapshot: v1Snap,
              priorTextS3Key: v1Keys.textKey,
              priorNormalizedS3Key: v1Keys.sectionsKey,
              priorAstS3Key: v1Keys.astKey,
              priorExpiresAt: sql`now() + interval '1 hour'`,
            })
            .where(eq(caseLawRereadItems.runId, run2));
        });

        // Both v0 and v1 stay held by isCorpusObjectInUseTx while live.
        const [v0InUse, v1InUse] = await scopedDb(async (tx) => [
          await isCorpusObjectInUseTx(tx, v0Keys.textKey),
          await isCorpusObjectInUseTx(tx, v1Keys.textKey),
        ]);
        expect(v0InUse).toBe(true);
        expect(v1InUse).toBe(true);

        // Expire Run 1 only: v0 is released and recorded in corpus_address_holds,
        // while v1 remains held by Run 2.
        const sweep = await clearExpiredRereadPriorStates({
          scopedDb,
          batchLimit: 10,
          maxBatches: 2,
        });
        expect(sweep.expired).toBe(1);
        const snapshots = await db
          .select({
            runId: caseLawRereadItems.runId,
            snapshot: caseLawRereadItems.priorSnapshot,
            reason: caseLawRereadItems.priorClearReason,
          })
          .from(caseLawRereadItems)
          .where(inArray(caseLawRereadItems.runId, [run1, run2]));
        expect(snapshots).toContainEqual({
          runId: run1,
          snapshot: null,
          reason: "expired",
        });
        expect(snapshots).toContainEqual({
          runId: run2,
          snapshot: v1Snap,
          reason: null,
        });

        const [v0AfterExpiry, v1AfterExpiry] = await scopedDb(async (tx) => [
          await isCorpusObjectInUseTx(tx, v0Keys.textKey),
          await isCorpusObjectInUseTx(tx, v1Keys.textKey),
        ]);
        expect(v0AfterExpiry).toBe(false);
        expect(v1AfterExpiry).toBe(true);

        const holds = await db
          .select({ address: corpusAddressHolds.address })
          .from(corpusAddressHolds)
          .where(
            inArray(corpusAddressHolds.address, [
              v0Keys.textKey,
              v0Keys.sectionsKey,
              v0Keys.astKey,
            ]),
          );
        expect(holds.length).toBe(3);

        // Marking the decision withdrawn clears Run 2's prior_state AND all
        // three prior_*_s3_key columns atomically via the trigger.
        await db
          .update(caseLawDecisions)
          .set({ textWithdrawnAt: sql`now()` })
          .where(eq(caseLawDecisions.id, decisionId));

        const [run2Row] = await db
          .select({
            priorSnapshot: caseLawRereadItems.priorSnapshot,
            priorTextS3Key: caseLawRereadItems.priorTextS3Key,
            priorNormalizedS3Key: caseLawRereadItems.priorNormalizedS3Key,
            priorAstS3Key: caseLawRereadItems.priorAstS3Key,
            priorClearReason: caseLawRereadItems.priorClearReason,
          })
          .from(caseLawRereadItems)
          .where(
            and(
              eq(caseLawRereadItems.runId, run2),
              eq(caseLawRereadItems.seq, 1),
            ),
          );
        expect(run2Row).toEqual({
          priorSnapshot: null,
          priorTextS3Key: null,
          priorNormalizedS3Key: null,
          priorAstS3Key: null,
          priorClearReason: "withdrawn",
        });

        const v1AfterWithdraw = await scopedDb(
          async (tx) => await isCorpusObjectInUseTx(tx, v1Keys.textKey),
        );
        expect(v1AfterWithdraw).toBe(false);

        const owed = await db
          .select({
            address: caseLawDroppedCopies.address,
          })
          .from(caseLawDroppedCopies)
          .where(
            and(
              eq(caseLawDroppedCopies.decisionId, decisionId),
              sql`${caseLawDroppedCopies.owedSince} IS NOT NULL AND ${caseLawDroppedCopies.nextAttemptAt} IS NOT NULL`,
            ),
          );
        expect(owed.map(({ address }) => address).toSorted()).toEqual(
          [v1Keys.textKey, v1Keys.sectionsKey, v1Keys.astKey].toSorted(),
        );

        // Late write of prior_*_s3_key on a withdrawn decision is refused by the guard.
        await scopedDb(async (tx) => await stopReread(tx, run2, "operator"));
        const { runId: run3 } = await scopedDb(
          async (tx) =>
            await createSealedRereadRunTx(tx, {
              sourceId,
              parserVersion: 1,
              entries: rereadFixtureEntries([decisionId]),
            }),
        );
        try {
          const lateErr = await rejectionOf(
            scopedDb(
              async (tx) =>
                await settleRereadItemTx(tx, {
                  runId: run3,
                  seq: 1,
                  outcome: {
                    state: "done",
                    priorSnapshot: v1Snap,
                  },
                }),
            ),
          );
          const lateMessage =
            lateErr instanceof Error && lateErr.cause instanceof Error
              ? lateErr.cause.message
              : String(lateErr);
          expect(lateMessage).toMatch(/marked case-law decision/u);
        } finally {
          await db
            .delete(caseLawRereadRuns)
            .where(eq(caseLawRereadRuns.id, run3));
        }
      } finally {
        await db
          .delete(caseLawRereadRuns)
          .where(inArray(caseLawRereadRuns.id, [run1, run2]));
        await db
          .delete(corpusAddressHolds)
          .where(
            inArray(corpusAddressHolds.address, [
              v0Keys.textKey,
              v0Keys.sectionsKey,
              v0Keys.astKey,
            ]),
          );
        await db
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.id, decisionId));
        await db
          .delete(caseLawDroppedCopies)
          .where(eq(caseLawDroppedCopies.decisionId, decisionId));
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      }
    });
  });
}
