import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { CYCLE_OUTCOME } from "@stll/legal-atlas/ingestion-cycle";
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
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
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
