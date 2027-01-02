import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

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
  type IdentityFailure,
  unverifiedListing,
} from "@stll/case-law-ingestion-core/item-build-failure";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { createTestClock } from "@stll/test-kit";

import {
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawIngestionEvents,
  caseLawIngestionFailures,
  caseLawReconciliationItems,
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
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createIngestionRoleScopedDb } from "@/api/tests/pglite-test-db";

import { readAdapterFailureRunsIn } from "./adapter-park";
import { atFindokAdapter } from "./adapters/at-findok";
import { czNsAdapter } from "./adapters/cz-ns";
import { checkAdapterHealth } from "./adapters/health-check";
import { registerSharedPublisherGate } from "./adapters/publisher-request-gate";
import { SLICE_LISTING_UNFINISHED } from "./coverage-ledger";
import { runIngestionPipeline } from "./pipeline";
import { runReconciliationWorkUnit } from "./reconciliation-engine";

const refusedListing = (
  id: string,
  reason: IdentityFailure["reason"],
  court?: string,
) => {
  const { fields, metadata } = unverifiedListing(id, reason);
  return plainTextIngestionResult({
    ...listingOf(id),
    ...fields,
    ...(court === undefined ? {} : { court }),
    metadata,
  });
};

const clock = createTestClock();
const url = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
if (!url || !enabled) {
  describe.skip("detail identity holds", () => {
    test("requires an explicitly enabled Postgres database", () => {
      expect(enabled && Boolean(url)).toBe(false);
    });
  });
} else {
  registerSharedPublisherGate();
  // Every page is built here; the fixture admits the exclusive Austrian gate.
  createTestFetch().set(
    asFetchMock(async () => panic("These pages send no request")),
  );
  for (const [odd, good, status] of [
    [10, 1, "down"],
    [2, 1, "healthy"],
    [2, 0, "down"],
  ] as const) {
    test(`health with ${odd} refused and ${good} verified`, async () => {
      const decisions = Array.from({ length: odd }, (_, i) =>
        crawlDecision(
          refusedListing(String(i), DETAIL_IDENTITY.MISSING),
          "2024-01",
        ),
      );
      if (good > 0) {
        decisions.push(fullDecision("11"));
      }
      const result = await checkAdapterHealth(
        {
          ...czNsAdapter,
          fetchPage: async () =>
            Result.ok({
              decisions,
              nextCursor: null,
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            }),
        },
        { publisherGate: getPublisherRequestGate() },
      );
      expect(result).toMatchObject({ status, decisionCount: good });
      expect(result.fields.find((f) => f.field === "caseNumber")?.present).toBe(
        good,
      );
    });
  }
  for (const [adapter, slice] of [
    [atBvwgAdapter, "2024-01"],
    [atCourtsAdapter, "2024-01"],
    [atFindokAdapter, "2024-bfg"],
  ] as const) {
    describe(adapter.key, () => {
      const { db } = openGatedTestDatabase(url);
      const scopedDb = createIngestionRoleScopedDb(db);
      const fixture = async ({
        config,
        hold,
      }: { config?: Record<string, unknown>; hold?: string } = {}) => {
        const requests: string[] = [];
        const adapterKey = adapter.key;
        const controls = controlledSourceRowFields(adapterKey);
        const prior = (
          await db
            .select()
            .from(caseLawSources)
            .where(eq(caseLawSources.adapterKey, adapterKey))
            .limit(1)
        ).at(0);
        const sourceId = prior?.id ?? createSafeId<"caseLawSource">();
        if (prior === undefined) {
          await db.insert(caseLawSources).values({
            id: sourceId,
            adapterKey,
            name: adapterKey,
            ...controls,
            config: {
              ...controls.config,
              ...config,
            },
          });
        } else {
          await db
            .update(caseLawSources)
            .set({
              name: adapterKey,
              enabled: true,
              syncCursor: null,
              lastSyncAt: null,
              lastCompleteListingAt: null,
              observationOrder: sql`${caseLawSources.observationOrder} + 1`,
              checkpointObservationOrder: sql`${caseLawSources.observationOrder} + 1`,
              ingestionLeaseToken: null,
              ingestionLeaseExpiresAt: null,
              ingestionLeaseReconciliation: null,
              ingestionLeasePurpose: "ingestion",
              ...controls,
              config: {
                ...controls.config,
                ...config,
              },
            })
            .where(eq(caseLawSources.id, sourceId));
        }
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
                  return crawlDecision(refusedListing(id, reason), slice);
                });
          const fetch = spyOn(adapter, "fetchPage").mockImplementation(
            async () => {
              for (const decision of decisions) {
                requests.push(decision.sourceDocumentId ?? panic("Missing id"));
              }
              return Result.ok({
                ...(hold !== undefined && offset === 0
                  ? {
                      unreadItemsHoldCursor: hold,
                      orderedDocumentHold: {
                        listing: listingOf("7"),
                        state: {
                          documentId: "7",
                          marker: {
                            type: "document-held",
                            scope: "document",
                            stopKind: "source_unreachable",
                            consecutiveCycles: 1,
                            reason: "Archive unavailable",
                          },
                        },
                      },
                    }
                  : {}),
                decisions,
                nextCursor,
                publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              });
            },
          );
          // No publisher pacing between synthetic pages under separate leases.
          const interval = adapter.minRequestIntervalMs;
          try {
            adapter.minRequestIntervalMs = 0;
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
            adapter.minRequestIntervalMs = interval;
            fetch.mockRestore();
          }
        };
        return {
          sourceId,
          run,
          requests,
          async bounded(
            pattern: string | IngestionResult[],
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
              const retry = await run(pattern, next, offset);
              expect(retry.nextCursor).toBe(cursor);
              expect(retry.stopKind).toBe("adapter_error");
            }
            const settled = await run(pattern, next, offset);
            expect(settled.nextCursor).toBe(next);
            expect(settled.stopKind).not.toBe("detail_identity_failure");
            return settled;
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
            if (prior === undefined) {
              await db
                .delete(caseLawSources)
                .where(eq(caseLawSources.id, sourceId));
              return;
            }
            await db
              .delete(caseLawCoverageSlices)
              .where(eq(caseLawCoverageSlices.sourceId, sourceId));
            await db
              .delete(caseLawReconciliationItems)
              .where(eq(caseLawReconciliationItems.sourceId, sourceId));
            await db
              .delete(caseLawIngestionFailures)
              .where(eq(caseLawIngestionFailures.sourceId, sourceId));
            await db
              .delete(caseLawIngestionEvents)
              .where(eq(caseLawIngestionEvents.sourceId, sourceId));
            await db
              .delete(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, sourceId));
            await db
              .update(caseLawSources)
              .set({
                name: prior.name,
                enabled: prior.enabled,
                syncCursor: prior.syncCursor,
                lastSyncAt: prior.lastSyncAt,
                lastCompleteListingAt: prior.lastCompleteListingAt,
                observationOrder: sql`${caseLawSources.observationOrder} + 1`,
                checkpointObservationOrder: sql`${caseLawSources.observationOrder} + 1`,
                ingestionLeaseToken: prior.ingestionLeaseToken,
                ingestionLeaseExpiresAt: prior.ingestionLeaseExpiresAt,
                ingestionLeaseReconciliation:
                  prior.ingestionLeaseReconciliation,
                ingestionLeasePurpose: prior.ingestionLeasePurpose,
                config: prior.config,
                descriptor: prior.descriptor,
              })
              .where(eq(caseLawSources.id, sourceId));
          },
        };
      };
      test("a listing storage always rejects leaves the ledger and the debt, not a held source", async () => {
        await using f = await fixture();
        const refused = [
          crawlDecision(
            refusedListing("1", DETAIL_IDENTITY.MISMATCH, "c".repeat(513)),
            slice,
          ),
        ];
        await f.bounded(refused, { offset: 0, cursor: null, next: "next" });
        expect(await f.rows()).toEqual([]);
        expect((await f.ledger()).length).toBeGreaterThan(0);
        const debt = await db
          .select()
          .from(caseLawCoverageSlices)
          .where(eq(caseLawCoverageSlices.sourceId, f.sourceId));
        expect(debt.map(({ slice: owed }) => owed)).toContain(slice);
      });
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
                return { type: "built", decision: fullDecision(payload) };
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
        expect((await f.rows()).map((row) => row.fulltext)).toEqual(
          ["1", "2", "3", "4", "5"].map(
            (id) => fullDecision(id).fulltext ?? panic("Missing text"),
          ),
        );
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
      test("twelve visits to the same last page each settle within the bound", async () => {
        await using f = await fixture();
        for (let visit = 0; visit < 12; visit++) {
          // db-await-in-loop: each visit starts after the previous checkpoint
          await f.bounded("-?", {
            offset: 0,
            cursor: visit === 0 ? null : "tip",
            next: "verify",
          });
          // db-await-in-loop: the verification page returns to the same tip
          expect((await f.run("", "tip")).nextCursor).toBe("tip");
        }
        expect(f.requests).toEqual(
          Array.from({ length: 12 * UNAVAILABLE_CYCLES_BEFORE_MARKING }, () => [
            "1",
            "2",
          ]).flat(),
        );
        expect(await f.rows()).toHaveLength(2);
        expect(await f.ledger()).toHaveLength(2);
      });
      test("six before an ordered hold and four after settle independently", async () => {
        await using f = await fixture({ hold: "held" });
        const held = await f.bounded("------", {
          offset: 0,
          cursor: null,
          next: "held",
        });
        expect(held.stopKind).toBe("source_unreachable");
        await f.bounded("----", { offset: 6, cursor: "held", next: "end" });
        expect(await f.rows()).toHaveLength(10);
        expect(await f.ledger()).toHaveLength(10);
      });
      test("ten across three pages pass after bounded retries", async () => {
        await using f = await fixture();
        await f.bounded("---", { offset: 0, cursor: null, next: "second" });
        await f.bounded("----", { offset: 3, cursor: "second", next: "third" });
        await f.bounded("---", { offset: 7, cursor: "third", next: "end" });
        expect(await f.rows()).toHaveLength(10);
        expect(await f.ledger()).toHaveLength(10);
      });
      test("stored identity counts have no effect", async () => {
        await using f = await fixture({
          config: { detailIdentityTail: "invalid" },
        });
        await f.bounded("--", { offset: 0, cursor: null, next: "end" });
      });
      test("ten unproved files stop the source and preserve stored texts", async () => {
        await using f = await fixture();
        await f.run("++++++++++");
        const before = (await f.rows()).map((row) => row.fulltext);
        expect(before).toHaveLength(10);
        for (let n = 0; n <= UNAVAILABLE_CYCLES_BEFORE_MARKING; n++) {
          // db-await-in-loop: retry the stopped page under a fresh lease
          const result = await f.run("-".repeat(10), "end");
          expect(result.nextCursor).toBe("next");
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
          // The status page reads this, not the ingestion role.
          (
            await transactionScopedDb(db)(
              async (tx) => await readAdapterFailureRunsIn(tx, [f.sourceId]),
            )
          ).get(f.sourceId)?.failedCycles,
        ).toBe(1);
        expect(await f.ledger()).toHaveLength(0);
        expect((await f.rows()).map((row) => row.fulltext)).toEqual(before);
      });
    });
  }
}
