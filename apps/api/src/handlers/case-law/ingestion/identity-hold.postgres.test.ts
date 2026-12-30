import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { AT_BVWG_SOURCE, atBvwgAdapter } from "@stll/case-law-adapters/at-bvwg";
import {
  assembleAtRisDecision,
  atCourtsAdapter,
} from "@stll/case-law-adapters/at-courts";
import {
  type IngestionResult,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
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
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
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
    [atBvwgAdapter, "2024-01"],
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
          pattern: string | IngestionResult[],
          nextCursor = "next",
          offset = 0,
        ) => {
          const decisions =
            typeof pattern !== "string"
              ? pattern
              : Array.from(pattern, (mark, index) => {
                  const id = String(index + offset + 1);
                  if (mark === "+") {
                    return fullDecision(id);
                  }
                  const reason =
                    mark === "?"
                      ? DETAIL_IDENTITY.MISSING
                      : DETAIL_IDENTITY.MISMATCH;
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
          async bounded(
            pattern: string,
            {
              offset,
              cursor,
              next,
            }: { offset: number; cursor: string | null; next: string },
          ) {
            for (
              let cycle = 1;
              cycle < UNAVAILABLE_CYCLES_BEFORE_MARKING;
              cycle++
            ) {
              // db-await-in-loop: each retry starts from the committed checkpoint
              expect((await run(pattern, next, offset)).nextCursor).toBe(
                cursor,
              );
            }
            expect((await run(pattern, next, offset)).nextCursor).toBe(next);
          },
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
      if (adapter === atBvwgAdapter) {
        test("ten reported differences store all ten texts immediately", async () => {
          await using f = await fixture();
          const documentXml = await Bun.file(
            new URL(
              "parsers/__fixtures__/at-ris-jjt-1925.xml",
              import.meta.url,
            ),
          ).text();
          const decisions = Array.from({ length: 10 }, (_, index) => {
            const id = `BVWGT_20260115_W221_234567${index}_1_00`;
            const court = "Bundesverwaltungsgericht";
            return crawlDecision(
              assembleAtRisDecision(
                AT_BVWG_SOURCE,
                {
                  Data: {
                    Metadaten: {
                      Technisch: { ID: id, Applikation: "Bvwg", Organ: court },
                      Allgemein: {
                        DokumentUrl: `https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Bvwg&Dokumentnummer=${id}`,
                      },
                      Judikatur: {
                        Dokumenttyp: "Text",
                        Geschaeftszahl: { item: `W221 234567${index}-1` },
                        Entscheidungsdatum: "2026-01-15",
                        Bvwg: { Gericht: court },
                      },
                    },
                  },
                },
                { documentXml },
              ),
              slice,
            );
          });
          for (const decision of decisions) {
            expect(decision.identityFailure).toBeUndefined();
          }
          const store = startFakeS3();
          try {
            expect((await f.run(decisions)).nextCursor).toBe("next");
          } finally {
            store.stop();
          }
          const rows = await f.rows();
          expect(rows).toHaveLength(10);
          for (const row of rows) {
            expect(row.fulltext).toBeTruthy();
          }
          expect(await f.ledger()).toHaveLength(0);
        });
        return;
      }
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
        expect((await f.run("+++")).nextCursor).toBe("next");
        expect(await f.ledger()).toHaveLength(0);
      });
      test("two listings pass after the bound and preserve a held text", async () => {
        await using f = await fixture();
        await f.run("+");
        const before = await f.rows();
        await f.bounded("-?", { offset: 0, cursor: "next", next: "end" });
        const after = await f.rows();
        expect(after).toHaveLength(2);
        expect(after.at(0)?.fulltext).toBeTruthy();
        expect(after.at(0)?.fulltext).toBe(before.at(0)?.fulltext);
      });
      test("two at the end and one at the start settle after bounded retries", async () => {
        await using f = await fixture();
        await f.bounded("+--", { offset: 0, cursor: null, next: "next" });
        await f.bounded("-+", { offset: 3, cursor: "next", next: "end" });
        expect(await f.rows()).toHaveLength(5);
        expect(await f.ledger()).toHaveLength(3);
      });
      test("nine, a verified record and nine settle without a stop", async () => {
        await using f = await fixture();
        await f.bounded("---------+---------", {
          offset: 0,
          cursor: null,
          next: "next",
        });
        expect(await f.rows()).toHaveLength(19);
        expect(await f.ledger()).toHaveLength(18);
      });
      test("retries do not multiply a committed suffix", async () => {
        await using f = await fixture();
        await f.bounded("----", { offset: 0, cursor: null, next: "next" });
        await f.bounded("-----", { offset: 4, cursor: "next", next: "end" });
        expect(await f.ledger()).toHaveLength(9);
        expect((await f.run("+", "done", 9)).nextCursor).toBe("done");
      });
      for (const across of [false, true]) {
        test(
          across
            ? "ten across three small pages stop"
            : "ten unproved files stop the source",
          async () => {
            await using f = await fixture();
            if (across) {
              await f.bounded("---", {
                offset: 0,
                cursor: null,
                next: "second",
              });
              await f.bounded("----", {
                offset: 3,
                cursor: "second",
                next: "next",
              });
            }
            for (let n = 0; n <= UNAVAILABLE_CYCLES_BEFORE_MARKING; n++) {
              // db-await-in-loop: each lease reloads the committed cursor and trailing run
              const result = await f.run(
                across ? "---+" : "-".repeat(10),
                "end",
                across ? 7 : 0,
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
            expect(await f.ledger()).toHaveLength(across ? 7 : 0);
          },
        );
      }
    });
  }
}
