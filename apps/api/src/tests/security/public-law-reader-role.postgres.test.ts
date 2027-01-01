import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql, TransactionRollbackError } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { stella, stellaIngestion, stellaPublicLawReader } from "@/api/db/rls";
import type { Transaction } from "@/api/db/root";
import { readCitationGraphFacts } from "@/api/handlers/case-law/analysis/significance";
import { readDecisionHandler } from "@/api/handlers/case-law/decisions/get";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import { readPendingContractSources } from "@/api/lib/db/pending-contract-migrations/registry";
import {
  type PublicLawDatabaseRolePermissions,
  publicLawDatabaseRolePermissionsSql,
} from "@/api/lib/public-law-read-db";
import {
  LEGISLATION_CORRECTIONS_COLUMN_GRANTS_BY_RELATION,
  LEGISLATION_PUBLISHER_DATES_COLUMN_GRANTS_BY_RELATION,
  PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION,
  publicLawColumnPairs,
} from "@/api/lib/public-law-relations";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { readGatedDecisionRow } from "@/api/tests/security/gated-decision-row";
import {
  cleanUpSearchCensus,
  expectedSearchCensus,
  newSearchCensusIds,
  runSearchCensus,
  SEARCH_CENSUS_RELATIONS,
  seedSearchCensus,
} from "@/api/tests/security/public-law-search-census";
import type {
  SearchCensusIds,
  SearchCensusObservation,
} from "@/api/tests/security/public-law-search-census";

/**
 * The reader-role suite builds its role from the relation map, so it cannot
 * tell whether the committed migrations grant what the map says. This one
 * runs against the migrated database CI builds, where the role holds exactly
 * what the migrations granted and the policies they created: the grant
 * bounds, the attestation, and the production search and configuration reads
 * as the role itself, asserted on the rows they return.
 */

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const READER_ROLE = stellaPublicLawReader.name;
/** Permitted relations a migration already grants in full. */
const GRANTED_PERMITTED_RELATIONS = new Set<string>([
  "case_law_reconciliation_items",
  "case_law_ingestion_failures",
  "case_law_ingestion_failure_evidence",
  "eu_completion_receipts",
  "case_law_calendar_counts",
  "case_law_calendar_deltas",
  "case_law_calendar_counts_live",
]);

const errorAndCauseMessages = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = error.cause;
  return cause === undefined
    ? error.message
    : `${error.message} ${errorAndCauseMessages(cause)}`;
};

/** A one-connection client, closed once `fn` settles. */
const withClient = async <T>(
  url: string,
  fn: (database: GatedTestDb) => Promise<T>,
): Promise<T> =>
  await withGatedTestClients(
    url,
    async ({ openClient }) => await fn(openClient().db),
  );

/**
 * Run `fn` as the reader role in a transaction that always rolls back.
 * `setup` runs first, as the owner.
 */
const asRole = async (
  url: string,
  role: string,
  fn: (tx: Transaction) => Promise<void>,
  setup: (tx: Transaction) => Promise<void> = async () => {},
): Promise<void> =>
  await withClient(url, async (database) => {
    try {
      await database.transaction(async (tx) => {
        // PostgreSQL 16+ gives a role creator ADMIN membership without SET.
        // Roll this fixture membership back with the rest of the transaction.
        await tx.execute(
          sql`GRANT ${sql.identifier(role)} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`,
        );
        await setup(tx);
        await tx.execute(sql`SET LOCAL ROLE ${sql.identifier(role)}`);
        await fn(tx);
        tx.rollback();
      });
    } catch (error) {
      if (!(error instanceof TransactionRollbackError)) {
        throw error;
      }
    }
  });

const asReader = async (
  url: string,
  fn: (tx: Transaction) => Promise<void>,
  setup: (tx: Transaction) => Promise<void> = async () => {},
): Promise<void> => await asRole(url, READER_ROLE, fn, setup);

/** Apply every pending contract step inside the (rolled back) transaction. */
const applyPendingContractSteps = async (tx: Transaction): Promise<void> => {
  for (const source of readPendingContractSources()) {
    for (const statement of source.split("--> statement-breakpoint")) {
      if (statement.trim().length > 0) {
        await tx.execute(sql.raw(statement));
      }
    }
  }
};

/** Seed the search census, run `fn`, and remove the census again. */
const withSearchCensus = async (
  url: string,
  fn: (ids: SearchCensusIds) => Promise<void>,
): Promise<void> => {
  const ids = newSearchCensusIds();
  await withClient(url, async (database) => {
    await seedSearchCensus(database, ids);
  });
  try {
    await fn(ids);
  } finally {
    await withClient(url, async (database) => {
      await cleanUpSearchCensus(database, ids);
    });
  }
};

const observeSearchCensus = async (
  url: string,
  setup?: (tx: Transaction) => Promise<void>,
): Promise<SearchCensusObservation> => {
  let observed: SearchCensusObservation | undefined;
  await asReader(
    url,
    async (tx) => {
      observed = await runSearchCensus(tx);
    },
    setup,
  );
  return observed ?? panic("the search census did not run");
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("public-law reader role on the migrated schema (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("public-law reader role on the migrated schema (postgres)", () => {
    test("holds the required columns and nothing the map does not declare", async () => {
      const rows = await withClient(
        databaseUrl,
        async (database) =>
          await database.execute<{ qualified: string; tableWide: boolean }>(sql`
            SELECT
              tables.relname || '.' || columns.attname AS qualified,
              has_table_privilege(${READER_ROLE}, tables.oid, 'SELECT')
                AS "tableWide"
            FROM pg_attribute AS columns
            INNER JOIN pg_class AS tables ON tables.oid = columns.attrelid
            INNER JOIN pg_namespace AS schemas
              ON schemas.oid = tables.relnamespace
            WHERE schemas.nspname = 'public'
              AND tables.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND columns.attnum > 0
              AND NOT columns.attisdropped
              AND has_column_privilege(
                ${READER_ROLE},
                columns.attrelid,
                columns.attnum,
                'SELECT'
              )
          `),
      );
      const granted = new Set(rows.map(({ qualified }) => qualified));
      const pairs = publicLawColumnPairs(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION);
      const declared = new Set(
        pairs.map(({ relation, column }) => `${relation}.${column}`),
      );

      expect(rows.filter(({ tableWide }) => tableWide)).toEqual([]);
      expect(
        pairs
          .filter(
            ({ grant, relation }) =>
              grant === "required" || GRANTED_PERMITTED_RELATIONS.has(relation),
          )
          .map(({ relation, column }) => `${relation}.${column}`)
          .filter((column) => !granted.has(column)),
      ).toEqual([]);
      expect([...granted].filter((column) => !declared.has(column))).toEqual(
        [],
      );
    });

    // A permitted column nobody granted is in neither direction above: the map
    // may omit one the table has, or name one it has not.
    test.each(
      Object.entries({
        ...LEGISLATION_CORRECTIONS_COLUMN_GRANTS_BY_RELATION,
        ...LEGISLATION_PUBLISHER_DATES_COLUMN_GRANTS_BY_RELATION,
      }),
    )(
      "declares the migrated %s and grants none of it",
      async (relation, map) => {
        const rows = await withClient(
          databaseUrl,
          async (database) =>
            await database.execute<{ name: string; granted: boolean }>(sql`
            SELECT
              attname AS name,
              has_column_privilege(${READER_ROLE}, attrelid, attnum, 'SELECT')
                AS granted
            FROM pg_attribute
            WHERE attrelid = to_regclass(${`public.${relation}`})
              AND attnum > 0
              AND NOT attisdropped
          `),
        );
        const columns = new Map(
          rows.map(({ name, granted }) => [name, granted]),
        );
        const names = Object.keys(map);
        expect(names.filter((name) => columns.get(name) !== false)).toEqual([]);
        const declared = new Set(
          publicLawColumnPairs(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION)
            .filter((pair) => pair.relation === relation)
            .map(({ column }) => column),
        );
        const ofNewTable =
          relation in LEGISLATION_CORRECTIONS_COLUMN_GRANTS_BY_RELATION;
        expect(
          ofNewTable
            ? [...columns.keys()].filter((name) => !declared.has(name))
            : names.filter((name) => !declared.has(name)),
        ).toEqual([]);
      },
    );

    test("reads ingestion status across the four operational tables", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const decisionId = createSafeId<"caseLawDecision">();
      await asReader(
        databaseUrl,
        async (tx) => {
          const rows = await tx.execute(sql`
            SELECT
              (SELECT status FROM case_law_reconciliation_items WHERE source_id = ${sourceId}) AS reconciliation,
              (SELECT count(source_id)::integer FROM case_law_ingestion_failures WHERE source_id = ${sourceId}) AS failures,
              (SELECT identity_kind FROM case_law_ingestion_failure_evidence WHERE source_id = ${sourceId}) AS evidence,
              (SELECT status FROM eu_completion_receipts WHERE source_id = ${sourceId}) AS completion
          `);
          expect([...rows]).toEqual([
            {
              reconciliation: "terminal",
              failures: 1,
              evidence: "provided-record",
              completion: "pending",
            },
          ]);
        },
        async (tx) => {
          await tx.execute(sql`
            INSERT INTO case_law_sources (id, adapter_key, name)
            VALUES (${sourceId}, 'ingestion-status-fixture', 'Ingestion status fixture')
          `);
          await tx.execute(sql`
            INSERT INTO eu_completion_receipts (id, source_id, decision_id, mode, parser_version, status)
            VALUES (${decisionId}, ${sourceId}, ${decisionId}, 'apply', 1, 'pending')
          `);
          await tx.execute(sql`
            GRANT ${sql.identifier(stellaIngestion.name)} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE
          `);
          await tx.execute(
            sql`SET LOCAL ROLE ${sql.identifier(stellaIngestion.name)}`,
          );
          await tx.execute(sql`
            INSERT INTO case_law_reconciliation_items (id, source_id, slice, identity_key, payload, status)
            VALUES (${createSafeId<"caseLawReconciliationItem">()}, ${sourceId}, '2026', 'document:fixture', '{}', 'terminal')
          `);
          await tx.execute(sql`
            INSERT INTO case_law_ingestion_failures (id, source_id, case_number, error_type, error_message)
            VALUES (${createSafeId<"caseLawIngestionFailure">()}, ${sourceId}, 'fixture', 'fixture-category', 'fixture detail')
          `);
          await tx.execute(sql`
            INSERT INTO case_law_ingestion_failure_evidence
              (source_id, record_identity, identity_kind, payload_hash, observation_order, observed_at, payload, error_type)
            VALUES (${sourceId}, 'fixture', 'provided-record', repeat('0', 64), 1, now(), '{}', 'fixture-category')
          `);
          await tx.execute(sql`RESET ROLE`);
        },
      );
    });

    test("passes the attestation's grant bounds", async () => {
      let permissions: PublicLawDatabaseRolePermissions | undefined;
      await asReader(databaseUrl, async (tx) => {
        const [row] = await tx.execute<PublicLawDatabaseRolePermissions>(
          publicLawDatabaseRolePermissionsSql(),
        );
        permissions = row;
      });

      expect(permissions).toMatchObject({
        canReadPublicLaw: true,
        canReadOtherData: false,
      });
    });

    test("reads the decision views", async () => {
      await asReader(databaseUrl, async (tx) => {
        await tx.execute(
          sql.raw('SELECT "id" FROM "case_law_published_decisions" LIMIT 0'),
        );
        await tx.execute(
          sql.raw('SELECT "id" FROM "case_law_unredacted_decisions" LIMIT 0'),
        );
      });
    });

    test("the withdrawal status view keeps its three columns read-only", async () => {
      await asReader(databaseUrl, async (tx) => {
        await tx.execute(
          sql.raw(
            "SELECT decision_id, status, withdrawn_at FROM case_law_withdrawal_status LIMIT 0",
          ),
        );
        const privileges = await tx.execute<{ field: string }>(sql`
          SELECT a.attname AS field FROM pg_attribute a
          WHERE a.attrelid = 'case_law_withdrawal_status'::regclass
            AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege(current_user, a.attrelid, a.attnum, 'SELECT')
          ORDER BY a.attname
        `);
        expect(privileges.map(({ field }) => field)).toEqual([
          "decision_id",
          "status",
          "withdrawn_at",
        ]);
        const permissions = await tx.execute<{ writable: boolean }>(sql`
          SELECT has_table_privilege(current_user, 'case_law_withdrawal_status', 'INSERT,UPDATE,DELETE') AS writable
        `);
        expect(permissions.at(0)?.writable).toBe(false);
      });
    });

    test("withdrawal status needs no base-table or tombstone grants", async () => {
      const onlyWithdrawalStatus = async (tx: Transaction) => {
        await applyPendingContractSteps(tx);
        await tx.execute(
          sql`REVOKE SELECT (location) ON case_law_corpus_tombstones FROM stella_public_law_reader`,
        );
      };
      await asReader(
        databaseUrl,
        async (tx) => {
          await tx.execute(
            sql`SELECT decision_id, status, withdrawn_at FROM case_law_withdrawal_status LIMIT 0`,
          );
        },
        onlyWithdrawalStatus,
      );
      for (const relation of [
        "case_law_decisions",
        "case_law_corpus_tombstones",
      ]) {
        const failure = await rejectionOf(
          asReader(
            databaseUrl,
            async (tx) => {
              await tx.execute(
                sql`SELECT * FROM ${sql.identifier(relation)} LIMIT 0`,
              );
            },
            onlyWithdrawalStatus,
          ),
        );
        expect(errorAndCauseMessages(failure)).toContain("permission denied");
        expect(errorAndCauseMessages(failure)).toContain(relation);
      }
    });

    test("the reader resolves a published decision through its subject view, which the request role reads too", async () => {
      await withSearchCensus(databaseUrl, async ({ decisionId }) => {
        await withClient(databaseUrl, async (database) => {
          const roleDb = (role: string): CaseLawPublicReadDb =>
            asTestRaw<CaseLawPublicReadDb>(
              async <T>(
                fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
              ): Promise<T> =>
                await database.transaction(async (tx) => {
                  await tx.execute(sql`SET LOCAL ROLE ${sql.identifier(role)}`);
                  return await fn(tx);
                }),
            );
          expect(
            await withRedistributableSubject(
              roleDb(READER_ROLE),
              "pages",
              { kind: "id", id: decisionId },
              async ({ id }) => id,
            ),
          ).toBe(decisionId);
          const asRequestRole = await roleDb(stella.name)(
            async (tx) => await readGatedDecisionRow(tx, decisionId),
          );
          expect(asRequestRole).toMatchObject([
            { id: decisionId, published: true },
          ]);
          expect(asRequestRole).toEqual(
            await readGatedDecisionRow(database, decisionId),
          );
        });
      });
    });

    test("the search and configuration reads return the seeded rows", async () => {
      await withSearchCensus(databaseUrl, async (ids) => {
        expect(await observeSearchCensus(databaseUrl)).toEqual(
          expectedSearchCensus(ids),
        );
      });
    });

    // The rows above are visible because the migration's policies admit them:
    // without the policies the same statements succeed and return nothing.
    test("the same reads return nothing once the reader policies are gone", async () => {
      await withSearchCensus(databaseUrl, async () => {
        const observed = await observeSearchCensus(databaseUrl, async (tx) => {
          for (const relation of SEARCH_CENSUS_RELATIONS) {
            await tx.execute(
              sql.raw(
                `DROP POLICY "public_law_reader_access" ON "${relation}"`,
              ),
            );
          }
        });

        expect(observed).toMatchObject({
          ftsConfig: undefined,
          courtWeight: undefined,
          caseLawHitIds: [],
          caseLawTotal: 0,
          providerHitIds: [],
          legislationHitIds: [],
        });
      });
    });

    // A decision read and the significance graph read hold a reader
    // transaction when they ask for the court registry. Over a reader pool of
    // one connection, a cold registry has to be read on that transaction.
    test("a cold court registry is read inside a one-connection reader", async () => {
      await withSearchCensus(databaseUrl, async (ids) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db: database } = openClient();
          const readerDb = asTestRaw<CaseLawPublicReadDb>(
            async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> =>
              await database.transaction(async (tx) => {
                await tx.execute(sql.raw(`SET LOCAL ROLE "${READER_ROLE}"`));
                return await fn(tx);
              }),
          );
          const { decisionId } = ids;
          try {
            resetPublicCaseLawConfigForTesting(readerDb);
            const decision = await withRedistributableSubject(
              readerDb,
              "pages",
              { kind: "id", id: decisionId },
              async (subject) => await readDecisionHandler({ subject }),
            );
            expect(decision).toMatchObject({ courtTier: "supreme" });

            resetPublicCaseLawConfigForTesting(readerDb);
            const facts = await readerDb(
              async (tx) => await readCitationGraphFacts({ decisionId, tx }),
            );
            expect(facts?.countsByCourtTier).toEqual([{ tier: 3, count: 1 }]);
          } finally {
            resetPublicCaseLawConfigForTesting();
          }
        });
      });
    });
  });
}
