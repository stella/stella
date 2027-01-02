import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  assembleAtRisDecision,
  AT_COURTS_SOURCE,
  atCourtsAdapter,
} from "@stll/case-law-adapters/at-courts";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import {
  CYCLE_OUTCOME,
  INGESTION_PAUSE_REASON,
} from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import { rootDb } from "@/api/db/root";
import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawIngestionEvents,
  caseLawSources,
} from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import { readCaseLawCoverageSourcesQuery } from "@/api/handlers/case-law/decisions/coverage";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import {
  createCachedCaseLawFreeStorageFloor,
  createCaseLawLoadGovernor,
  GIBIBYTE_BYTES,
  readCaseLawLoadDatabaseLoginPosture,
  verifyCaseLawLoadDatabaseLoginPosture,
} from "@/api/handlers/case-law/ingestion/pipeline/load-safety";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { readCaseLawFreshnessReportTx } from "@/api/lib/observability/case-law-freshness-metrics";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import { isRecord } from "@/api/lib/type-guards";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withIsolatedPostgresCluster } from "@/api/tests/isolated-postgres-cluster";

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!runPostgresTests) {
  describe.skip("case-law load login posture on real PostgreSQL", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true", () => {
      expect(runPostgresTests).toBe(false);
    });
  });
} else {
  describe("case-law load login posture on real PostgreSQL", () => {
    test("refuses the migrated table-owner login and unset expected login", async () => {
      const [current] = await rootDb.execute<{ name: string }>(
        sql`SELECT SESSION_USER::text AS name`,
      );
      const loginName = current?.name;
      expect(loginName).toBeDefined();

      const posture = await readCaseLawLoadDatabaseLoginPosture(rootDb);
      expect(posture).toBeDefined();
      expect(posture?.loginName).toBe(loginName);
      expect(posture?.ownedPolicyTables).toBeGreaterThan(0);

      expect(
        (
          await verifyCaseLawLoadDatabaseLoginPosture(rootDb, loginName)
        ).isErr(),
      ).toBe(true);
      expect(
        (
          await verifyCaseLawLoadDatabaseLoginPosture(rootDb, undefined)
        ).isErr(),
      ).toBe(true);
      expect(
        (await verifyCaseLawLoadDatabaseLoginPosture(rootDb, "")).isErr(),
      ).toBe(true);
    });

    test("allows a NOINHERIT load login through posture check, ingestionDb source lookup, and first stored decision row", async () => {
      const baseUrl = process.env["DATABASE_URL"];
      expect(baseUrl).toBeDefined();
      if (baseUrl === undefined) {
        return;
      }

      const suffix = Bun.randomUUIDv7().replaceAll("-", "").slice(0, 12);
      const noinheritRole = `load_noinherit_${suffix}`;
      const docId = `noinherit-doc-${suffix}`;
      const fakeS3 = startFakeS3();
      const originalFetchPage = czNsAdapter.fetchPage;
      const originalMinInterval = czNsAdapter.minRequestIntervalMs;

      const existingSource = await rootDb.query.caseLawSources.findFirst({
        where: { adapterKey: ADAPTER_KEYS.CZ_NS },
      });
      const createdSourceId =
        existingSource === undefined ? createSafeId<"caseLawSource">() : null;
      const sourceId =
        existingSource?.id ??
        createdSourceId ??
        panic("expected test source id");

      if (createdSourceId !== null) {
        await rootDb.insert(caseLawSources).values(
          caseLawSourceRow({
            id: createdSourceId,
            adapterKey: ADAPTER_KEYS.CZ_NS,
            name: "NOINHERIT Real Postgres Fixture Source",
            syncCursor: null,
          }),
        );
      }

      await rootDb.execute(
        sql.raw(
          `CREATE ROLE ${noinheritRole} LOGIN NOINHERIT PASSWORD 'fixture' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`,
        ),
      );
      await rootDb.execute(
        sql.raw(
          `GRANT stella_ingestion TO ${noinheritRole} WITH INHERIT FALSE, SET TRUE, ADMIN FALSE`,
        ),
      );

      try {
        const workerUrl = new URL(baseUrl);
        workerUrl.username = noinheritRole;
        workerUrl.password = "fixture";

        await withGatedTestClients(workerUrl.href, async ({ openClient }) => {
          const { db: workerDb } = openClient({ databaseUrl: workerUrl.href });

          // 1. Login posture guard accepts the NOINHERIT load login.
          const postureVerdict = await verifyCaseLawLoadDatabaseLoginPosture(
            workerDb,
            noinheritRole,
          );
          expect(postureVerdict.isOk()).toBe(true);

          // 2. Direct root-pool lookup without SET ROLE stella_ingestion is denied.
          const directAttempt = await Result.tryPromise({
            try: async () =>
              await workerDb.execute(
                sql`SELECT id FROM public.case_law_sources LIMIT 1`,
              ),
            catch: (error) => error,
          });
          expect(Result.isError(directAttempt)).toBe(true);
          if (Result.isError(directAttempt)) {
            expect(getPgErrorCode(directAttempt.error)).toBe(
              PG_ERROR.INSUFFICIENT_PRIVILEGE,
            );
          }

          // 3. Lookup through ingestionDb (SET LOCAL ROLE stella_ingestion) finds the source.
          const workerIngestionDb = createIngestionDb(
            markRlsDatabase(workerDb),
          );
          const foundSource = await workerIngestionDb(
            async (tx) =>
              await tx.query.caseLawSources.findFirst({
                where: { adapterKey: ADAPTER_KEYS.CZ_NS },
              }),
          );
          expect(foundSource?.id).toBe(sourceId);

          // 4. Pipeline runs under the NOINHERIT login up to the first stored row.
          czNsAdapter.minRequestIntervalMs = 0;
          czNsAdapter.fetchPage = async () =>
            await Promise.resolve(
              Result.ok({
                decisions: [
                  plainTextIngestionResult({
                    caseNumber: "21 Cdo 1/2027",
                    sourceDocumentId: docId,
                    court: "Nejvyšší soud",
                    country: "CZE",
                    language: "cs",
                    decisionDate: "2027-01-02",
                    decisionType: "rozsudek",
                    fulltext: `Real Postgres NOINHERIT stored row fixture ${suffix}.`,
                    metadata: { fixture: suffix },
                    textFields: absentDecisionTextFields(
                      TEXT_ABSENCE_REASON.NOT_PUBLISHED,
                    ),
                    rawHash: `noinherit-hash-${suffix}`,
                    sourceRaw: `<doc>${suffix}</doc>`,
                    sourceRawContentType: "text/plain",
                    documentAst: {},
                  }),
                ],
                publisherRequest: PUBLISHER_REQUEST.ANSWERED,
                nextCursor: null,
              }),
            );

          const sourceLease =
            (await acquireCaseLawSourceIngestionLease({
              scopedDb: workerIngestionDb,
              sourceId,
            })) ?? panic("expected free source lease for NOINHERIT test");

          const governorConfig = {
            ...schedulerBackfillConfig(),
            busyWindows: [],
          };
          const clock = () => Temporal.Now.instant().epochMilliseconds;
          const readVerdict = createDatabaseLoadVerdictReader({
            db: { transaction: workerIngestionDb },
            tableName: "case_law_decisions",
            config: governorConfig,
            clock,
            warn: () => {},
          });
          const loadGovernor = createCaseLawLoadGovernor({
            readVerdict: async () => await readVerdict(),
            config: governorConfig,
            clock,
          });

          try {
            const result = await runIngestionPipeline({
              publisherGate: getPublisherRequestGate(),
              checkPublisherProceedings: undefined,
              source: sourceLease.source,
              sourceLease,
              scopedDb: workerIngestionDb,
              maxPages: 1,
              corpus: {
                mode: "off",
                transfer: {
                  layout: "objects",
                  writeObjects: refuseObjectWrites,
                },
              },
              freeStorageFloor: createCachedCaseLawFreeStorageFloor({
                minFreeBytes: 40 * GIBIBYTE_BYTES,
                readFreeStorage: async () =>
                  await Promise.resolve({
                    type: "available",
                    freeBytes: 120 * GIBIBYTE_BYTES,
                  }),
              }),
              loadGovernor,
            });
            expect(result.outcome).toBe(CYCLE_OUTCOME.COMPLETED);
            expect(result.inserted).toBe(1);

            const storedRows = await workerIngestionDb(
              async (tx) =>
                await tx
                  .select({
                    id: caseLawDecisions.id,
                    sourceDocumentId: caseLawDecisions.sourceDocumentId,
                  })
                  .from(caseLawDecisions)
                  .where(
                    and(
                      eq(caseLawDecisions.sourceId, sourceId),
                      eq(caseLawDecisions.sourceDocumentId, docId),
                    ),
                  ),
            );
            expect(storedRows).toHaveLength(1);
            expect(storedRows.at(0)?.sourceDocumentId).toBe(docId);

            await workerIngestionDb(async (tx) => {
              await tx.insert(caseLawIngestionEvents).values({
                sourceId,
                status: CYCLE_OUTCOME.COMPLETED,
                pauseReason: null,
                inserted: result.inserted,
                skipped: result.skipped,
                searchVectorFailures: result.searchVectorFailures,
                pagesProcessed: result.pagesProcessed,
                cursorBefore: null,
                cursorAfter: result.nextCursor,
                durationMs: 1,
                errorMessage: null,
                startedAt: new Date("2027-01-02T12:00:00Z"),
              });
            });
          } finally {
            await sourceLease.release();
          }
        });
      } finally {
        fakeS3.stop();
        czNsAdapter.fetchPage = originalFetchPage;
        czNsAdapter.minRequestIntervalMs = originalMinInterval;
        await rootDb
          .delete(caseLawDecisionSourceIdentities)
          .where(
            and(
              eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
              eq(caseLawDecisionSourceIdentities.sourceDocumentId, docId),
            ),
          );
        await rootDb
          .delete(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.sourceId, sourceId),
              eq(caseLawDecisions.sourceDocumentId, docId),
            ),
          );
        if (createdSourceId !== null) {
          await rootDb
            .delete(caseLawIngestionEvents)
            .where(eq(caseLawIngestionEvents.sourceId, createdSourceId));
          await rootDb
            .delete(caseLawSources)
            .where(eq(caseLawSources.id, createdSourceId));
        } else if (existingSource !== undefined) {
          await rootDb
            .update(caseLawSources)
            .set({ syncCursor: existingSource.syncCursor })
            .where(eq(caseLawSources.id, sourceId));
        }
        await rootDb.execute(sql.raw(`DROP ROLE IF EXISTS ${noinheritRole}`));
      }
    });

    test("at-courts under NOINHERIT load login stores saved originals with maxDecisions and resumes from where it stopped", async () => {
      const baseUrl = process.env["DATABASE_URL"];
      expect(baseUrl).toBeDefined();
      if (baseUrl === undefined) {
        return;
      }

      const suffix = Bun.randomUUIDv7().replaceAll("-", "").slice(0, 12);
      const noinheritRole = `load_at_noinherit_${suffix}`;
      const fakeS3 = startFakeS3();
      const originalFetchPage = atCourtsAdapter.fetchPage;
      const originalMinInterval = atCourtsAdapter.minRequestIntervalMs;

      const listingPayload: unknown = await Bun.file(
        new URL(
          "../adapters/__fixtures__/at-ris-listing-justiz.json",
          import.meta.url,
        ),
      ).json();
      const answer = isRecord(listingPayload)
        ? listingPayload["OgdSearchResult"]
        : undefined;
      const results = isRecord(answer)
        ? answer["OgdDocumentResults"]
        : undefined;
      const rawItems = isRecord(results)
        ? results["OgdDocumentReference"]
        : undefined;
      const items = (Array.isArray(rawItems) ? rawItems : []).filter(isRecord);
      expect(items.length).toBeGreaterThanOrEqual(3);
      const savedXml = await Bun.file(
        new URL(
          "../parsers/__fixtures__/at-ris-justiz-text.xml",
          import.meta.url,
        ),
      ).text();

      const stampXmlForItem = (
        xml: string,
        item: Record<string, unknown>,
      ): string => {
        const data = isRecord(item["Data"]) ? item["Data"] : undefined;
        const meta = isRecord(data?.["Metadaten"])
          ? data["Metadaten"]
          : undefined;
        const tech = isRecord(meta?.["Technisch"])
          ? meta["Technisch"]
          : undefined;
        const jud = isRecord(meta?.["Judikatur"])
          ? meta["Judikatur"]
          : undefined;
        const rawDate =
          typeof jud?.["Entscheidungsdatum"] === "string"
            ? jud["Entscheidungsdatum"]
            : undefined;
        const [year, month, day] = rawDate ? rawDate.split("-") : [];
        const gz = isRecord(jud?.["Geschaeftszahl"])
          ? jud["Geschaeftszahl"]["item"]
          : undefined;
        const docket = typeof gz === "string" ? gz : undefined;
        const organ =
          typeof tech?.["Organ"] === "string" ? tech["Organ"] : undefined;
        const ecli =
          typeof jud?.["EuropeanCaseLawIdentifier"] === "string"
            ? jud["EuropeanCaseLawIdentifier"]
            : undefined;
        return xml
          .replace(/<absatz\b[^>]*\bct="gericht"[^>]*>[^<]*<\/absatz>/u, () =>
            organ === undefined
              ? ""
              : `<absatz typ="erltext" ct="gericht" halign="j">${organ}</absatz>`,
          )
          .replace(
            /<absatz\b[^>]*\bct="entscheidungsdatum"[^>]*>[^<]*<\/absatz>/u,
            () =>
              year && month && day
                ? `<absatz typ="erltext" ct="entscheidungsdatum" halign="j">${day}.${month}.${year}</absatz>`
                : "",
          )
          .replace(/<absatz\b[^>]*\bct="gz"[^>]*>[^<]*<\/absatz>/u, () =>
            docket === undefined
              ? ""
              : `<absatz typ="erltext" ct="gz" halign="j">${docket}</absatz>`,
          )
          .replace(/<absatz\b[^>]*\bct="ecli"[^>]*>[^<]*<\/absatz>/u, () =>
            ecli === undefined
              ? ""
              : `<absatz typ="erltext" ct="ecli" halign="j">${ecli}</absatz>`,
          );
      };

      const item0 = items[0] ?? panic("expected first saved at-courts item");
      const item1 = items[1] ?? panic("expected second saved at-courts item");
      const item2 = items[2] ?? panic("expected third saved at-courts item");
      const firstDecision = assembleAtRisDecision(AT_COURTS_SOURCE, item0, {
        documentXml: savedXml,
      });
      const secondDecision = assembleAtRisDecision(AT_COURTS_SOURCE, item1, {
        documentXml: stampXmlForItem(savedXml, item1),
      });
      const thirdDecision = assembleAtRisDecision(AT_COURTS_SOURCE, item2, {
        documentXml: stampXmlForItem(savedXml, item2),
      });
      const docIds = [
        firstDecision.sourceDocumentId,
        secondDecision.sourceDocumentId,
        thirdDecision.sourceDocumentId,
      ].filter((id): id is string => id !== undefined);
      expect(docIds).toHaveLength(3);

      const risKeys = [
        ADAPTER_KEYS.AT_ASYLGH,
        ADAPTER_KEYS.AT_BKS,
        ADAPTER_KEYS.AT_BVWG,
        ADAPTER_KEYS.AT_COURTS,
        ADAPTER_KEYS.AT_LVWG,
        ADAPTER_KEYS.AT_UBAS,
        ADAPTER_KEYS.AT_UMSE,
        ADAPTER_KEYS.AT_UVS,
        ADAPTER_KEYS.AT_VERG,
        ADAPTER_KEYS.AT_VFGH,
        ADAPTER_KEYS.AT_VWGH,
      ] as const;
      const migratedAtRows = await rootDb
        .select()
        .from(caseLawSources)
        .where(
          inArray(caseLawSources.adapterKey, [
            ...risKeys,
            ADAPTER_KEYS.AT_FINDOK,
          ]),
        );
      expect(migratedAtRows).toHaveLength(11);
      expect(
        new Set(migratedAtRows.map(({ adapterKey }) => adapterKey)),
      ).toEqual(new Set(risKeys));
      for (const row of migratedAtRows) {
        const expectedKey = risKeys.find((key) => key === row.adapterKey);
        expect(expectedKey).toBeDefined();
        if (expectedKey !== undefined) {
          expect(row.name).toBe(ADAPTER_MANIFESTS[expectedKey].name);
        }
        expect(row.enabled).toBe(false);
        expect(row.syncCursor).toBeNull();
        expect(row.config).toEqual({});
        expect(row.descriptor).toEqual({
          license: "official-open-data",
          attribution: null,
          allowsRedistribution: false,
          allowsDerivedAi: false,
        });
      }

      const migratedItalianRows = await rootDb
        .select()
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.IT_CONSTITUTIONAL));
      expect(migratedItalianRows).toHaveLength(1);
      expect(migratedItalianRows.at(0)).toMatchObject({
        name: ADAPTER_MANIFESTS[ADAPTER_KEYS.IT_CONSTITUTIONAL].name,
        enabled: false,
        syncCursor: null,
        config: {},
        descriptor: {
          license: "cc-by-sa",
          attribution: "Corte costituzionale",
          allowsRedistribution: false,
          allowsDerivedAi: false,
        },
      });

      // 2c proof on migrated Postgres: switched-off, closed RIS rows do not
      // enter coverage sources or freshness stall metrics.
      const coverageRows = await rootDb.transaction(
        async (tx) =>
          await readCaseLawCoverageSourcesQuery(
            asTestRaw<CaseLawPublicReadTransaction>(tx),
            [],
          ),
      );
      expect(
        coverageRows.filter(
          ({ adapterKey }) =>
            adapterKey.startsWith("at-") ||
            adapterKey === ADAPTER_KEYS.IT_CONSTITUTIONAL,
        ),
      ).toEqual([]);
      const freshness = await rootDb.transaction(
        async (tx) => await readCaseLawFreshnessReportTx(tx),
      );
      expect(
        freshness.sourceAges.filter(({ source }) => source.startsWith("at-")),
      ).toEqual([]);

      const priorSource =
        migratedAtRows.find(
          ({ adapterKey }) => adapterKey === ADAPTER_KEYS.AT_COURTS,
        ) ?? panic("expected migrated at-courts source row");

      // Re-inserting with ON CONFLICT DO NOTHING leaves the existing row untouched.
      await rootDb
        .insert(caseLawSources)
        .values({
          id: createSafeId<"caseLawSource">(),
          adapterKey: ADAPTER_KEYS.AT_COURTS,
          name: "Should Not Overwrite",
          syncCursor: "should-not-overwrite",
          config: {},
        })
        .onConflictDoNothing({ target: caseLawSources.adapterKey });

      await rootDb.execute(
        sql.raw(
          `CREATE ROLE ${noinheritRole} LOGIN NOINHERIT PASSWORD 'fixture' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`,
        ),
      );
      await rootDb.execute(
        sql.raw(
          `GRANT stella_ingestion TO ${noinheritRole} WITH INHERIT FALSE, SET TRUE, ADMIN FALSE`,
        ),
      );

      const sourceId = priorSource.id;
      try {
        const workerUrl = new URL(baseUrl);
        workerUrl.username = noinheritRole;
        workerUrl.password = "fixture";

        await withGatedTestClients(workerUrl.href, async ({ openClient }) => {
          const { db: workerDb } = openClient({ databaseUrl: workerUrl.href });
          const workerIngestionDb = createIngestionDb(
            markRlsDatabase(workerDb),
          );

          expect(
            (
              await verifyCaseLawLoadDatabaseLoginPosture(
                workerDb,
                noinheritRole,
              )
            ).isOk(),
          ).toBe(true);

          // The NOINHERIT login may not insert into case_law_sources on either pool.
          const insertAttempt = await Result.tryPromise({
            try: async () =>
              await workerDb.insert(caseLawSources).values({
                id: createSafeId<"caseLawSource">(),
                adapterKey: ADAPTER_KEYS.AT_COURTS,
                name: ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_COURTS].name,
                syncCursor: null,
                config: {},
              }),
            catch: (error) => error,
          });
          expect(Result.isError(insertAttempt)).toBe(true);
          if (Result.isError(insertAttempt)) {
            expect(getPgErrorCode(insertAttempt.error)).toBe(
              PG_ERROR.INSUFFICIENT_PRIVILEGE,
            );
          }

          const found = await workerIngestionDb(
            async (tx) =>
              await tx.query.caseLawSources.findFirst({
                where: { adapterKey: ADAPTER_KEYS.AT_COURTS },
              }),
          );
          expect(found?.id).toBe(sourceId);
          expect(found?.name).toBe(
            ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_COURTS].name,
          );
          expect(found?.enabled).toBe(false);
          expect(found?.descriptor?.allowsRedistribution).toBe(false);

          const page2Cursor = `at-courts-page-2-${suffix}`;
          const seenCursors: (string | null)[] = [];
          atCourtsAdapter.minRequestIntervalMs = 0;
          atCourtsAdapter.fetchPage = async (cursor) => {
            seenCursors.push(cursor);
            if (cursor === null) {
              return await Promise.resolve(
                Result.ok({
                  decisions: [firstDecision, secondDecision],
                  publisherRequest: PUBLISHER_REQUEST.ANSWERED,
                  nextCursor: page2Cursor,
                }),
              );
            }
            if (cursor === page2Cursor) {
              return await Promise.resolve(
                Result.ok({
                  decisions: [thirdDecision],
                  publisherRequest: PUBLISHER_REQUEST.ANSWERED,
                  nextCursor: null,
                }),
              );
            }
            return await Promise.resolve(
              Result.ok({
                decisions: [],
                publisherRequest: PUBLISHER_REQUEST.ANSWERED,
                nextCursor: null,
              }),
            );
          };

          const runStep = async (maxDecisions: number) => {
            const sourceLease =
              (await acquireCaseLawSourceIngestionLease({
                scopedDb: workerIngestionDb,
                sourceId,
              })) ?? panic("expected free at-courts lease");
            const governorConfig = {
              ...schedulerBackfillConfig(),
              busyWindows: [],
            };
            const clock = () => Temporal.Now.instant().epochMilliseconds;
            const readVerdict = createDatabaseLoadVerdictReader({
              db: { transaction: workerIngestionDb },
              tableName: "case_law_decisions",
              config: governorConfig,
              clock,
              warn: () => {},
            });
            const loadGovernor = createCaseLawLoadGovernor({
              readVerdict: async () => await readVerdict(),
              config: governorConfig,
              clock,
            });
            try {
              return await runIngestionPipeline({
                publisherGate: getPublisherRequestGate(),
                checkPublisherProceedings: undefined,
                source: sourceLease.source,
                sourceLease,
                scopedDb: workerIngestionDb,
                maxDecisions,
                corpus: {
                  mode: "off",
                  transfer: {
                    layout: "objects",
                    writeObjects: refuseObjectWrites,
                  },
                },
                freeStorageFloor: createCachedCaseLawFreeStorageFloor({
                  minFreeBytes: 40 * GIBIBYTE_BYTES,
                  readFreeStorage: async () =>
                    await Promise.resolve({
                      type: "available",
                      freeBytes: 120 * GIBIBYTE_BYTES,
                    }),
                }),
                loadGovernor,
              });
            } finally {
              await sourceLease.release();
            }
          };

          // Start 1: stores first saved original (doc1), pauses on --max-decisions 1, holds page 1 cursor.
          const start1 = await runStep(1);
          expect(start1.outcome).toBe(CYCLE_OUTCOME.PAUSED);
          if (start1.outcome === CYCLE_OUTCOME.PAUSED) {
            expect(start1.pauseReason).toBe(
              INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
            );
          }
          expect(start1.inserted).toBe(1);
          expect(start1.nextCursor).toBeNull();

          const afterStart1 = await workerIngestionDb(
            async (tx) =>
              await tx
                .select({
                  sourceDocumentId: caseLawDecisions.sourceDocumentId,
                  caseNumber: caseLawDecisions.caseNumber,
                  country: caseLawDecisions.country,
                  sourceRedistribution: caseLawDecisions.sourceRedistribution,
                })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.sourceId, sourceId)),
          );
          expect(afterStart1).toEqual([
            {
              sourceDocumentId: firstDecision.sourceDocumentId ?? "",
              caseNumber: firstDecision.caseNumber,
              country: "AUT",
              sourceRedistribution: "withheld",
            },
          ]);

          // Start 2: resumes where start 1 stopped, skips doc1 without duplication, stores doc2, advances to page 2 cursor.
          const start2 = await runStep(1);
          expect(start2.outcome).toBe(CYCLE_OUTCOME.COMPLETED);
          expect(start2.inserted).toBe(1);
          expect(start2.skipped).toBe(1);
          expect(start2.nextCursor).toBe(page2Cursor);

          const cursorAfterStart2 = await workerIngestionDb(
            async (tx) =>
              await tx.query.caseLawSources.findFirst({
                where: { id: sourceId },
              }),
          );
          expect(cursorAfterStart2?.syncCursor).toBe(page2Cursor);

          // Start 3: resumes directly at page 2 cursor without re-fetching page 1, stores doc3, completes.
          const start3 = await runStep(1);
          expect(start3.outcome).toBe(CYCLE_OUTCOME.COMPLETED);
          expect(start3.inserted).toBe(1);
          expect(start3.skipped).toBe(0);
          expect(start3.nextCursor).toBeNull();
          expect(seenCursors).toEqual([null, null, page2Cursor]);

          const storedAfterAll = await workerIngestionDb(
            async (tx) =>
              await tx
                .select({
                  sourceDocumentId: caseLawDecisions.sourceDocumentId,
                })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.sourceId, sourceId)),
          );
          expect(storedAfterAll).toHaveLength(3);
          expect(
            new Set(
              storedAfterAll.map(({ sourceDocumentId }) => sourceDocumentId),
            ),
          ).toEqual(new Set(docIds));
        });
      } finally {
        fakeS3.stop();
        atCourtsAdapter.fetchPage = originalFetchPage;
        atCourtsAdapter.minRequestIntervalMs = originalMinInterval;
        await rootDb
          .delete(caseLawDecisionSourceIdentities)
          .where(
            and(
              eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
              inArray(caseLawDecisionSourceIdentities.sourceDocumentId, docIds),
            ),
          );
        await rootDb
          .delete(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.sourceId, sourceId),
              inArray(caseLawDecisions.sourceDocumentId, docIds),
            ),
          );
        await rootDb
          .update(caseLawSources)
          .set({
            syncCursor: priorSource.syncCursor,
            lastSyncAt: priorSource.lastSyncAt,
            observationOrder: sql`${caseLawSources.observationOrder} + 1`,
            checkpointObservationOrder: sql`${caseLawSources.observationOrder} + 1`,
          })
          .where(eq(caseLawSources.id, sourceId));
        await rootDb.execute(sql.raw(`DROP ROLE IF EXISTS ${noinheritRole}`));
      }
    });

    test("refuses extra role memberships and direct table, column, sequence, function, and schema grants on real PostgreSQL", async () => {
      const baseUrl = process.env["DATABASE_URL"];
      expect(baseUrl).toBeDefined();
      if (baseUrl === undefined) {
        return;
      }

      const suffix = Bun.randomUUIDv7().replaceAll("-", "").slice(0, 12);
      const loginRole = `load_scope_${suffix}`;
      const extraRole = `load_extra_role_${suffix}`;
      const extraSchema = `load_extra_schema_${suffix}`;
      const extraTable = `public.load_extra_tbl_${suffix}`;
      const extraSeq = `public.load_extra_seq_${suffix}`;
      const extraFn = `public.load_extra_fn_${suffix}`;

      await rootDb.execute(
        sql.raw(
          `CREATE ROLE ${loginRole} LOGIN NOINHERIT PASSWORD 'fixture' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`,
        ),
      );
      await rootDb.execute(
        sql.raw(
          `GRANT stella_ingestion TO ${loginRole} WITH INHERIT FALSE, SET TRUE, ADMIN FALSE`,
        ),
      );
      await rootDb.execute(
        sql.raw(
          `CREATE ROLE ${extraRole} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`,
        ),
      );
      await rootDb.execute(sql.raw(`CREATE SCHEMA ${extraSchema}`));
      await rootDb.execute(
        sql.raw(
          `CREATE TABLE ${extraTable} (id integer primary key, note text)`,
        ),
      );
      await rootDb.execute(sql.raw(`CREATE SEQUENCE ${extraSeq}`));
      await rootDb.execute(
        sql.raw(
          `CREATE FUNCTION ${extraFn}() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$`,
        ),
      );

      try {
        const workerUrl = new URL(baseUrl);
        workerUrl.username = loginRole;
        workerUrl.password = "fixture";

        await withGatedTestClients(workerUrl.href, async ({ openClient }) => {
          const { db: workerDb } = openClient({ databaseUrl: workerUrl.href });
          const workerIngestionDb = createIngestionDb(
            markRlsDatabase(workerDb),
          );

          // Clean ingestion-only NOINHERIT login passes (even when PUBLIC has grants).
          await rootDb.execute(
            sql.raw(`GRANT USAGE ON SCHEMA ${extraSchema} TO PUBLIC`),
          );
          await rootDb.execute(
            sql.raw(`GRANT SELECT ON TABLE ${extraTable} TO PUBLIC`),
          );
          await rootDb.execute(
            sql.raw(`GRANT SELECT (note) ON TABLE ${extraTable} TO PUBLIC`),
          );
          await rootDb.execute(
            sql.raw(`GRANT USAGE ON SEQUENCE ${extraSeq} TO PUBLIC`),
          );
          await rootDb.execute(
            sql.raw(`GRANT EXECUTE ON FUNCTION ${extraFn}() TO PUBLIC`),
          );
          expect(
            (
              await verifyCaseLawLoadDatabaseLoginPosture(workerDb, loginRole)
            ).isOk(),
          ).toBe(true);

          const cases: readonly {
            label: string;
            grant: string;
            revoke: string;
            expectedMessage: RegExp;
          }[] = [
            {
              label: "extra role (INHERIT FALSE, SET TRUE)",
              grant: `GRANT ${extraRole} TO ${loginRole} WITH INHERIT FALSE, SET TRUE`,
              revoke: `REVOKE ${extraRole} FROM ${loginRole}`,
              expectedMessage: /stella_ingestion/u,
            },
            {
              label: "extra role (INHERIT TRUE, SET FALSE)",
              grant: `GRANT ${extraRole} TO ${loginRole} WITH INHERIT TRUE, SET FALSE`,
              revoke: `REVOKE ${extraRole} FROM ${loginRole}`,
              expectedMessage: /stella_ingestion/u,
            },
            {
              label: "direct table grant",
              grant: `GRANT SELECT ON TABLE ${extraTable} TO ${loginRole}`,
              revoke: `REVOKE SELECT ON TABLE ${extraTable} FROM ${loginRole}`,
              expectedMessage: /direct.*grant/iu,
            },
            {
              label: "direct column grant",
              grant: `GRANT SELECT (id) ON TABLE ${extraTable} TO ${loginRole}`,
              revoke: `REVOKE SELECT (id) ON TABLE ${extraTable} FROM ${loginRole}`,
              expectedMessage: /direct.*grant/iu,
            },
            {
              label: "direct sequence grant",
              grant: `GRANT USAGE ON SEQUENCE ${extraSeq} TO ${loginRole}`,
              revoke: `REVOKE USAGE ON SEQUENCE ${extraSeq} FROM ${loginRole}`,
              expectedMessage: /direct.*grant/iu,
            },
            {
              label: "direct function grant",
              grant: `GRANT EXECUTE ON FUNCTION ${extraFn}() TO ${loginRole}`,
              revoke: `REVOKE EXECUTE ON FUNCTION ${extraFn}() FROM ${loginRole}`,
              expectedMessage: /direct.*grant/iu,
            },
            {
              label: "direct schema USAGE grant",
              grant: `GRANT USAGE ON SCHEMA ${extraSchema} TO ${loginRole}`,
              revoke: `REVOKE USAGE ON SCHEMA ${extraSchema} FROM ${loginRole}`,
              expectedMessage: /direct.*grant/iu,
            },
            {
              label: "direct schema CREATE grant",
              grant: `GRANT CREATE ON SCHEMA ${extraSchema} TO ${loginRole}`,
              revoke: `REVOKE CREATE ON SCHEMA ${extraSchema} FROM ${loginRole}`,
              expectedMessage: /direct.*grant/iu,
            },
          ];

          for (const check of cases) {
            await rootDb.execute(sql.raw(check.grant));
            try {
              let readOccurred = false;
              const verdict = await verifyCaseLawLoadDatabaseLoginPosture(
                workerDb,
                loginRole,
              );
              if (verdict.isOk()) {
                readOccurred = true;
                await workerIngestionDb(
                  async (tx) =>
                    await tx.query.caseLawSources.findFirst({
                      where: { adapterKey: ADAPTER_KEYS.AT_COURTS },
                    }),
                );
              }
              expect(
                verdict.isErr(),
                `expected refusal for ${check.label}`,
              ).toBe(true);
              expect(
                readOccurred,
                `expected refusal before reading for ${check.label}`,
              ).toBe(false);
              if (verdict.isErr()) {
                expect(verdict.error.message).toMatch(check.expectedMessage);
              }
            } finally {
              await rootDb.execute(sql.raw(check.revoke));
            }
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(workerDb, loginRole)
              ).isOk(),
              `expected clean login to pass after revoking ${check.label}`,
            ).toBe(true);
          }
        });
      } finally {
        await rootDb.execute(sql.raw(`DROP FUNCTION IF EXISTS ${extraFn}()`));
        await rootDb.execute(sql.raw(`DROP SEQUENCE IF EXISTS ${extraSeq}`));
        await rootDb.execute(sql.raw(`DROP TABLE IF EXISTS ${extraTable}`));
        await rootDb.execute(sql.raw(`DROP SCHEMA IF EXISTS ${extraSchema}`));
        await rootDb.execute(sql.raw(`DROP ROLE IF EXISTS ${extraRole}`));
        await rootDb.execute(sql.raw(`DROP ROLE IF EXISTS ${loginRole}`));
      }
    });

    // timeout: initializes and tears down an isolated PostgreSQL cluster for role checks.
    test("refuses policy table owners, rds_superuser, CREATEROLE, CREATEDB, BYPASSRLS, and superuser directly and by membership", async () => {
      await withIsolatedPostgresCluster(
        {
          prefix: "load-login-posture",
          database: "stella",
          user: "fixture_admin",
          password: "fixture",
        },
        async (adminUrl) => {
          await withGatedTestClients(adminUrl, async ({ openClient }) => {
            const admin = openClient().sql;
            await admin.unsafe(`
              REVOKE CREATE ON SCHEMA public FROM PUBLIC;
              CREATE ROLE stella_ingestion NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE load_worker LOGIN PASSWORD 'fixture' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              GRANT stella_ingestion TO load_worker WITH INHERIT FALSE, SET TRUE;

              CREATE ROLE rds_superuser NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE policy_table_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE role_with_createrole NOLOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE role_with_createdb NOLOGIN NOSUPERUSER CREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE role_with_bypassrls NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS NOREPLICATION;
              CREATE ROLE role_with_superuser NOLOGIN SUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;

              CREATE TABLE public.guarded_items (id integer primary key);
              ALTER TABLE public.guarded_items ENABLE ROW LEVEL SECURITY;
              ALTER TABLE public.guarded_items OWNER TO policy_table_owner;
            `);

            const workerUrl = new URL(adminUrl);
            workerUrl.username = "load_worker";
            workerUrl.password = "fixture";
            const { db: workerDb } = openClient({
              databaseUrl: workerUrl.href,
            });

            // Clean non-owner runtime login passes when expectedLogin matches,
            // including inside a transaction that has assumed stella_ingestion.
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  workerDb,
                  "load_worker",
                )
              ).isOk(),
            ).toBe(true);
            await workerDb.transaction(async (tx) => {
              await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
              expect(
                (
                  await verifyCaseLawLoadDatabaseLoginPosture(tx, "load_worker")
                ).isOk(),
              ).toBe(true);
            });

            // Unset, empty, or mismatched expectedLogin is always refused.
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(workerDb, undefined)
              ).isErr(),
            ).toBe(true);
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(workerDb, "")
              ).isErr(),
            ).toBe(true);
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  workerDb,
                  "other_login",
                )
              ).isErr(),
            ).toBe(true);

            // Direct attributes: CREATEROLE, CREATEDB, BYPASSRLS, SUPERUSER.
            for (const { grant, revoke } of [
              { grant: "CREATEROLE", revoke: "NOCREATEROLE" },
              { grant: "CREATEDB", revoke: "NOCREATEDB" },
              { grant: "BYPASSRLS", revoke: "NOBYPASSRLS" },
              { grant: "SUPERUSER", revoke: "NOSUPERUSER" },
            ]) {
              await admin.unsafe(`ALTER ROLE load_worker ${grant}`);
              expect(
                (
                  await verifyCaseLawLoadDatabaseLoginPosture(
                    workerDb,
                    "load_worker",
                  )
                ).isErr(),
              ).toBe(true);
              await admin.unsafe(`ALTER ROLE load_worker ${revoke}`);
              expect(
                (
                  await verifyCaseLawLoadDatabaseLoginPosture(
                    workerDb,
                    "load_worker",
                  )
                ).isOk(),
              ).toBe(true);
            }

            // Direct ownership of an RLS policy table.
            await admin.unsafe(
              "ALTER TABLE public.guarded_items OWNER TO load_worker",
            );
            const ownerPosture =
              await readCaseLawLoadDatabaseLoginPosture(workerDb);
            expect(ownerPosture?.ownedPolicyTables).toBe(1);
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  workerDb,
                  "load_worker",
                )
              ).isErr(),
            ).toBe(true);
            await admin.unsafe(
              "ALTER TABLE public.guarded_items OWNER TO policy_table_owner",
            );
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  workerDb,
                  "load_worker",
                )
              ).isOk(),
            ).toBe(true);

            // Membership (both INHERIT FALSE + SET TRUE and INHERIT TRUE):
            // policy table owner, rds_superuser, CREATEROLE, CREATEDB, BYPASSRLS, SUPERUSER.
            for (const role of [
              "policy_table_owner",
              "rds_superuser",
              "role_with_createrole",
              "role_with_createdb",
              "role_with_bypassrls",
              "role_with_superuser",
            ]) {
              for (const grantOptions of [
                "WITH INHERIT FALSE, SET TRUE",
                "WITH INHERIT TRUE, SET FALSE",
              ]) {
                await admin.unsafe(
                  `GRANT ${role} TO load_worker ${grantOptions}`,
                );
                expect(
                  (
                    await verifyCaseLawLoadDatabaseLoginPosture(
                      workerDb,
                      "load_worker",
                    )
                  ).isErr(),
                ).toBe(true);
                await admin.unsafe(`REVOKE ${role} FROM load_worker`);
              }
              expect(
                (
                  await verifyCaseLawLoadDatabaseLoginPosture(
                    workerDb,
                    "load_worker",
                  )
                ).isOk(),
              ).toBe(true);
            }

            // Direct login named rds_superuser is also refused even without elevated attributes.
            await admin.unsafe(
              "ALTER ROLE rds_superuser LOGIN PASSWORD 'fixture'",
            );
            const rdsSuperUrl = new URL(adminUrl);
            rdsSuperUrl.username = "rds_superuser";
            rdsSuperUrl.password = "fixture";
            const { db: rdsSuperDb } = openClient({
              databaseUrl: rdsSuperUrl.href,
            });
            const rdsPosture =
              await readCaseLawLoadDatabaseLoginPosture(rdsSuperDb);
            expect(rdsPosture?.hasRdsSuperuser).toBe(true);
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  rdsSuperDb,
                  "rds_superuser",
                )
              ).isErr(),
            ).toBe(true);
          });
        },
      );
    }, 600_000);
  });
}
