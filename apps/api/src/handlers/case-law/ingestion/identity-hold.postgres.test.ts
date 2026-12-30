import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { atCourtsAdapter } from "@stll/case-law-adapters/at-courts";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  crawlDecision,
  DETAIL_IDENTITY,
} from "@stll/case-law-ingestion-core/item-build-failure";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { createTestClock } from "@stll/test-kit";

import {
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawIngestionEvents,
  caseLawIngestionFailures,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { UNAVAILABLE_CYCLES_BEFORE_MARKING } from "@/api/lib/errors/read-outcome";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  controlledSourceRowFields,
  fixtureProceedingCheck,
} from "@/api/tests/helpers/controlled-source-row";
import {
  fullDecision,
  listingOf,
  postgresOnly,
} from "@/api/tests/helpers/ingestion-cycle-fixture";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

import { readAdapterFailureRunsIn } from "./adapter-park";
import { atFindokAdapter } from "./adapters/at-findok";
import { registerSharedPublisherGate } from "./adapters/publisher-request-gate";
import { SLICE_LISTING_UNFINISHED } from "./coverage-ledger";
import { runIngestionPipeline } from "./pipeline";
import { runReconciliationWorkUnit } from "./reconciliation-engine";

const clock = createTestClock();
const url = process.env["DATABASE_URL"];
if (url && process.env["STELLA_RUN_POSTGRES_TESTS"] === "true") {
  registerSharedPublisherGate();
  for (const [adapter, slice] of [
    [atCourtsAdapter, "2024-01"],
    [atFindokAdapter, "2024-bfg"],
  ] as const) {
    describe(adapter.key, () => {
      const { db } = openGatedTestDatabase(url);
      const scopedDb = transactionScopedDb(db);
      const fixture = async () => {
        const sourceId = createSafeId<"caseLawSource">();
        const adapterKey = adapter.key;
        await db.insert(caseLawSources).values({
          id: sourceId,
          adapterKey,
          name: adapterKey,
          ...controlledSourceRowFields(adapterKey),
        });
        const run = async (
          pattern: string,
          nextCursor = "next",
          offset = 0,
        ) => {
          const decisions = Array.from(pattern, (mark, index) => {
            const id = String(index + offset + 1);
            if (mark === "+") {
              return fullDecision(id);
            }
            const reason =
              mark === "?" ? DETAIL_IDENTITY.MISSING : DETAIL_IDENTITY.MISMATCH;
            return crawlDecision(
              plainTextIngestionResult({
                ...listingOf(id),
                metadata: { detailStatus: reason },
              }),
              slice,
            );
          });
          const fetch = spyOn(adapter, "fetchPage").mockImplementation(
            async () =>
              Result.ok({
                decisions,
                nextCursor,
                publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              }),
          );
          try {
            return (
              (await withCaseLawSourceIngestionLease(
                { scopedDb, sourceId },
                async (sourceLease) =>
                  await runIngestionPipeline({
                    source: sourceLease.source,
                    sourceLease,
                    scopedDb,
                    publisherGate: getPublisherRequestGate(),
                    checkPublisherProceedings:
                      fixtureProceedingCheck(adapterKey),
                    maxPages: 1,
                    corpus: postgresOnly,
                  }),
              )) ?? panic("Source lease busy")
            );
          } finally {
            fetch.mockRestore();
          }
        };
        return {
          sourceId,
          run,
          rows: async () =>
            await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, sourceId))
              .orderBy(caseLawDecisions.sourceDocumentId),
          ledger: async () =>
            await db
              .select()
              .from(caseLawIngestionFailures)
              .where(eq(caseLawIngestionFailures.sourceId, sourceId)),
          async [Symbol.asyncDispose]() {
            await db
              .delete(caseLawSources)
              .where(eq(caseLawSources.id, sourceId));
          },
        };
      };
      test("stores both neighbours immediately, resumes the hold under a new lease and owes the slice", async () => {
        await using f = await fixture();
        expect((await f.run("+-?-+")).nextCursor).toBeNull();
        expect((await f.rows()).map((row) => row.sourceDocumentId)).toEqual([
          "1",
          "5",
        ]);
        expect((await f.run("+-?-+")).nextCursor).toBeNull();
        expect(await f.ledger()).toHaveLength(0);
        expect((await f.run("+-?-+")).nextCursor).toBe("next");
        expect(
          (await f.rows()).map((row) => row.metadata?.["detailStatus"]),
        ).toEqual([
          undefined,
          "detail-identity-mismatch",
          "detail-identity-missing",
          "detail-identity-mismatch",
          undefined,
        ]);
        expect(
          (await f.ledger()).map((row) => row.caseNumber).toSorted(),
        ).toEqual(["2", "3", "4"]);
        expect(
          await db
            .select()
            .from(caseLawCoverageSlices)
            .where(eq(caseLawCoverageSlices.sourceId, f.sourceId)),
        ).toMatchObject([{ slice, walkError: SLICE_LISTING_UNFINISHED }]);
        const asked: string[] = [];
        const reconcile = async () =>
          await runReconciliationWorkUnit({
            publisherGate: getPublisherRequestGate(),
            adapterKey: adapter.key,
            sourceId: f.sourceId,
            reconciliation: {
              ...adapter.reconciliation,
              firstSlice: slice,
              sliceOf: () => slice,
              previousSlice: () => null,
              nextSlice: () => null,
              listSlicePage: async () => ({
                items: ["1", "2", "3", "4", "5"].map((sourceDocumentId) => ({
                  identity: { type: "document" as const, sourceDocumentId },
                  payload: sourceDocumentId,
                })),
                totalPages: 1,
              }),
              buildDecision: async (payload) => {
                if (typeof payload !== "string") {
                  return panic("Expected document id");
                }
                asked.push(payload);
                return { type: "detail-unavailable" };
              },
            },
            reparseStoredRaw: adapter.reparseStoredRaw,
            scopedDb,
            now: () => new Date(clock.now()),
            fetchDelayMs: 0,
            sleep: async () => {},
            sliceRetries: new Map(),
          });
        expect(await reconcile()).toMatchObject({
          type: "worked",
          summary: { scheduled: 3 },
        });
        await reconcile();
        expect(asked.toSorted()).toEqual(["2", "3", "4"]);
      });
      test("a repaired run releases without ledger entries", async () => {
        await using f = await fixture();
        expect((await f.run("---")).nextCursor).toBeNull();
        expect((await f.run("-+-")).nextCursor).toBe("next");
        expect(await f.ledger()).toHaveLength(0);
      });
      test("two isolated listings pass and preserve a held text", async () => {
        await using f = await fixture();
        await f.run("+");
        const before = await f.rows();
        expect((await f.run("-?", "end")).nextCursor).toBe("end");
        const after = await f.rows();
        expect(after).toHaveLength(2);
        expect(after.at(0)?.fulltext).toBeTruthy();
        expect(after.at(0)?.fulltext).toBe(before.at(0)?.fulltext);
      });
      for (const across of [false, true]) {
        test(
          across
            ? "a run spanning checkpoints stops"
            : "ten unproved files stop the source",
          async () => {
            await using f = await fixture();
            if (across) {
              expect((await f.run("+--")).nextCursor).toBe("next");
            }
            for (let n = 0; n <= UNAVAILABLE_CYCLES_BEFORE_MARKING; n++) {
              // db-await-in-loop: each lease reloads the committed cursor and trailing run
              const result = await f.run(
                across ? "-+" : "-".repeat(10),
                "end",
                across ? 3 : 0,
              );
              expect(result.nextCursor).toBe(across ? "next" : null);
              expect(result.stopKind).toBe("detail_identity_failure");
              expect(result.outcome).toBe("failed");
              if (n === 0) {
                const now = new Date(clock.now());
                // db-await-in-loop: mirror the runner's event for the first attempt
                await db.insert(caseLawIngestionEvents).values({
                  id: createSafeId<"caseLawIngestionEvent">(),
                  sourceId: f.sourceId,
                  status: "failed",
                  errorMessage: result.haltReason,
                  pagesProcessed: result.pagesProcessed,
                  durationMs: 1,
                  startedAt: now,
                  finishedAt: now,
                });
              }
            }
            expect(
              (
                await scopedDb(
                  async (tx) =>
                    await readAdapterFailureRunsIn(tx, [f.sourceId]),
                )
              ).get(f.sourceId)?.failedCycles,
            ).toBe(1);
            expect(await f.ledger()).toHaveLength(0);
          },
        );
      }
    });
  }
}
