import { panic } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import {
  createPlNsaCrawler,
  plNsaAdapter,
} from "@stll/case-law-adapters/pl-nsa";
import {
  localFileShardSource,
  PL_NSA_SNAPSHOT,
} from "@stll/case-law-adapters/pl-nsa-dataset";
import {
  plUokikAdapter,
  readPlUokikView,
} from "@stll/case-law-adapters/pl-uokik";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { listingIdentityKey } from "@stll/case-law-ingestion-core/ingestion-types";
import type { SourceReconciliation } from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";
import { DAY_IN_MS, Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCompletenessCensus,
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawReconciliationItems,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
} from "@/api/db/schema";
import {
  RECONCILIATION_INGEST_BUDGET_MS,
  RECONCILIATION_UNIT_SETTLE_MS,
  type ReconciliationWorkUnitOptions,
  runReconciliationWorkUnit,
} from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { createSafeId } from "@/api/lib/branded-types";
import { readCompletenessCensusQuery } from "@/api/lib/case-law/completeness-census";
import { recordCompletenessCensus } from "@/api/lib/case-law/completeness-census-writer";
import {
  latestClosedPublicationMonth,
  publicationMonthKey,
  publicationRecheckKey,
} from "@/api/lib/case-law/publication-ranges";
import { toUtcDateString } from "@/api/lib/dates";
import {
  acquireCaseLawSourceIngestionLease,
  withRenewingCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  closeLegacyAnnualItems,
  countTerminalReconciliationItemsBySlice,
  pruneUnlistedReconciliationItems,
  refreshTrackedReconciliationItems,
  resolveReconciliationItem,
} from "@/api/lib/legal-search/reconciliation-store";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const LEGACY_TERMINAL_ATTEMPTS = 6;
const PUBLICATION_TEST_NOW = new Date("2026-02-02T12:00:00Z");

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const oldPayload = (id: string) => ({
  documentId: id,
  documentUrl: `https://www.ris.bka.gv.at/Dokumente/Justiz/U1-${id}.xml`,
});
const correctedPayload = (id: string) => ({
  documentId: id,
  documentUrl: `https://www.ris.bka.gv.at/Dokumente/Justiz/U2-${id}.xml`,
});
type Fixture = {
  db: GatedTestDb;
  scopedDb: ScopedDb;
  sourceId: ReturnType<typeof createSafeId<"caseLawSource">>;
  now: Date;
  slice: string;
  seed: (
    id: string,
    status: "parked" | "terminal",
    payload?: unknown,
  ) => Promise<void>;
  row: (
    id: string,
  ) => Promise<typeof caseLawReconciliationItems.$inferSelect | undefined>;
  walk: (
    reconciliation: SourceReconciliation,
    options?: {
      adapterKey?: string;
      budget?: number;
      scopedDb?: ScopedDb;
      waitForTurnTimer?: ReconciliationWorkUnitOptions["waitForTurnTimer"];
    },
  ) => ReturnType<typeof runReconciliationWorkUnit>;
  stale: () => Promise<void>;
};
const withFixture = async (
  work: (fixture: Fixture) => Promise<void>,
  requestedSlice?: string,
  requestedNow?: Date,
) => {
  const databaseUrl =
    process.env["DATABASE_URL"] ??
    panic(
      "DATABASE_URL required for PostgreSQL reconciliation revision regression",
    );
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient({ max: 1 });
    const schema = `listing_revision_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    await db.execute(sql`CREATE SCHEMA ${sql.identifier(schema)}`);
    try {
      for (const table of [
        "case_law_sources",
        "case_law_coverage_slices",
        "case_law_completeness_census",
        "case_law_reconciliation_items",
        "case_law_decisions",
        "case_law_decision_supplements",
      ]) {
        // db-await-in-loop: clone migrated declarations before isolating the fixture's search path.
        await db.execute(
          sql`CREATE TABLE ${sql.identifier(schema)}.${sql.identifier(table)} (LIKE public.${sql.identifier(table)} INCLUDING ALL)`,
        );
      }
      await db.execute(
        sql`SET search_path TO ${sql.identifier(schema)}, public`,
      );
      const payloadHashColumn =
        await db.execute(sql`SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema} AND table_name = 'case_law_reconciliation_items'
          AND column_name = ${caseLawReconciliationItems.payloadHash.name}`);
      if (payloadHashColumn.length === 0) {
        // This migration's ALTER targets an unqualified name; search_path above owns it.
        const migration = await Bun.file(
          new URL(
            "../../../../drizzle/20261003123500_reconciliation_listing_revision/migration.sql",
            import.meta.url,
          ),
        ).text();
        await db.transaction(async (tx) => {
          for (const statement of migration.split("--> statement-breakpoint")) {
            if (statement.trim().length > 0) {
              // db-await-in-loop: exact new migration touches only the isolated cloned relation.
              await tx.execute(sql.raw(statement));
            }
          }
        });
      }
      const revivalCountColumn =
        await db.execute(sql`SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema} AND table_name = 'case_law_reconciliation_items'
          AND column_name = ${caseLawReconciliationItems.revivalCount.name}`);
      if (revivalCountColumn.length === 0) {
        await db.execute(sql`ALTER TABLE case_law_reconciliation_items
          ADD COLUMN revival_count integer NOT NULL DEFAULT 0
          CHECK (revival_count >= 0 AND revival_count <= 2)`);
      }
      const scopedDb: ScopedDb = async (callback) =>
        await db.transaction(async (tx) => await callback(testTransaction(tx)));
      const sourceId = createSafeId<"caseLawSource">();
      const adapterKey = `listing-revision-${sourceId}`;
      const now = requestedNow ?? new Date();
      const slice = requestedSlice ?? toUtcDateString(now);
      await db
        .insert(caseLawSources)
        .values({ id: sourceId, adapterKey, name: "Listing revision fixture" });
      await db.insert(caseLawCoverageSlices).values({
        id: createSafeId<"caseLawCoverageSlice">(),
        sourceId,
        slice,
        reported: 0,
        collected: 0,
        checkedAt: new Date(now.getTime() - 2 * DAY_IN_MS),
      });
      const key = (id: string) =>
        listingIdentityKey({ type: "document", sourceDocumentId: id }) ??
        panic("Fixture identity must be keyable");
      await work({
        db,
        scopedDb,
        sourceId,
        now,
        slice,
        seed: async (id, status, payload = oldPayload(id)) => {
          await db.insert(caseLawReconciliationItems).values({
            id: createSafeId<"caseLawReconciliationItem">(),
            sourceId,
            slice,
            identityKey: key(id),
            payload,
            status,
            attempts: status === "terminal" ? LEGACY_TERMINAL_ATTEMPTS : 2,
            nextAttemptAt:
              status === "terminal"
                ? null
                : new Date(now.getTime() + DAY_IN_MS),
            lastAttemptAt: new Date(now.getTime() - DAY_IN_MS),
            lastError: "The old listing detail was unavailable",
          });
        },
        row: async (id) =>
          (
            await db
              .select()
              .from(caseLawReconciliationItems)
              .where(
                and(
                  eq(caseLawReconciliationItems.sourceId, sourceId),
                  eq(caseLawReconciliationItems.identityKey, key(id)),
                ),
              )
          ).at(0),
        stale: async () => {
          await db
            .update(caseLawCoverageSlices)
            .set({ checkedAt: new Date(now.getTime() - 2 * DAY_IN_MS) })
            .where(eq(caseLawCoverageSlices.sourceId, sourceId));
        },
        walk: async (reconciliation, options = {}) =>
          await runReconciliationWorkUnit({
            publisherGate: getPublisherRequestGate(),
            adapterKey: options.adapterKey ?? adapterKey,
            sourceId,
            reconciliation,
            reparseStoredRaw: undefined,
            scopedDb: options.scopedDb ?? scopedDb,
            now: () => now,
            fetchDelayMs: 0,
            sleep: async () => {},
            sliceRetries: new Map(),
            sliceIngestBudget: options.budget ?? 1,
            waitForTurnTimer: options.waitForTurnTimer,
          }),
      });
    } finally {
      await db.execute(sql`SET search_path TO public`);
      await db.execute(sql`DROP SCHEMA ${sql.identifier(schema)} CASCADE`);
    }
  });
};
const withPublicationFixture = async (
  work: Parameters<typeof withFixture>[0],
) => await withFixture(work, "2024", PUBLICATION_TEST_NOW);

const publisher = (
  slice: string,
  payloads: ReturnType<typeof oldPayload>[],
  attempted: unknown[],
): SourceReconciliation => ({
  heldRequiresDetail: false,
  revisionOf: (payload) => payload,
  firstSlice: slice,
  sliceOf: toUtcDateString,
  tipWindowDays: 1,
  nextSlice: () => null,
  previousSlice: () => null,
  listSlicePage: async () => ({
    items: payloads.map((payload) => ({
      identity: { type: "document", sourceDocumentId: payload.documentId },
      payload,
    })),
    totalPages: 1,
  }),
  buildDecision: async (payload) => {
    attempted.push(payload);
    return { type: "detail-unavailable" };
  },
});

describe.skipIf(!enabled)(
  "reconciliation listing revisions on PostgreSQL",
  () => {
    test("a deadline frees the next source and fences the late settlement", async () => {
      await withFixture(
        async ({ db, now, walk, slice, sourceId, scopedDb }) => {
          const request = Promise.withResolvers<AbortSignal | undefined>();
          const latePage = Promise.withResolvers<{
            items: [];
            totalPages: 1;
            publisherCount: 0;
          }>();
          const deadline = Promise.withResolvers<undefined>();
          let deadlineReached = false;
          const finishedLate = Promise.withResolvers<undefined>();
          // The deadline outlasts every individual phase's progress window.
          // Fire it explicitly so the test need not wait for real elapsed time.
          const waitForTurnTimer: NonNullable<
            ReconciliationWorkUnitOptions["waitForTurnTimer"]
          > = async (ms, signal) => {
            if (deadlineReached) {
              return;
            }
            const stopped = Promise.withResolvers<undefined>();
            const onAbort = () => stopped.resolve(undefined);
            signal.addEventListener("abort", onAbort, { once: true });
            try {
              if (ms > RECONCILIATION_INGEST_BUDGET_MS) {
                await Promise.race([deadline.promise, stopped.promise]);
              } else {
                await stopped.promise;
              }
            } finally {
              signal.removeEventListener("abort", onAbort);
            }
          };
          const initial = await db.select().from(caseLawCoverageSlices);
          const clock = spyOn(Temporal.Now, "instant").mockImplementation(() =>
            Temporal.Instant.fromEpochMilliseconds(now.getTime()),
          );
          const stalled = walk(
            {
              ...publisher(slice, [], []),
              wholeSource: {
                slice,
                ingestBudget: 1,
                listingPageLimit: 1,
                dailyDocumentRequests: 1,
                documentRequestsOf: () => 0,
              },
              listSlicePage: async ({ signal }) => {
                request.resolve(signal);
                const page = await latePage.promise;
                finishedLate.resolve(undefined);
                return page;
              },
            },
            { adapterKey: ADAPTER_KEYS.CZ_NS, waitForTurnTimer },
          );
          const requestSignal = await request.promise.finally(() =>
            clock.mockRestore(),
          );
          const lease = (await db.select().from(caseLawSources)).at(0);
          expect(lease?.ingestionLeaseToken).not.toBeNull();
          expect(lease?.ingestionLeaseExpiresAt).toEqual(
            new Date(
              now.getTime() +
                RECONCILIATION_INGEST_BUDGET_MS +
                RECONCILIATION_UNIT_SETTLE_MS,
            ),
          );
          deadlineReached = true;
          deadline.resolve(undefined);
          expect(await stalled).toMatchObject({
            type: "aborted",
            cause: { type: "turn-deadline", phase: "listing", sourceId, slice },
          });
          expect(requestSignal?.aborted).toBe(true);

          await withFixture(async (next) => {
            expect(next.sourceId).not.toBe(sourceId);
            expect(
              await next.walk(publisher(next.slice, [], []), {
                adapterKey: ADAPTER_KEYS.CZ_NSS,
              }),
            ).toMatchObject({
              type: "worked",
              summary: { slice: next.slice },
            });
          });

          const replacement = await acquireCaseLawSourceIngestionLease({
            scopedDb,
            sourceId,
          });
          expect(replacement?.leaseToken).not.toBe(lease?.ingestionLeaseToken);
          expect(replacement).not.toBeNull();
          try {
            latePage.resolve({ items: [], totalPages: 1, publisherCount: 0 });
            await finishedLate.promise;
            await new Promise<undefined>((resolve) => {
              setImmediate(() => resolve(undefined));
            });
            expect(await db.select().from(caseLawCoverageSlices)).toEqual(
              initial,
            );
            expect(await db.select().from(caseLawCompletenessCensus)).toEqual(
              [],
            );
          } finally {
            await replacement?.release();
          }
        },
      );
    });

    test("a transaction paused after taking the fence rolls back its late write", async () => {
      await withFixture(async ({ db, scopedDb, sourceId }) => {
        const controller = new AbortController();
        const insideFence = Promise.withResolvers<undefined>();
        const resume = Promise.withResolvers<undefined>();
        const refused = Promise.withResolvers<unknown>();
        const initial = await db.select().from(caseLawCoverageSlices);
        const turn = withRenewingCaseLawSourceIngestionLease(
          {
            scopedDb,
            sourceId,
            signal: undefined,
            waitForTimer: undefined,
            turn: {
              signal: controller.signal,
              assertTime: () => controller.signal.throwIfAborted(),
            },
          },
          async ({ lease }) => {
            const write = lease.fencedDb(async (tx) => {
              insideFence.resolve(undefined);
              await resume.promise;
              await tx
                .update(caseLawCoverageSlices)
                .set({ reported: 1 })
                .where(eq(caseLawCoverageSlices.sourceId, sourceId));
            });
            refused.resolve(await rejectionOf(write));
          },
        );
        await insideFence.promise;
        const expired = new DOMException("Test turn expired", "TimeoutError");
        controller.abort(expired);
        resume.resolve(undefined);
        expect(await refused.promise).toBe(expired);
        const outcome = await turn;
        if (outcome?.type !== "failed") {
          panic("An expired turn must fail");
        }
        expect(outcome.error).toBe(expired);
        expect(await db.select().from(caseLawCoverageSlices)).toEqual(initial);
      });
    });

    test("a subsequent publication turn retires annual items beyond its first page", async () => {
      await withPublicationFixture(
        async ({ db, scopedDb, sourceId, now, slice }) => {
          const month = latestClosedPublicationMonth(now);
          await db
            .update(caseLawSources)
            .set({
              config: { reconciliation: { publicationFirstMonth: month } },
            })
            .where(eq(caseLawSources.id, sourceId));
          await db.insert(caseLawCoverageSlices).values({
            sourceId,
            slice: publicationMonthKey(month),
            reported: 0,
            collected: 0,
            checkedAt: now,
            proofObservedAt: now,
          });
          await db.insert(caseLawReconciliationItems).values(
            Array.from({ length: 251 }, (_, index) => {
              const document = `annual-entry-${String(index)}`;
              return {
                sourceId,
                slice,
                identityKey: `document:${document}`,
                payload: oldPayload(document),
                nextAttemptAt: now,
              };
            }),
          );
          const unsettled = async () =>
            await db.$count(
              caseLawReconciliationItems,
              and(
                eq(caseLawReconciliationItems.sourceId, sourceId),
                eq(caseLawReconciliationItems.slice, slice),
              ),
            );
          const turn = async () =>
            await runReconciliationWorkUnit({
              publisherGate: getPublisherRequestGate(),
              adapterKey: ADAPTER_KEYS.CZ_US,
              sourceId,
              reconciliation: {
                ...publisher(slice, [], []),
                listSlicePage: async () =>
                  panic("Retirement-only turns do not list publication ranges"),
              },
              reparseStoredRaw: undefined,
              scopedDb,
              now: () => now,
              fetchDelayMs: 0,
              sleep: async () => {},
              sliceRetries: new Map(),
            });
          expect(await unsettled()).toBe(251);
          expect(await turn()).toMatchObject({ type: "worked" });
          expect(await unsettled()).toBe(1);
          expect(await turn()).toMatchObject({ type: "worked" });
          expect(await unsettled()).toBe(0);
          expect(await turn()).toEqual({ type: "idle" });
        },
      );
    });

    test("an annual retry closes until a verified publication range re-homes it", async () => {
      await withPublicationFixture(
        async ({ scopedDb, sourceId, now, seed, row }) => {
          const document = "legacy-annual-entry";
          const payload = oldPayload(document);
          await seed(document, "parked", payload);
          const lease = await acquireCaseLawSourceIngestionLease({
            scopedDb,
            sourceId,
          });
          if (lease === null) {
            panic("The annual retry fixture did not acquire its lease");
          }
          const owner = { sourceId, leaseToken: lease.leaseToken };
          try {
            await closeLegacyAnnualItems(scopedDb, owner);
            expect(await row(document)).toMatchObject({
              slice: "retired-annual:2024",
              status: "terminal",
              lastError: "annual-slice-retired",
              nextAttemptAt: null,
            });
            const month = publicationMonthKey("2025-01");
            await refreshTrackedReconciliationItems(scopedDb, {
              ...owner,
              now,
              listingObservedAt: now,
              revisionOf: (value) => value,
              items: [
                { identityKey: `document:${document}`, slice: month, payload },
              ],
            });
            expect(await row(document)).toEqual(
              expect.objectContaining({
                slice: month,
                status: "parked",
                lastError: null,
                nextAttemptAt: now,
                listingObservedAt: now,
                revivalCount: 0,
              }),
            );
          } finally {
            await lease.release();
          }
        },
      );
    });

    test("a leased publication turn reopens the listed terminal item beyond the retirement batch", async () => {
      await withPublicationFixture(
        async ({ db, scopedDb, sourceId, now, slice, row }) => {
          const month = latestClosedPublicationMonth(now);
          const publicationSlice = publicationMonthKey(month);
          await db
            .update(caseLawSources)
            .set({
              config: { reconciliation: { publicationFirstMonth: month } },
            })
            .where(eq(caseLawSources.id, sourceId));
          await db.insert(caseLawReconciliationItems).values(
            Array.from({ length: 251 }, (_, index) => {
              const document = `annual-terminal-${String(index)}`;
              return {
                sourceId,
                slice,
                identityKey: `document:${document}`,
                payload: oldPayload(document),
                status: RECONCILIATION_ITEM_STATUS.TERMINAL,
                attempts: LEGACY_TERMINAL_ATTEMPTS,
              };
            }),
          );
          const retirementOrder = await db
            .select({ identityKey: caseLawReconciliationItems.identityKey })
            .from(caseLawReconciliationItems)
            .where(eq(caseLawReconciliationItems.sourceId, sourceId))
            .orderBy(caseLawReconciliationItems.id)
            .limit(251);
          const outsideListing =
            retirementOrder.at(0)?.identityKey.slice("document:".length) ??
            panic("Retirement batch fixture is empty");
          const listed =
            retirementOrder.at(250)?.identityKey.slice("document:".length) ??
            panic("Retirement batch fixture has no remainder");
          const attempted: unknown[] = [];
          expect(
            await runReconciliationWorkUnit({
              publisherGate: getPublisherRequestGate(),
              adapterKey: ADAPTER_KEYS.CZ_US,
              sourceId,
              reconciliation: publisher(slice, [oldPayload(listed)], attempted),
              reparseStoredRaw: undefined,
              scopedDb,
              now: () => now,
              fetchDelayMs: 0,
              sleep: async () => {},
              sliceRetries: new Map(),
            }),
          ).toMatchObject({ type: "worked" });
          expect(attempted).toEqual([]);
          expect(await row(listed)).toEqual(
            expect.objectContaining({
              slice: publicationSlice,
              status: "parked",
              nextAttemptAt: now,
              revivalCount: 0,
            }),
          );
          expect(await row(outsideListing)).toMatchObject({
            slice: "retired-annual:2024",
            status: "terminal",
            nextAttemptAt: null,
            lastError: "annual-slice-retired",
          });
          expect(
            await db.$count(
              caseLawReconciliationItems,
              and(
                eq(caseLawReconciliationItems.sourceId, sourceId),
                eq(caseLawReconciliationItems.slice, "retired-annual:2024"),
              ),
            ),
          ).toBe(250);
          expect(
            await countTerminalReconciliationItemsBySlice(scopedDb, {
              sourceId,
              slices: [publicationSlice],
            }),
          ).toEqual(new Map());
          expect(
            (
              await db
                .select({
                  reported: caseLawCoverageSlices.reported,
                  collected: caseLawCoverageSlices.collected,
                })
                .from(caseLawCoverageSlices)
                .where(
                  and(
                    eq(caseLawCoverageSlices.sourceId, sourceId),
                    eq(caseLawCoverageSlices.slice, publicationSlice),
                  ),
                )
                .limit(1)
            ).at(0),
          ).toEqual({ reported: 1, collected: 0 });
        },
      );
    });

    test("a publication census stops claiming completeness after an intervening incomplete recheck", async () => {
      await withPublicationFixture(async ({ db, scopedDb, sourceId, now }) => {
        const slice = publicationMonthKey(latestClosedPublicationMonth(now));
        const scope = { first: slice, last: slice, expectedSlices: 1 };
        const lease = await acquireCaseLawSourceIngestionLease({
          scopedDb,
          sourceId,
        });
        if (lease === null) {
          panic("The census fixture did not acquire its lease");
        }
        try {
          const observation = {
            adapterKey: ADAPTER_KEYS.CZ_US,
            sourceId,
            leaseToken: lease.leaseToken,
            slice,
            scope,
            identities: [],
            publisherCount: 0,
            observedAt: now,
          };
          const read = async () =>
            (
              await readCompletenessCensusQuery(db, [{ id: sourceId, scope }])
            ).get(String(sourceId));
          await recordCompletenessCensus(scopedDb, observation);
          expect((await read())?.verdict).toBe("complete");

          await db.insert(caseLawCoverageSlices).values({
            sourceId,
            slice: publicationRecheckKey(slice),
            reported: 1,
            collected: 1,
            checkedAt: new Date(now.getTime() + 1),
          });
          expect((await read())?.verdict).toBe("unmeasured");

          await recordCompletenessCensus(scopedDb, {
            ...observation,
            observedAt: new Date(now.getTime() + 2),
          });
          expect((await read())?.verdict).toBe("complete");
        } finally {
          await lease.release();
        }
      });
    });

    test("a publication proof only prunes rows last seen before it started", async () => {
      await withFixture(
        async ({ db, scopedDb, sourceId, now, slice, seed, row }) => {
          await seed("older", "parked");
          await seed("equal", "parked");
          await seed("newer", "parked");
          await seed("legacy", "parked");
          await db
            .update(caseLawReconciliationItems)
            .set({
              listingObservedAt: sql`CASE ${caseLawReconciliationItems.identityKey}
            WHEN 'document:older' THEN ${new Date(now.getTime() - 1)}::timestamptz
            WHEN 'document:equal' THEN ${now}::timestamptz
            WHEN 'document:newer' THEN ${new Date(now.getTime() + 1)}::timestamptz
            ELSE NULL END`,
            })
            .where(eq(caseLawReconciliationItems.sourceId, sourceId));
          const lease = await acquireCaseLawSourceIngestionLease({
            scopedDb,
            sourceId,
          });
          if (lease === null) {
            panic("The publication prune fixture did not acquire its lease");
          }
          try {
            expect(
              await pruneUnlistedReconciliationItems(scopedDb, {
                sourceId,
                leaseToken: lease.leaseToken,
                slice,
                listedIdentityKeys: [],
                limit: 10,
                proofObservedAt: now,
              }),
            ).toEqual({ outcome: "pruned", removed: 1 });
            expect(await row("older")).toBeUndefined();
            expect((await row("equal"))?.listingObservedAt).toEqual(now);
            expect((await row("newer"))?.listingObservedAt?.getTime()).toBe(
              now.getTime() + 1,
            );
            expect((await row("legacy"))?.listingObservedAt).toBeNull();
          } finally {
            await lease.release();
          }
        },
      );
    });

    for (const adapter of ["pl-nsa", "pl-uokik"] as const) {
      for (const status of ["parked", "terminal"] as const) {
        test(`${adapter} coordinate changes refresh retry inputs without changing the ${status} schedule`, async () => {
          await withFixture(async (fixture) => {
            const attempted: unknown[] = [];
            const fixtureFiles = new URL(
              "adapters/__fixtures__/",
              import.meta.url,
            );
            const listing = await (async () => {
              if (adapter === "pl-uokik") {
                const view = readPlUokikView(
                  await Bun.file(
                    new URL("pl-uokik-view-head.json", fixtureFiles),
                  ).json(),
                );
                const original =
                  view?.rows.at(0) ?? panic("Missing UOKiK listing fixture");
                const id =
                  original.row.unid ?? panic("Missing UOKiK fixture identity");
                return {
                  id,
                  previous: original.entry,
                  current: { ...original.entry, "@position": "2" },
                  revisionOf: plUokikAdapter.reconciliation.revisionOf,
                  buildDecision: async (payload: unknown) => {
                    attempted.push(payload);
                    return { type: "detail-unavailable" } as const;
                  },
                };
              }
              const file = Bun.file(
                new URL("pl-nsa-rows.parquet", fixtureFiles),
              );
              const crawler = createPlNsaCrawler({
                snapshot: {
                  ...PL_NSA_SNAPSHOT,
                  revision: "1".repeat(40),
                  shards: [
                    {
                      index: 0,
                      path: "data/data_0.parquet",
                      bytes: file.size,
                      sha256: "",
                      rows: 28,
                    },
                  ],
                },
                source: localFileShardSource(
                  file.name ?? panic("Missing parquet path"),
                ),
              });
              const item =
                (
                  await crawler.listSlicePage({ slice: "00", page: 0 })
                ).items.at(0) ?? panic("Missing NSA listing fixture");
              if (item.identity.type !== "document") {
                panic("NSA listing fixture must have a document identity");
              }
              const current = {
                revision: "1".repeat(40),
                shard: 0,
                row: 0,
                identity: item.identity.sourceDocumentId,
              };
              expect(item.payload).toEqual(current);
              const previous = { ...current, revision: "0".repeat(40) };
              expect(await crawler.buildDecision(previous)).toEqual({
                type: "unkeyable",
              });
              expect((await crawler.buildDecision(current)).type).toBe("built");
              return {
                id: item.identity.sourceDocumentId,
                previous,
                current,
                revisionOf: plNsaAdapter.reconciliation.revisionOf,
                buildDecision: async (payload: unknown) => {
                  attempted.push(payload);
                  const outcome = await crawler.buildDecision(payload);
                  // Keep the retry observable in the ledger after proving the current snapshot builds.
                  return outcome.type === "built"
                    ? ({ type: "detail-unavailable" } as const)
                    : outcome;
                },
              };
            })();
            expect(listing.current).not.toEqual(listing.previous);
            expect(listing.revisionOf(listing.current)).toEqual(
              listing.revisionOf(listing.previous),
            );
            await fixture.seed(listing.id, status, listing.previous);
            const reconciliation: SourceReconciliation = {
              ...publisher(fixture.slice, [], attempted),
              sliceOf: () => fixture.slice,
              revisionOf: listing.revisionOf,
              listSlicePage: async () => ({
                items: [
                  {
                    identity: {
                      type: "document",
                      sourceDocumentId: listing.id,
                    },
                    payload: listing.current,
                  },
                ],
                totalPages: 1,
              }),
              buildDecision: listing.buildDecision,
            };
            await fixture.walk({
              ...reconciliation,
              listSlicePage: async () => ({
                items: [
                  {
                    identity: {
                      type: "document",
                      sourceDocumentId: listing.id,
                    },
                    payload: listing.previous,
                  },
                ],
                totalPages: 1,
              }),
            });
            const before = await fixture.row(listing.id);
            expect(before?.payloadHash).not.toBeNull();
            await fixture.stale();
            await fixture.walk(reconciliation);
            expect(await fixture.row(listing.id)).toEqual(
              expect.objectContaining({
                payload: listing.current,
                status,
                attempts: before?.attempts,
                revivalCount: before?.revivalCount,
                nextAttemptAt: before?.nextAttemptAt,
                lastAttemptAt: before?.lastAttemptAt,
                lastError: before?.lastError,
              }),
            );
            expect(attempted).toEqual([]);
            const versionBefore = await fixture.db.execute(
              sql`SELECT xmin::text AS version FROM case_law_reconciliation_items WHERE source_id = ${fixture.sourceId}`,
            );
            await fixture.stale();
            await fixture.walk(reconciliation);
            const versionAfter = await fixture.db.execute(
              sql`SELECT xmin::text AS version FROM case_law_reconciliation_items WHERE source_id = ${fixture.sourceId}`,
            );
            expect(versionBefore).toHaveLength(1);
            expect(versionAfter).toEqual(versionBefore);
            if (status === "terminal") {
              expect(attempted).toEqual([]);
              return;
            }
            await fixture.db
              .update(caseLawReconciliationItems)
              .set({ nextAttemptAt: fixture.now })
              .where(eq(caseLawReconciliationItems.sourceId, fixture.sourceId));
            await fixture.walk(reconciliation);
            expect(attempted).toEqual([listing.current]);
            expect(await fixture.row(listing.id)).toMatchObject({
              status: RECONCILIATION_ITEM_STATUS.PARKED,
              attempts: 3,
              revivalCount: 0,
              lastError: "detail-unavailable",
            });
          }, "00");
        }, 60_000);
      }
    }
    for (const status of ["parked", "terminal"] as const) {
      test(`a completed walk reopens a corrected ${status} identity and retries U2`, async () => {
        await withFixture(async (fixture) => {
          const id = "JFT_20260901_26R00001";
          await fixture.seed(id, status);
          const attempted: unknown[] = [];
          const reconciliation = publisher(
            fixture.slice,
            [correctedPayload(id)],
            attempted,
          );
          expect(await fixture.walk(reconciliation)).toMatchObject({
            type: "worked",
            summary: { slice: fixture.slice, keyable: 1 },
          });
          const tracked = await fixture.row(id);
          expect(tracked?.payload).toEqual(correctedPayload(id));
          expect(tracked?.status).toBe(RECONCILIATION_ITEM_STATUS.PARKED);
          expect(tracked).toMatchObject({
            attempts: status === "terminal" ? LEGACY_TERMINAL_ATTEMPTS : 2,
            revivalCount: status === "terminal" ? 1 : 0,
            lastAttemptAt: null,
            lastError: null,
          });
          expect(tracked?.nextAttemptAt?.getTime()).toBe(fixture.now.getTime());
          expect(attempted).toEqual([]);
          await fixture.walk(reconciliation);
          expect(await fixture.row(id)).toMatchObject({
            status: RECONCILIATION_ITEM_STATUS.PARKED,
            attempts:
              (status === "terminal" ? LEGACY_TERMINAL_ATTEMPTS : 2) + 1,
            revivalCount: status === "terminal" ? 1 : 0,
          });
          expect(attempted).toContainEqual(correctedPayload(id));
          expect(attempted).not.toContainEqual(oldPayload(id));
        });
      }, 60_000);
      test(`identical listings preserve the ${status} disposition and retry schedule`, async () => {
        await withFixture(async (fixture) => {
          const id = "JFT_20260901_26R00002";
          await fixture.seed(id, status);
          const before = await fixture.row(id);
          const attempted: unknown[] = [];
          const reconciliation = publisher(
            fixture.slice,
            [oldPayload(id)],
            attempted,
          );
          await fixture.walk(reconciliation);
          const first = await fixture.row(id);
          const writesBefore = await fixture.db
            .execute(sql`SELECT xmin::text AS version
            FROM case_law_reconciliation_items WHERE source_id = ${fixture.sourceId}`);
          await fixture.stale();
          await fixture.walk(reconciliation);
          const writesAfter = await fixture.db
            .execute(sql`SELECT xmin::text AS version
            FROM case_law_reconciliation_items WHERE source_id = ${fixture.sourceId}`);
          expect(writesBefore).toHaveLength(1);
          expect(writesAfter).toEqual(writesBefore);
          const second = await fixture.row(id);
          for (const row of [first, second]) {
            expect(row).toEqual(
              expect.objectContaining({
                payload: before?.payload,
                status,
                attempts: before?.attempts,
                nextAttemptAt: before?.nextAttemptAt,
                lastAttemptAt: before?.lastAttemptAt,
                lastError: before?.lastError,
              }),
            );
          }
          expect(attempted).toEqual([]);
        });
      }, 60_000);
    }
    test("a correction beyond the build budget remains parked and due rather than terminal", async () => {
      await withFixture(async (fixture) => {
        const ids = ["JFT_20260901_26R00003", "JFT_20260901_26R00004"];
        for (const id of ids) {
          await fixture.seed(id, "terminal");
        }
        const attempted: unknown[] = [];
        const reconciliation = publisher(
          fixture.slice,
          ids.map(correctedPayload),
          attempted,
        );
        await fixture.walk(reconciliation, { budget: 1 });
        for (const id of ids) {
          const tracked = await fixture.row(id);
          expect(tracked?.payload).toEqual(correctedPayload(id));
          expect(tracked?.status).toBe(RECONCILIATION_ITEM_STATUS.PARKED);
          expect(tracked).toMatchObject({
            attempts: LEGACY_TERMINAL_ATTEMPTS,
            revivalCount: 1,
            lastAttemptAt: null,
            lastError: null,
          });
          expect(tracked?.nextAttemptAt?.getTime()).toBe(fixture.now.getTime());
        }
        expect(attempted).toEqual([]);
        // A retry turn attempts as many items as its budget; the rest stay due.
        for (const spent of [1, 2]) {
          await fixture.walk(reconciliation, { budget: 1 });
          const rows = await Promise.all(ids.map(fixture.row));
          const tried = rows.filter(
            (row) => row?.attempts === LEGACY_TERMINAL_ATTEMPTS + 1,
          );
          const untried = rows.filter(
            (row) => row?.attempts === LEGACY_TERMINAL_ATTEMPTS,
          );
          expect(tried).toHaveLength(spent);
          expect(untried).toHaveLength(ids.length - spent);
          for (const row of rows) {
            expect(row?.status).toBe(RECONCILIATION_ITEM_STATUS.PARKED);
          }
          for (const row of untried) {
            expect(row?.nextAttemptAt?.getTime()).toBe(fixture.now.getTime());
          }
          expect(attempted).toHaveLength(spent);
        }
      });
    }, 60_000);
    test("transient failures after a correction stay retryable without consuming terminal revivals", async () => {
      await withFixture(async (fixture) => {
        const id = "JFT_20260901_26R00006";
        await fixture.seed(id, "terminal");
        const attempted: unknown[] = [];
        for (const [index, payload] of [
          correctedPayload(id),
          oldPayload(id),
          correctedPayload(id),
          oldPayload(id),
        ].entries()) {
          await fixture.stale();
          const reconciliation = publisher(fixture.slice, [payload], attempted);
          await fixture.walk(reconciliation);
          await fixture.walk(reconciliation);
          expect(await fixture.row(id)).toMatchObject({
            status: RECONCILIATION_ITEM_STATUS.PARKED,
            attempts: LEGACY_TERMINAL_ATTEMPTS + index + 1,
            revivalCount: 1,
          });
        }
        expect(attempted).toEqual([
          correctedPayload(id),
          oldPayload(id),
          correctedPayload(id),
          oldPayload(id),
        ]);
      });
    }, 60_000);
    test("a lease lost between the engine renewal and store transaction prevents a retry write", async () => {
      await withFixture(async (fixture) => {
        const id = "JFT_20260901_26R00007";
        await fixture.seed(id, "parked");
        const attempted: unknown[] = [];
        const reconciliation = publisher(
          fixture.slice,
          [correctedPayload(id)],
          attempted,
        );
        await fixture.walk(reconciliation);
        const before = await fixture.row(id);
        let expireAfterRenewal = false;
        let expiredBeforeStore = false;
        const scopedDb: ScopedDb = async (callback) => {
          const result = await fixture.scopedDb(callback);
          if (expireAfterRenewal) {
            expireAfterRenewal = false;
            await fixture.db
              .update(caseLawSources)
              .set({ ingestionLeaseExpiresAt: new Date(0) })
              .where(eq(caseLawSources.id, fixture.sourceId));
            expiredBeforeStore = true;
          }
          return result;
        };
        const stale = await fixture.walk(
          {
            ...reconciliation,
            buildDecision: async (payload) => {
              expect(payload).toEqual(correctedPayload(id));
              // The next transaction is beforeDatabaseMark; expire only once it has succeeded.
              expireAfterRenewal = true;
              return { type: "detail-unavailable" };
            },
          },
          { scopedDb },
        );
        expect(expiredBeforeStore).toBe(true);
        expect(await fixture.row(id)).toEqual(before);
        expect(stale).toMatchObject({
          type: "aborted",
          cause: { type: "lease-lost", sourceId: fixture.sourceId },
        });
      });
    }, 60_000);
    test("a stale corrected-revision worker cannot repark an identity materialized by the next crawl owner", async () => {
      await withFixture(async (fixture) => {
        const id = "JFT_20260901_26R00005";
        await fixture.seed(id, "parked");
        const attempted: unknown[] = [];
        const reconciliation = publisher(
          fixture.slice,
          [correctedPayload(id)],
          attempted,
        );
        await fixture.walk(reconciliation);
        expect((await fixture.row(id))?.payload).toEqual(correctedPayload(id));
        const fetching = Promise.withResolvers<undefined>();
        const finishFetch = Promise.withResolvers<undefined>();
        const staleRun = fixture.walk({
          ...reconciliation,
          buildDecision: async (payload) => {
            expect(payload).toEqual(correctedPayload(id));
            fetching.resolve(undefined);
            await finishFetch.promise;
            return { type: "detail-unavailable" };
          },
        });
        await fetching.promise;
        await fixture.db
          .update(caseLawSources)
          .set({ ingestionLeaseExpiresAt: new Date(0) })
          .where(eq(caseLawSources.id, fixture.sourceId));
        const crawlLease = await acquireCaseLawSourceIngestionLease({
          scopedDb: fixture.scopedDb,
          sourceId: fixture.sourceId,
        });
        if (crawlLease === null) {
          finishFetch.resolve(undefined);
          await staleRun;
          panic("The next crawl must acquire the expired source lease");
        }
        try {
          try {
            await crawlLease.beforeDatabaseMark();
            await fixture.db.insert(caseLawDecisions).values({
              id: createSafeId<"caseLawDecision">(),
              sourceId: fixture.sourceId,
              sourceDocumentId: id,
              caseNumber: "26 R 1/26",
              country: "AUT",
              court: "Court",
              language: "de",
              fulltext: "The corrected publisher document is materialized.",
              sourceUrl: correctedPayload(id).documentUrl,
            });
            const resolved = await resolveReconciliationItem(fixture.scopedDb, {
              sourceId: fixture.sourceId,
              leaseToken: crawlLease.leaseToken,
              identityKey:
                listingIdentityKey({
                  type: "document",
                  sourceDocumentId: id,
                }) ?? panic("Missing identity key"),
              payload: correctedPayload(id),
            });
            expect(resolved.outcome).toBe("recorded");
            expect(await fixture.row(id)).toBeUndefined();
          } finally {
            finishFetch.resolve(undefined);
          }
          const stale = await staleRun;
          expect(stale).toMatchObject({
            type: "aborted",
            cause: { type: "lease-lost", sourceId: fixture.sourceId },
          });
          expect(await fixture.row(id)).toBeUndefined();
          const held = (
            await fixture.db
              .select({
                sourceUrl: caseLawDecisions.sourceUrl,
                fulltext: caseLawDecisions.fulltext,
              })
              .from(caseLawDecisions)
              .where(
                and(
                  eq(caseLawDecisions.sourceId, fixture.sourceId),
                  eq(caseLawDecisions.sourceDocumentId, id),
                ),
              )
          ).at(0);
          expect(held).toEqual({
            sourceUrl: correctedPayload(id).documentUrl,
            fulltext: "The corrected publisher document is materialized.",
          });
        } finally {
          await crawlLease.release();
        }
      });
    }, 60_000);
  },
);
