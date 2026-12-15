import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, getTableName, sql, TransactionRollbackError } from "drizzle-orm";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { publicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { getCollator } from "@stll/collation";

import {
  stella,
  stellaCaseLawReader,
  stellaPublicLawReader,
} from "@/api/db/rls";
import {
  caseLawDecisionAliases,
  caseLawDecisionCitationStats,
  caseLawDecisionCitationStatsState,
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  publishedCaseLawDecisions,
  unredactedCaseLawDecisions,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  readCaseLawCoverageSourcesQuery,
  readCaseLawCoverageSummaryQuery,
} from "@/api/handlers/case-law/decisions/coverage";
import { readCaseLawArrivalsQuery } from "@/api/handlers/case-law/decisions/coverage-arrivals";
import {
  readDecisionHandler,
  readDecisionTextColumnWritten,
} from "@/api/handlers/case-law/decisions/get";
import { listDecisionsHandler } from "@/api/handlers/case-law/decisions/list";
import {
  findDecisionIdsByIdentity,
  readCaseLawPageDecisionRows,
  rehydrateCaseLawCandidates,
} from "@/api/handlers/case-law/decisions/search";
import {
  listSitemapShardDecisionsHandler,
  listSitemapShardsHandler,
} from "@/api/handlers/case-law/decisions/sitemap";
import {
  readCaseLawCorpusStatusQuery,
  readCaseLawSourceHealthQuery,
} from "@/api/handlers/case-law/decisions/status";
import { readCaseLawCourtActivityQuery } from "@/api/handlers/case-law/decisions/status-courts";
import { readNonRedistributableLegislationSourceIdsQuery } from "@/api/handlers/legislation/non-redistributable-sources";
import { rehydrateLegislationCandidates } from "@/api/handlers/legislation/search";
import {
  listStatuteSitemapShardsHandler,
  listStatuteSitemapStatutesHandler,
} from "@/api/handlers/legislation/sitemap";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { readDecisionAnalysis } from "@/api/lib/case-law/decision-analysis";
import {
  readPublicDecisionLanguageAlternatesByGroup,
  readPublicDecisionLanguageAlternatesQuery,
} from "@/api/lib/case-law/language-alternates";
import { readNonRedistributableCaseLawSourceIdsQuery } from "@/api/lib/case-law/non-redistributable-sources";
import {
  decisionIdOf,
  resolvedDecisionIdForTesting,
  withRedistributableSubject,
} from "@/api/lib/case-law/public-subject";
import { readSitemapDecisionAlternates } from "@/api/lib/case-law/sitemap-shard-render";
import { readServingCorpusIndexGenerationTx } from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { rehydrateCorpusIndexProviderCandidates } from "@/api/lib/legal-search/corpus-index-provider";
import { readPgFtsBrowseFacets } from "@/api/lib/legal-search/pg-fts-browse-facets";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import {
  assertPublicLawDatabaseRolePermissions,
  type PublicLawDatabaseRolePermissions,
  publicLawDatabaseRolePermissionsSql,
  publicLawReadableColumnsOutsideGrantsSql,
} from "@/api/lib/public-law-read-db";
import {
  CASE_LAW_DECISION_VIEW_SELECT_GRANTS_BY_STAGE,
  CASE_LAW_DECISION_VIEWS,
  caseLawDecisionViewGrantStatements,
  PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION,
  publicLawColumnPairs,
  ROLLOUT_CASE_LAW_RELATIONS,
  ROLLOUT_CASE_LAW_SOURCE_COLUMNS,
  ROLLOUT_CASE_LAW_SOURCE_RELATION,
  ROLLOUT_CASE_LAW_WHOLE_RELATIONS,
} from "@/api/lib/public-law-relations";
import type {
  PublicLawColumnGrant,
  PublicLawColumnGrantsByRelation,
} from "@/api/lib/public-law-relations";
import { PUBLIC_LAW_SHARED_QUERY } from "@/api/lib/public-law-shared-query";
import type { PublicLawSharedQuery } from "@/api/lib/public-law-shared-query";
import { admitEveryLiveRead } from "@/api/tests/helpers/admit-live-read";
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
import type { SearchCensusObservation } from "@/api/tests/security/public-law-search-census";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

const DRIZZLE_DIR = nodePath.resolve(import.meta.dir, "../../../drizzle");
const PUBLIC_COUNTRY =
  publicCaseLawCountry("CZE") ?? panic("Expected a public test country.");
const READER_ROLE = stellaPublicLawReader.name;
const ROLLOUT_READER_ROLE = stellaCaseLawReader.name;
const WRITE_PRIVILEGES = "INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER";

const quoted = (identifier: string): string =>
  `"${identifier.replaceAll('"', '""')}"`;

const errorMessageChain = (error: unknown): string => {
  const messages: string[] = [];
  let current = error;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join(" | ");
};

/** What running `statement` as the reader role fails with, or null. */
const readerStatementFailure = async (statement: string): Promise<unknown> =>
  await testDb
    .transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(READER_ROLE)}`));
      await tx.execute(sql.raw(statement));
    })
    .then(() => null)
    .catch((error: unknown) => error);

const forbiddenColumnRead = async (
  relation: string,
  column: string,
): Promise<unknown> =>
  await readerStatementFailure(
    `SELECT ${quoted(column)} FROM ${quoted(relation)}`,
  );

const declaredColumnPairs = publicLawColumnPairs(
  PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION,
);
const expectedQualifiedColumns = declaredColumnPairs
  .map(({ relation, column }) => `${relation}.${column}`)
  .toSorted();
const requiredQualifiedColumns = declaredColumnPairs
  .filter(({ grant }) => grant === "required")
  .map(({ relation, column }) => `${relation}.${column}`);

const readableColumnPairs = async () => {
  const result = await testDb.execute<{ relation: string; column: string }>(sql`
    SELECT tables.relname AS relation, columns.attname AS "column"
    FROM pg_attribute AS columns
    INNER JOIN pg_class AS tables ON tables.oid = columns.attrelid
    INNER JOIN pg_namespace AS schemas ON schemas.oid = tables.relnamespace
    WHERE schemas.nspname = 'public'
      AND tables.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND columns.attnum > 0
      AND NOT columns.attisdropped
      AND has_column_privilege(
        ${READER_ROLE}, columns.attrelid, columns.attnum, 'SELECT'
      )
    ORDER BY relation, "column"
  `);
  return result.rows;
};

const existingDeclaredColumns = async (
  database: Pick<TestDatabaseTransaction, "execute"> = testDb,
) => {
  const result = await database.execute<{
    relation: string;
    column: string;
  }>(sql`
    SELECT tables.relname AS relation, columns.attname AS "column"
    FROM pg_attribute AS columns
    INNER JOIN pg_class AS tables ON tables.oid = columns.attrelid
    INNER JOIN pg_namespace AS schemas ON schemas.oid = tables.relnamespace
    WHERE schemas.nspname = 'public'
      AND tables.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND columns.attnum > 0
      AND NOT columns.attisdropped
    ORDER BY relation, "column"
  `);
  const declared = new Set(expectedQualifiedColumns);
  const existing = new Map<string, string[]>();
  for (const { relation, column } of result.rows) {
    if (!declared.has(`${relation}.${column}`)) {
      continue;
    }
    const columns = existing.get(relation);
    if (columns === undefined) {
      existing.set(relation, [column]);
      continue;
    }
    columns.push(column);
  }
  return existing;
};

let testDb: TestDatabase;

const revokeOtherDatabaseConnectFromPublic = async (
  tx: TestDatabaseTransaction,
): Promise<void> => {
  const result = await tx.execute<{ name: string }>(sql`
    SELECT datname AS name
    FROM pg_database
    WHERE NOT datistemplate
      AND datallowconn
      AND datname <> current_database()
  `);
  for (const { name } of result.rows) {
    await tx.execute(
      sql.raw(`REVOKE CONNECT ON DATABASE ${quoted(name)} FROM PUBLIC`),
    );
  }
};

/** What `read` sees as the reader role after `setup`, all rolled back. */
const readAsReaderAfter = async <T>(
  setup: (tx: TestDatabaseTransaction) => Promise<void>,
  read: (tx: TestDatabaseTransaction) => Promise<T>,
): Promise<T | undefined> => {
  let seen: T | undefined;
  try {
    await testDb.transaction(async (tx) => {
      await revokeOtherDatabaseConnectFromPublic(tx);
      await setup(tx);
      await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(READER_ROLE)}`));
      seen = await read(tx);
      tx.rollback();
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) {
      throw error;
    }
  }
  return seen;
};

const rolePermissionsAfter = async (
  setup: (tx: TestDatabaseTransaction) => Promise<void>,
  columnGrants: PublicLawColumnGrantsByRelation = PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION,
): Promise<PublicLawDatabaseRolePermissions | undefined> =>
  await readAsReaderAfter(setup, async (tx) =>
    (
      await tx.execute<PublicLawDatabaseRolePermissions>(
        publicLawDatabaseRolePermissionsSql(columnGrants),
      )
    ).rows.at(0),
  );

const caseLawReaderDb = (): CaseLawPublicReadDb => {
  const readDb = async <T>(
    fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ): Promise<T> =>
    await testDb.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(READER_ROLE)}`));
      // SAFETY: the role transaction supplies the exact select/execute/query
      // surface exposed by the production public-law read boundary.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- role-scoped production query census
      return await fn(tx as unknown as CaseLawPublicReadTransaction);
    });

  // SAFETY: the symbol is a nominal marker; query behavior is established by
  // the role-scoped implementation above.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-only branded read handle
  return readDb as unknown as CaseLawPublicReadDb;
};

/** A request transaction: the application role, which is not the reader. */
const asApplication = async <T>(
  fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
): Promise<T> =>
  await testDb.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(stella.name)}`));
    return await fn(asTestRaw<CaseLawPublicReadTransaction>(tx));
  });

/** Where a role sees one decision: each of the two decision views. */
const decisionViewsHolding = async (
  tx: CaseLawPublicReadTransaction,
  decisionId: SafeId<"caseLawDecision">,
) => {
  const published = await tx
    .select({ id: publishedCaseLawDecisions.id })
    .from(publishedCaseLawDecisions)
    .where(eq(publishedCaseLawDecisions.id, decisionId));
  const unredacted = await tx
    .select({ id: unredactedCaseLawDecisions.id })
    .from(unredactedCaseLawDecisions)
    .where(eq(unredactedCaseLawDecisions.id, decisionId));
  return {
    published: published.map(({ id }) => id),
    unredacted: unredacted.map(({ id }) => id),
  };
};

/**
 * The configuration search headlines are cut with. Migrations create it; the
 * PGlite schema push does not, so the census adds it once.
 */
const ensureHeadlineConfiguration = async (): Promise<void> => {
  const result = await testDb.execute<{ present: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1
      FROM pg_ts_config
      WHERE cfgname = 'stella_unaccent'
        AND cfgnamespace = 'public'::regnamespace
    ) AS present
  `);
  if (result.rows.at(0)?.present !== true) {
    await testDb.execute(
      sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
    );
  }
};

// A column the reader role is never granted, used to stage one grant against
// the map: the same column reads as required, permitted, or undeclared.
const STAGED_RELATION = "legislation_sources";
const STAGED_COLUMN = "config";

const grantsStaging = (
  grant: PublicLawColumnGrant,
): PublicLawColumnGrantsByRelation => ({
  ...PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION,
  [STAGED_RELATION]: {
    ...PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.legislation_sources,
    [STAGED_COLUMN]: grant,
  },
});

const grantStagedColumn = async (
  tx: TestDatabaseTransaction,
): Promise<void> => {
  await tx.execute(
    sql.raw(
      // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- attestation probe: rolePermissionsAfter rolls the grant back
      `GRANT SELECT (${quoted(STAGED_COLUMN)}) ON TABLE ${quoted(STAGED_RELATION)} TO ${quoted(READER_ROLE)}`,
    ),
  );
};

const withoutExtraGrants = async (): Promise<void> => {};

/** The same grants, every column staged rather than read. */
const wholeMapPermitted = (): PublicLawColumnGrantsByRelation =>
  Object.fromEntries(
    Object.entries(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION).map(
      ([relation, columns]) => [
        relation,
        Object.fromEntries(
          Object.keys(columns).map((column): [string, PublicLawColumnGrant] => [
            column,
            "permitted",
          ]),
        ),
      ],
    ),
  );

beforeAll(
  async () => {
    testDb = await getTestDb();
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await releaseTestDb();
});

describe("public-law reader role", () => {
  test("the gated reader and the application role read both decision views with committed grants", async () => {
    const decisionId = createSafeId<"caseLawDecision">();
    const sourceId = createSafeId<"caseLawSource">();

    try {
      const descriptor = {
        allowsDerivedAi: true,
        allowsRedistribution: true,
        attribution: null,
        license: "permitted-redistribution",
      } as const;
      const metadata = { probe: "read as the application role" };
      await testDb.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: `decision-view-role-${sourceId}`,
        name: "Decision view role test",
        descriptor,
      });
      await testDb.insert(caseLawDecisions).values({
        id: decisionId,
        sourceId,
        caseNumber: `DECISION-${decisionId}`,
        court: "Test Court",
        country: "CZE",
        language: "cs",
        metadata,
      });
      const bothViews = { published: [decisionId], unredacted: [decisionId] };
      expect(
        await withRedistributableSubject(
          caseLawReaderDb(),
          "pages",
          { kind: "id", id: decisionId },
          async ({ id, tx }) =>
            await decisionViewsHolding(tx, decisionIdOf(id)),
        ),
      ).toEqual(bothViews);
      expect(
        await asApplication(
          async (tx) => await decisionViewsHolding(tx, decisionId),
        ),
      ).toEqual(bothViews);
      expect(
        await asApplication(
          async (tx) => await readGatedDecisionRow(tx, decisionId),
        ),
      ).toEqual([
        {
          id: decisionId,
          country: "CZE",
          sourceId,
          metadata,
          published: true,
          descriptor,
        },
      ]);
    } finally {
      await testDb
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId));
      await testDb
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, sourceId));
    }
  });

  test("readable columns contain every required column and only declared columns", async () => {
    const readable = (await readableColumnPairs()).map(
      ({ relation, column }) => `${relation}.${column}`,
    );
    expect(
      requiredQualifiedColumns.filter((column) => !readable.includes(column)),
    ).toEqual([]);
    expect(
      readable.filter((column) => !expectedQualifiedColumns.includes(column)),
    ).toEqual([]);
  });

  test("has no table-level SELECT and cannot write or create", async () => {
    const result = await testDb.execute<{
      canCreate: boolean;
      readableTables: string[];
      writableTables: string[];
    }>(sql`
      SELECT
        has_schema_privilege(${READER_ROLE}, 'public', 'CREATE') AS "canCreate",
        ARRAY(
          SELECT tables.relname
          FROM pg_class AS tables
          INNER JOIN pg_namespace AS schemas
            ON schemas.oid = tables.relnamespace
          WHERE schemas.nspname = 'public'
            AND tables.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND has_table_privilege(${READER_ROLE}, tables.oid, 'SELECT')
          ORDER BY tables.relname
        ) AS "readableTables",
        ARRAY(
          SELECT tables.relname
          FROM pg_class AS tables
          INNER JOIN pg_namespace AS schemas
            ON schemas.oid = tables.relnamespace
          WHERE schemas.nspname = 'public'
            AND tables.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND has_table_privilege(
              ${READER_ROLE},
              tables.oid,
              ${WRITE_PRIVILEGES}
            )
          ORDER BY tables.relname
        ) AS "writableTables"
    `);

    expect(result.rows.at(0)).toEqual({
      canCreate: false,
      readableTables: [],
      writableTables: [],
    });
  });

  test("passes startup attestation, while the application role does not", async () => {
    const asRole = async (role: string) =>
      await testDb.transaction(async (tx) => {
        await revokeOtherDatabaseConnectFromPublic(tx);
        await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(role)}`));
        const result = await tx.execute<PublicLawDatabaseRolePermissions>(
          publicLawDatabaseRolePermissionsSql(),
        );
        return result.rows.at(0);
      });

    expect(await asRole(READER_ROLE)).toEqual({
      canAccessOtherDatabase: false,
      canUseOtherRole: false,
      canConnect: true,
      canDelegatePublicLaw: false,
      canReadPublicLaw: true,
      canReadOtherData: false,
      canUseSequence: false,
      canUseSchema: true,
      canWritePublicLaw: false,
      hasPrivilegedRoleAttributes: false,
      hasPublicLawReaderUsage: true,
    });
    expect(await asRole(stella.name)).toMatchObject({
      canReadOtherData: true,
    });
  });

  test("startup attestation rejects column writes and reads in other schemas", async () => {
    const columnWriter = await rolePermissionsAfter(async (tx) => {
      await tx.execute(
        sql.raw(
          // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- attestation probe: rolePermissionsAfter rolls the grant back
          `GRANT UPDATE (metadata) ON TABLE case_law_decisions TO ${quoted(READER_ROLE)}`,
        ),
      );
    });
    expect(columnWriter).toMatchObject({ canWritePublicLaw: true });

    const crossSchemaReader = await rolePermissionsAfter(async (tx) => {
      await tx.execute(sql`CREATE SCHEMA reader_attestation_probe`);
      await tx.execute(
        sql`CREATE TABLE reader_attestation_probe.private_data (id integer)`,
      );
      await tx.execute(
        sql.raw(
          `GRANT USAGE ON SCHEMA reader_attestation_probe TO ${quoted(READER_ROLE)}`,
        ),
      );
      await tx.execute(
        sql.raw(
          `GRANT SELECT (id) ON TABLE reader_attestation_probe.private_data TO ${quoted(READER_ROLE)}`,
        ),
      );
    });
    expect(crossSchemaReader).toMatchObject({ canReadOtherData: true });
  });

  test("startup attestation refuses a required column the role cannot read", async () => {
    expect(
      await rolePermissionsAfter(withoutExtraGrants, grantsStaging("required")),
    ).toMatchObject({ canReadPublicLaw: false, canReadOtherData: false });
  });

  test("startup attestation serves without a permitted column's grant", async () => {
    expect(
      await rolePermissionsAfter(
        withoutExtraGrants,
        grantsStaging("permitted"),
      ),
    ).toMatchObject({ canReadPublicLaw: true, canReadOtherData: false });
  });

  test("startup attestation serves a permitted column granted ahead of its read", async () => {
    expect(
      await rolePermissionsAfter(grantStagedColumn, grantsStaging("permitted")),
    ).toMatchObject({ canReadPublicLaw: true, canReadOtherData: false });
  });

  test("startup attestation refuses a grant the map declares at neither stage", async () => {
    expect(await rolePermissionsAfter(grantStagedColumn)).toMatchObject({
      canReadPublicLaw: true,
      canReadOtherData: true,
    });
  });

  // A release attests against its own map, and cannot know a relation a later
  // map adds. Holding the later release's grants, it reads them as
  // over-privilege.
  test("startup attestation under an older map refuses a later release's grants", async () => {
    const declared = await existingDeclaredColumns();
    const grantEveryDeclaredRelation = async (tx: TestDatabaseTransaction) => {
      for (const [relation, columns] of declared) {
        await tx.execute(
          sql.raw(
            // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- attestation probe: readAsReaderAfter rolls the grant back
            `GRANT SELECT (${columns.map(quoted).join(", ")}) ON TABLE ${quoted(relation)} TO ${quoted(READER_ROLE)}`,
          ),
        );
      }
    };
    // The attestation refuses when any readable column lies outside the map,
    // and judges each column by its own declaration. An older map without a
    // relation therefore refuses exactly when one of that relation's columns
    // is readable, whatever else the map holds: one read under a map that
    // predates every relation answers for each relation at once, where one
    // attestation per relation grows with the map times the catalog.
    const outside = await readAsReaderAfter(
      grantEveryDeclaredRelation,
      async (tx) =>
        (
          await tx.execute<{ schema: string; relation: string }>(
            publicLawReadableColumnsOutsideGrantsSql({}),
          )
        ).rows,
    );
    const refused = new Set(
      (outside ?? [])
        .filter(({ schema }) => schema === "public")
        .map(({ relation }) => relation),
    );
    expect(
      [...declared.keys()].filter((relation) => !refused.has(relation)),
    ).toEqual([]);
    // The attestation itself refuses those grants under such a map.
    expect(
      await rolePermissionsAfter(grantEveryDeclaredRelation, {}),
    ).toMatchObject({ canReadOtherData: true });
    // The map the grants were made for accepts them.
    expect(
      await rolePermissionsAfter(grantEveryDeclaredRelation),
    ).toMatchObject({
      canReadPublicLaw: true,
      canReadOtherData: false,
    });
  });

  test("alias grants require an optional declaration in the preceding release", async () => {
    const aliasRelation = getTableName(caseLawDecisionAliases);
    const aliasColumns = Object.keys(
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.case_law_decision_aliases,
    );
    const expansionDeclarations = {
      ...PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION,
      [aliasRelation]: Object.fromEntries(
        aliasColumns.map((column): [string, PublicLawColumnGrant] => [
          column,
          "permitted",
        ]),
      ),
    };
    const withoutAliasDeclaration = Object.fromEntries(
      Object.entries(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION).filter(
        ([relation]) => relation !== aliasRelation,
      ),
    );
    const grantAliases = async (tx: TestDatabaseTransaction) => {
      await tx.execute(
        sql.raw(
          // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- attestation probe: rolePermissionsAfter rolls the grant back
          `GRANT SELECT (${aliasColumns.map(quoted).join(", ")}) ON TABLE ${quoted(aliasRelation)} TO ${quoted(READER_ROLE)}`,
        ),
      );
    };
    const absent = await rolePermissionsAfter(async (tx) => {
      await tx.execute(
        sql.raw(
          `REVOKE SELECT (${aliasColumns.map(quoted).join(", ")}) ON TABLE ${quoted(aliasRelation)} FROM ${quoted(READER_ROLE)}`,
        ),
      );
    }, expansionDeclarations);
    expect(absent).toMatchObject({
      canReadPublicLaw: true,
      canReadOtherData: false,
    });
    expect(
      await rolePermissionsAfter(grantAliases, expansionDeclarations),
    ).toMatchObject({
      canReadPublicLaw: true,
      canReadOtherData: false,
    });
    const olderRelease = await rolePermissionsAfter(
      grantAliases,
      withoutAliasDeclaration,
    );
    expect(olderRelease).toMatchObject({
      canReadPublicLaw: true,
      canReadOtherData: true,
    });
    if (olderRelease === undefined) {
      panic("Expected the older release's role permissions.");
    }
    expect(() => assertPublicLawDatabaseRolePermissions(olderRelease)).toThrow(
      "PUBLIC_LAW_DATABASE_URL must use a role that can only read the public-law corpus",
    );
  });

  test("citation stats expansion serves older readers until projection grants arrive", async () => {
    const projectionRelations = [
      getTableName(caseLawDecisionCitationStats),
      getTableName(caseLawDecisionCitationStatsState),
    ];
    const projectionDeclarations = projectionRelations.map(
      (relation) =>
        [relation, PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION[relation]] as const,
    );
    expect(projectionDeclarations).toHaveLength(projectionRelations.length);
    const olderMap = Object.fromEntries(
      Object.entries(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION).filter(
        ([relation]) =>
          !projectionRelations.some((projection) => projection === relation),
      ),
    );
    const revokeProjectionGrants = async (tx: TestDatabaseTransaction) => {
      for (const [relation, columns] of projectionDeclarations) {
        await tx.execute(
          sql.raw(
            `REVOKE SELECT (${Object.keys(columns).map(quoted).join(", ")}) ON TABLE ${quoted(relation)} FROM ${quoted(READER_ROLE)}`,
          ),
        );
      }
    };
    const grantProjectionColumns = async (tx: TestDatabaseTransaction) => {
      for (const [relation, columns] of projectionDeclarations) {
        await tx.execute(
          sql.raw(
            // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- attestation probe: rolePermissionsAfter rolls the grant back
            `GRANT SELECT (${Object.keys(columns).map(quoted).join(", ")}) ON TABLE ${quoted(relation)} TO ${quoted(READER_ROLE)}`,
          ),
        );
      }
    };
    expect(
      await rolePermissionsAfter(revokeProjectionGrants, olderMap),
    ).toMatchObject({
      canReadPublicLaw: true,
      canReadOtherData: false,
    });
    const olderRelease = await rolePermissionsAfter(
      grantProjectionColumns,
      olderMap,
    );
    expect(olderRelease).toMatchObject({
      canReadPublicLaw: true,
      canReadOtherData: true,
    });
    if (olderRelease === undefined) {
      panic("Expected the older release's role permissions.");
    }
    expect(() => assertPublicLawDatabaseRolePermissions(olderRelease)).toThrow(
      "PUBLIC_LAW_DATABASE_URL must use a role that can only read the public-law corpus",
    );
    expect(await rolePermissionsAfter(grantProjectionColumns)).toMatchObject({
      canReadPublicLaw: true,
      canReadOtherData: false,
    });
  });

  test("startup attestation holds when the map requires nothing", async () => {
    expect(
      await rolePermissionsAfter(withoutExtraGrants, wholeMapPermitted()),
    ).toMatchObject({ canReadPublicLaw: true, canReadOtherData: false });
  });

  test("startup attestation rejects database CREATE, sequences, and delegable SELECT", async () => {
    const databaseCreator = await rolePermissionsAfter(async (tx) => {
      const result = await tx.execute<{ name: string }>(
        sql`SELECT current_database() AS name`,
      );
      const databaseName = result.rows.at(0)?.name;
      if (databaseName === undefined) {
        throw new Error("current database name missing");
      }
      await tx.execute(
        sql.raw(
          // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- attestation probe: rolePermissionsAfter rolls the grant back
          `GRANT CREATE ON DATABASE ${quoted(databaseName)} TO ${quoted(READER_ROLE)}`,
        ),
      );
    });
    expect(databaseCreator).toMatchObject({ canWritePublicLaw: true });

    const sequenceUser = await rolePermissionsAfter(async (tx) => {
      await tx.execute(sql`CREATE SEQUENCE reader_attestation_probe_sequence`);
      await tx.execute(
        sql.raw(
          `GRANT USAGE ON SEQUENCE reader_attestation_probe_sequence TO ${quoted(READER_ROLE)}`,
        ),
      );
    });
    expect(sequenceUser).toMatchObject({ canUseSequence: true });

    const delegatingReader = await rolePermissionsAfter(async (tx) => {
      await tx.execute(
        sql.raw(
          // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- attestation probe: rolePermissionsAfter rolls the grant back
          `GRANT SELECT (id) ON TABLE case_law_decisions TO ${quoted(READER_ROLE)} WITH GRANT OPTION`,
        ),
      );
    });
    expect(delegatingReader).toMatchObject({ canDelegatePublicLaw: true });
  });

  test("startup attestation rejects every usable or settable role membership", async () => {
    const roleMember = await rolePermissionsAfter(async (tx) => {
      await tx.execute(sql`CREATE ROLE reader_attestation_escalation NOLOGIN`);
      await tx.execute(
        sql.raw(
          `GRANT reader_attestation_escalation TO ${quoted(READER_ROLE)} WITH SET FALSE, INHERIT TRUE`,
        ),
      );
    });

    expect(roleMember).toMatchObject({ canUseOtherRole: true });
  });

  test("startup attestation accepts a login that can assume only the reader role", async () => {
    let permissions: PublicLawDatabaseRolePermissions | undefined;
    try {
      await testDb.transaction(async (tx) => {
        await tx.execute(sql`CREATE ROLE reader_attestation_login NOLOGIN`);
        await tx.execute(
          sql.raw(`GRANT ${quoted(READER_ROLE)} TO reader_attestation_login`),
        );
        await tx.execute(sql`SET LOCAL ROLE reader_attestation_login`);
        const result = await tx.execute<PublicLawDatabaseRolePermissions>(
          publicLawDatabaseRolePermissionsSql(),
        );
        permissions = result.rows.at(0);
        tx.rollback();
      });
    } catch (error) {
      if (!(error instanceof TransactionRollbackError)) {
        throw error;
      }
    }

    expect(permissions).toMatchObject({
      canUseOtherRole: false,
      canReadPublicLaw: true,
      canReadOtherData: false,
      hasPublicLawReaderUsage: true,
    });
  });

  test("startup attestation rejects privileged login attributes", async () => {
    let permissions: PublicLawDatabaseRolePermissions | undefined;
    try {
      await testDb.transaction(async (tx) => {
        await tx.execute(
          sql`CREATE ROLE reader_attestation_privileged NOLOGIN CREATEDB`,
        );
        await tx.execute(
          sql.raw(
            `GRANT ${quoted(READER_ROLE)} TO reader_attestation_privileged`,
          ),
        );
        await tx.execute(sql`SET LOCAL ROLE reader_attestation_privileged`);
        const result = await tx.execute<PublicLawDatabaseRolePermissions>(
          publicLawDatabaseRolePermissionsSql(),
        );
        permissions = result.rows.at(0);
        tx.rollback();
      });
    } catch (error) {
      if (!(error instanceof TransactionRollbackError)) {
        throw error;
      }
    }

    expect(permissions).toMatchObject({
      hasPrivilegedRoleAttributes: true,
    });
  });

  test("startup attestation rejects a login that can delegate the reader role", async () => {
    let permissions: PublicLawDatabaseRolePermissions | undefined;
    try {
      await testDb.transaction(async (tx) => {
        await tx.execute(sql`CREATE ROLE reader_attestation_admin NOLOGIN`);
        await tx.execute(
          sql.raw(
            `GRANT ${quoted(READER_ROLE)} TO reader_attestation_admin WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`,
          ),
        );
        for (const [relation, columns] of await existingDeclaredColumns(tx)) {
          await tx.execute(
            sql.raw(
              `GRANT SELECT (${columns.map(quoted).join(", ")}) ON TABLE ${quoted(relation)} TO reader_attestation_admin`,
            ),
          );
        }
        await tx.execute(sql`SET LOCAL ROLE reader_attestation_admin`);
        const result = await tx.execute<PublicLawDatabaseRolePermissions>(
          publicLawDatabaseRolePermissionsSql(),
        );
        permissions = result.rows.at(0);
        tx.rollback();
      });
    } catch (error) {
      if (!(error instanceof TransactionRollbackError)) {
        throw error;
      }
    }

    expect(permissions).toMatchObject({
      canUseOtherRole: false,
      canDelegatePublicLaw: true,
      canReadPublicLaw: true,
      canReadOtherData: false,
      hasPublicLawReaderUsage: false,
    });
  });

  test("SET ROLE can SELECT every granted column and rejects an operational column", async () => {
    const readable = await readableColumnPairs();
    expect(readable.length).toBeGreaterThan(0);
    const columnsByRelation = new Map<string, string[]>();
    for (const { relation, column } of readable) {
      const columns = columnsByRelation.get(relation);
      if (columns === undefined) {
        columnsByRelation.set(relation, [column]);
      } else {
        columns.push(column);
      }
    }
    await testDb.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(READER_ROLE)}`));
      for (const [relation, columns] of columnsByRelation) {
        await tx.execute(
          sql.raw(
            `SELECT ${columns.map(quoted).join(", ")} FROM ${quoted(relation)} LIMIT 0`,
          ),
        );
      }
    });
    const operationalColumnRejection = await forbiddenColumnRead(
      "legislation_sources",
      "config",
    );
    expect(operationalColumnRejection).toBeInstanceOf(Error);
    expect(errorMessageChain(operationalColumnRejection)).toContain(
      "permission denied",
    );
    expect(errorMessageChain(operationalColumnRejection)).toContain(
      "legislation_sources",
    );

    const publisherPayloadRejection = await forbiddenColumnRead(
      "legislation_documents",
      "metadata",
    );
    expect(publisherPayloadRejection).toBeInstanceOf(Error);
    expect(errorMessageChain(publisherPayloadRejection)).toContain(
      "permission denied",
    );
    expect(errorMessageChain(publisherPayloadRejection)).toContain(
      "legislation_documents",
    );
  });

  test("rejects the search relations' indexer columns", async () => {
    const readable: string[] = [];
    for (const [relation, column] of [
      ["case_law_search_documents", "title"],
      ["case_law_search_documents", "preview_generation"],
      ["case_law_search_documents", "updated_at"],
      ["case_law_court_weights", "id"],
      ["case_law_court_weights", "created_at"],
      ["legislation_search_documents", "title"],
      ["legislation_search_documents", "updated_at"],
    ] as const) {
      const failure = await forbiddenColumnRead(relation, column);
      if (!errorMessageChain(failure).includes("permission denied")) {
        readable.push(`${relation}.${column}`);
      }
    }

    expect(readable).toEqual([]);
  });

  test("cannot write any relation it reads", async () => {
    const written: string[] = [];
    for (const [relation, columns] of await existingDeclaredColumns()) {
      const column = quoted(
        columns.at(0) ??
          panic("An existing relation must have a declared column"),
      );
      const privileges = await testDb.execute<{ writable: boolean }>(sql`
        SELECT has_table_privilege(${READER_ROLE}, ${relation}, ${WRITE_PRIVILEGES})
          OR has_any_column_privilege(${READER_ROLE}, ${relation}, 'INSERT, UPDATE, REFERENCES') AS writable
      `);
      expect(privileges.rows).toEqual([{ writable: false }]);
      for (const statement of [
        `UPDATE ${quoted(relation)} SET ${column} = ${column}`,
        `DELETE FROM ${quoted(relation)}`,
        `INSERT INTO ${quoted(relation)} DEFAULT VALUES`,
      ]) {
        const failure = await readerStatementFailure(statement);
        const message = errorMessageChain(failure);
        if (
          !message.includes("permission denied") &&
          !/cannot (?:update|delete from|insert into) view/u.test(message)
        ) {
          written.push(statement);
        }
      }
    }

    expect(written).toEqual([]);
  });

  test("resolves both serving generations as the public-law reader role", async () => {
    try {
      await testDb.transaction(async (tx) => {
        await tx.insert(corpusIndexGenerations).values([
          {
            family: "case_law",
            generation: "case_law_v6",
            cluster: "q09",
            manifestDigest: corpusIndexManifestDigest(
              CORPUS_INDEX_MANIFESTS.case_law_v6,
            ),
            status: "serving",
          },
          {
            family: "legislation",
            generation: "legislation_v2",
            cluster: "q09",
            manifestDigest: corpusIndexManifestDigest(
              CORPUS_INDEX_MANIFESTS.legislation_v2,
            ),
            status: "serving",
          },
        ]);
        await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(READER_ROLE)}`));
        expect(
          await readServingCorpusIndexGenerationTx(tx, "case_law"),
        ).toMatchObject({
          status: "ok",
          value: { family: "case_law", generation: "case_law_v6" },
        });
        expect(
          await readServingCorpusIndexGenerationTx(tx, "legislation"),
        ).toMatchObject({
          status: "ok",
          value: { family: "legislation", generation: "legislation_v2" },
        });
        tx.rollback();
      });
    } catch (error) {
      if (!(error instanceof TransactionRollbackError)) {
        throw error;
      }
    }
  });

  test("executes the production legislation rehydration query as the reader role", async () => {
    const legislationDb: LegislationReadDb = async (fn) =>
      await testDb.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(READER_ROLE)}`));
        // SAFETY: the production Postgres transaction supplies the exact
        // select/execute surface exposed by LegislationReadTransaction.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- role-scoped production query census
        return await fn(tx as unknown as LegislationReadTransaction);
      });

    expect(await listStatuteSitemapShardsHandler(legislationDb)).toMatchObject({
      items: [],
    });
    // The read looks the shard's body up as the reader; a shard the index does
    // not list is not served.
    expect(
      await listStatuteSitemapStatutesHandler(
        { country: "cze" },
        legislationDb,
        { admitLiveRead: admitEveryLiveRead },
      ),
    ).toMatchObject({ code: 404 });

    const result = await rehydrateLegislationCandidates({
      body: { query: "reader role census" },
      candidates: [{ id: createSafeId<"legislationDocument">(), score: 1 }],
      generation: "legislation_v2",
      legislationDb,
    });

    expect(result.ranked).toEqual([]);
  });

  /** The seeded court registry, for the reads that rank or chip a court. */
  const readCourtWeights = async () => courtWeightMapFromSeed();

  test("executes list, sitemap, and search projections as the reader role", async () => {
    const caseLawDb = caseLawReaderDb();

    const list = await listDecisionsHandler(
      { country: PUBLIC_COUNTRY },
      caseLawDb,
      // The registry as the seed migration writes it: this census holds the
      // reader role alone, and the loader opens a read of its own. The
      // registry read itself is in the shared-query census below.
      readCourtWeights,
    );
    expect(list).toMatchObject({ items: [] });
    await readPublicDecisionLanguageAlternatesByGroup({
      caseLawDb,
      languageGroupKeys: ["reader-role-census"],
    });

    const shards = await listSitemapShardsHandler(caseLawDb);
    expect(shards).toMatchObject({ items: [] });
    await caseLawDb(async (tx) => {
      await readSitemapDecisionAlternates(tx, {
        country: "CZE",
        languageGroupKeys: ["reader-role-census"],
      });
    });

    // The read looks the file up as the reader before it reads a decision;
    // a month the index does not list is not served.
    const shard = await listSitemapShardDecisionsHandler(
      { country: "cze", year: "2026", month: "08" },
      caseLawDb,
      { admitLiveRead: admitEveryLiveRead },
    );
    expect(shard).toMatchObject({ code: 404 });

    const search = await rehydrateCaseLawCandidates({
      body: { country: PUBLIC_COUNTRY, query: "reader role census" },
      candidates: [{ id: createSafeId<"caseLawDecision">(), score: 1 }],
      caseLawDb,
      // The census exercises the projection under the reader role; the court
      // registry is read by the request, not by this query, and an empty one
      // still ranks every court.
      courtWeights: new Map(),
      generation: "case_law_v3",
    });
    expect(search.ranked).toEqual([]);

    // A generation the final projection builds reads its projection state
    // instead of the projection row, so the census covers both predicates.
    const projectedSearch = await rehydrateCaseLawCandidates({
      body: { country: PUBLIC_COUNTRY, query: "reader role census" },
      candidates: [{ id: createSafeId<"caseLawDecision">(), score: 1 }],
      caseLawDb,
      courtWeights: new Map(),
      generation: "case_law_v6",
    });
    expect(projectedSearch.ranked).toEqual([]);

    // Search reads twice: narrow rows for every candidate it blends, wide
    // rows for the ids the page emits. Both have to clear the reader role.
    const pageRows = await readCaseLawPageDecisionRows({
      body: { country: PUBLIC_COUNTRY, query: "reader role census" },
      caseLawDb,
      generation: "case_law_v3",
      ids: [createSafeId<"caseLawDecision">()],
    });
    expect(pageRows.size).toBe(0);

    const projectedPageRows = await readCaseLawPageDecisionRows({
      body: { country: PUBLIC_COUNTRY, query: "reader role census" },
      caseLawDb,
      generation: "case_law_v6",
      ids: [createSafeId<"caseLawDecision">()],
    });
    expect(projectedPageRows.size).toBe(0);

    const byDocket = await findDecisionIdsByIdentity({
      caseLawDb,
      country: "CZE",
      identity: {
        type: "identifier",
        kind: "docket",
        jurisdiction: "CZE",
        value: "22 Cdo 1/2026",
        family: "22 Cdo 1/2026",
        selector: { kind: "none" },
      },
    });
    expect(byDocket).toEqual([]);
    const byEcli = await findDecisionIdsByIdentity({
      caseLawDb,
      country: undefined,
      identity: {
        type: "identifier",
        kind: "ecli",
        value: "ECLI:CZ:NS:2026:22.CDO.1.2026.1",
      },
    });
    expect(byEcli).toEqual([]);
  });

  test("executes every declared shared-reader query as the reader role", async () => {
    const caseLawDb = caseLawReaderDb();
    const decisionId = createSafeId<"caseLawDecision">();
    const sourceId = createSafeId<"caseLawSource">();
    const exercised = new Set<PublicLawSharedQuery>();

    await testDb.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.CZ_NS,
      name: "Reader role census",
    });
    await testDb.insert(caseLawDecisions).values({
      id: decisionId,
      sourceId,
      caseNumber: "reader-role-census",
      court: "Reader role census",
      country: "CZE",
      language: "cs",
      languageGroupKey: "reader-role-census",
    });

    try {
      const decision = await withRedistributableSubject(
        caseLawDb,
        "pages",
        { kind: "id", id: decisionId },
        async (subject) =>
          await readDecisionHandler({ readCourtWeights, subject }),
      );
      expect(decision).not.toBeNull();
      exercised.add(readDecisionHandler.publicLawSharedQuery);

      await caseLawDb(async (tx) => {
        const resolvedId = resolvedDecisionIdForTesting(decisionId);
        await readDecisionTextColumnWritten(tx, resolvedId);
        exercised.add(readDecisionTextColumnWritten.publicLawSharedQuery);

        await readDecisionAnalysis(tx, resolvedId);
        exercised.add(readDecisionAnalysis.publicLawSharedQuery);

        await readPgFtsBrowseFacets(tx, { excludedSourceIds: [], limit: 10 });
        exercised.add(readPgFtsBrowseFacets.publicLawSharedQuery);

        await readPublicDecisionLanguageAlternatesQuery(tx, [
          "reader-role-census",
        ]);
        exercised.add(
          readPublicDecisionLanguageAlternatesQuery.publicLawSharedQuery,
        );

        await readNonRedistributableCaseLawSourceIdsQuery(tx);
        exercised.add(
          readNonRedistributableCaseLawSourceIdsQuery.publicLawSharedQuery,
        );

        await readCaseLawCorpusStatusQuery(tx, {
          country: PUBLIC_COUNTRY,
          excludedSourceIds: [],
        });
        exercised.add(readCaseLawCorpusStatusQuery.publicLawSharedQuery);

        await readCaseLawCourtActivityQuery(tx, {
          country: PUBLIC_COUNTRY,
          courts: ["Reader role census"],
          excludedSourceIds: [],
          now: new Date(),
        });
        exercised.add(readCaseLawCourtActivityQuery.publicLawSharedQuery);

        await readCaseLawCoverageSourcesQuery(tx, []);
        exercised.add(readCaseLawCoverageSourcesQuery.publicLawSharedQuery);

        expect(await readCaseLawCoverageSummaryQuery(tx)).toEqual({
          message: "Coverage is unavailable",
        });
        exercised.add(readCaseLawCoverageSummaryQuery.publicLawSharedQuery);

        await readCaseLawSourceHealthQuery(tx, []);
        exercised.add(readCaseLawSourceHealthQuery.publicLawSharedQuery);

        await readCaseLawArrivalsQuery(tx, {
          sourceIds: [sourceId],
          now: new Date(),
        });
        exercised.add(readCaseLawArrivalsQuery.publicLawSharedQuery);

        await readNonRedistributableLegislationSourceIdsQuery(tx);
        exercised.add(
          readNonRedistributableLegislationSourceIdsQuery.publicLawSharedQuery,
        );

        await rehydrateCorpusIndexProviderCandidates(tx, {
          generation: "case_law_v3",
          ids: [decisionId],
        });
        exercised.add(
          rehydrateCorpusIndexProviderCandidates.publicLawSharedQuery,
        );
      });

      // Every search and configuration statement, asserted on the rows it
      // returns: a hidden row reads as an empty result, not an error.
      await ensureHeadlineConfiguration();
      const censusIds = newSearchCensusIds();
      await seedSearchCensus(testDb, censusIds);
      try {
        const observed = await caseLawDb(
          async (tx) => await runSearchCensus(tx, exercised),
        );
        expect(observed).toEqual(expectedSearchCensus(censusIds));
      } finally {
        await cleanUpSearchCensus(testDb, censusIds);
      }

      expect([...exercised].toSorted()).toEqual(
        Object.values(PUBLIC_LAW_SHARED_QUERY).toSorted(),
      );
    } finally {
      await testDb
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId));
      await testDb
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, sourceId));
    }
  });

  // The census's assertions hold because the policies let the rows through:
  // without them the same statements succeed and return nothing.
  test("the search census sees no rows once the reader policies are gone", async () => {
    await ensureHeadlineConfiguration();
    const censusIds = newSearchCensusIds();
    await seedSearchCensus(testDb, censusIds);
    let observed: SearchCensusObservation | undefined;
    try {
      await testDb.transaction(async (tx) => {
        for (const relation of SEARCH_CENSUS_RELATIONS) {
          await tx.execute(
            sql.raw(
              `DROP POLICY "public_law_reader_access" ON ${quoted(relation)}`,
            ),
          );
        }
        await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(READER_ROLE)}`));
        observed = await runSearchCensus(
          asTestRaw<CaseLawPublicReadTransaction>(tx),
        );
        tx.rollback();
      });
    } catch (error) {
      if (!(error instanceof TransactionRollbackError)) {
        throw error;
      }
    } finally {
      await cleanUpSearchCensus(testDb, censusIds);
    }

    expect(observed).toMatchObject({
      ftsConfig: undefined,
      courtWeight: undefined,
      caseLawHitIds: [],
      caseLawTotal: 0,
      providerHitIds: [],
      legislationHitIds: [],
    });
  });

  test("preserves the v0.7.22 reader during the rollout window", async () => {
    await testDb.transaction(async (tx) => {
      await tx.execute(
        sql.raw(`SET LOCAL ROLE ${quoted(ROLLOUT_READER_ROLE)}`),
      );
      for (const relation of ROLLOUT_CASE_LAW_WHOLE_RELATIONS) {
        await tx.execute(sql.raw(`SELECT * FROM ${quoted(relation)} LIMIT 0`));
      }
      await tx.execute(
        sql.raw(
          `SELECT ${ROLLOUT_CASE_LAW_SOURCE_COLUMNS.map(quoted).join(", ")} FROM ${quoted(ROLLOUT_CASE_LAW_SOURCE_RELATION)} LIMIT 0`,
        ),
      );
    });
    const legislationRejection: unknown = await testDb
      .transaction(async (tx) => {
        await tx.execute(
          sql.raw(`SET LOCAL ROLE ${quoted(ROLLOUT_READER_ROLE)}`),
        );
        await tx.execute(sql.raw('SELECT "id" FROM "legislation_documents"'));
      })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(legislationRejection).toBeInstanceOf(Error);
    expect(errorMessageChain(legislationRejection)).toContain(
      "permission denied",
    );
    expect(errorMessageChain(legislationRejection)).toContain(
      "legislation_documents",
    );
  });

  test("reads the case-law views and is refused the base table", async () => {
    await testDb.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(READER_ROLE)}`));
      await tx.execute(
        sql.raw('SELECT "id" FROM "case_law_published_decisions" LIMIT 0'),
      );
      await tx.execute(
        sql.raw('SELECT "id" FROM "case_law_unredacted_decisions" LIMIT 0'),
      );
    });
    for (const role of [READER_ROLE, ROLLOUT_READER_ROLE]) {
      const rejection: unknown = await testDb
        .transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL ROLE ${quoted(role)}`));
          await tx.execute(
            sql.raw('SELECT "id" FROM "case_law_decisions" LIMIT 0'),
          );
        })
        .then(() => null)
        .catch((error: unknown) => error);
      expect(rejection).toBeInstanceOf(Error);
      expect(errorMessageChain(rejection)).toContain("permission denied");
      expect(errorMessageChain(rejection)).toContain("case_law_decisions");
    }
  });

  test("has SELECT policies for required relations and only declared relations", async () => {
    const result = await testDb.execute<{ tablename: string }>(sql`
      SELECT tablename
      FROM pg_policies
      WHERE schemaname = 'public'
        AND ${READER_ROLE} = ANY (roles)
        AND cmd = 'SELECT'
      ORDER BY tablename
    `);

    const policies = result.rows.map(({ tablename }) => tablename);
    const views = await testDb.execute<{ relation: string }>(sql`
      SELECT relname AS relation FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind = 'v'
    `);
    const viewRelations = new Set(views.rows.map(({ relation }) => relation));
    const requiredRelations = declaredColumnPairs
      .filter(({ grant }) => grant === "required")
      .map(({ relation }) => relation);
    const policyRelations = requiredRelations.filter(
      (relation) => !viewRelations.has(relation),
    );
    const declaredRelations = Object.keys(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION);
    expect(
      policyRelations.filter((relation) => !policies.includes(relation)),
    ).toEqual([]);
    expect(
      policies.filter((relation) => !declaredRelations.includes(relation)),
    ).toEqual([]);
    expect(policies.filter((relation) => viewRelations.has(relation))).toEqual(
      [],
    );
  });

  test("keeps the previous reader policies during rollout", async () => {
    const result = await testDb.execute<{ tablename: string }>(sql`
      SELECT tablename
      FROM pg_policies
      WHERE schemaname = 'public'
        AND ${ROLLOUT_READER_ROLE} = ANY (roles)
        AND cmd = 'SELECT'
      ORDER BY tablename
    `);

    expect(result.rows.map(({ tablename }) => tablename)).toEqual(
      [...ROLLOUT_CASE_LAW_RELATIONS].toSorted(),
    );
  });
});

type EffectiveSelectGrants = {
  tables: Set<string>;
  columns: Map<string, Set<string>>;
};

const stripLineComments = (contents: string): string =>
  contents
    .split(/\r?\n/u)
    .map((line) => {
      const commentStart = line.indexOf("--");
      return commentStart === -1 ? line : line.slice(0, commentStart);
    })
    .join("\n");

const identifiers = (list: string): string[] =>
  list.split(",").map((entry) =>
    entry
      .trim()
      .replaceAll('"', "")
      .replace(/^public\./u, ""),
  );

const STATEMENT_PATTERN =
  /^(?<verb>GRANT|REVOKE) SELECT(?: \((?<columns>[^)]+)\))? ON (?:TABLE )?(?<tables>(?:(?:"public"|public)\.)?(?:"[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*)(?:, (?:(?:"public"|public)\.)?(?:"[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*))*) (?:TO|FROM) "?(?<role>stella_(?:caselaw_reader|public_law_reader))"?$/iu;
const READER_SELECT_STATEMENT_PATTERN = /^(?:GRANT|REVOKE) SELECT\b/iu;
const READER_ROLE_NAME_PATTERN =
  /\bstella_(?:caselaw_reader|public_law_reader)\b/iu;

const foldReaderSelectGrants = (
  sqlSources: readonly string[],
  readerRole: string,
): EffectiveSelectGrants => {
  const effective: EffectiveSelectGrants = {
    tables: new Set(),
    columns: new Map(),
  };
  for (const source of sqlSources) {
    for (const raw of stripLineComments(source).split(";")) {
      const statement = raw.replaceAll(/\s+/gu, " ").trim();
      const match = STATEMENT_PATTERN.exec(statement);
      if (match?.groups === undefined) {
        if (
          READER_SELECT_STATEMENT_PATTERN.test(statement) &&
          READER_ROLE_NAME_PATTERN.test(statement)
        ) {
          throw new Error(`Unsupported reader SELECT statement: ${statement}`);
        }
        continue;
      }
      if (match.groups["role"] !== readerRole) {
        continue;
      }
      const granting = match.groups["verb"]?.toUpperCase() === "GRANT";
      const tables = identifiers(match.groups["tables"] ?? "");
      const columnList = match.groups["columns"];
      for (const table of tables) {
        if (columnList === undefined) {
          if (granting) {
            effective.tables.add(table);
          } else {
            effective.tables.delete(table);
          }
          continue;
        }
        const columns = effective.columns.get(table) ?? new Set<string>();
        for (const column of identifiers(columnList)) {
          if (granting) {
            columns.add(column);
          } else {
            columns.delete(column);
          }
        }
        if (columns.size === 0) {
          effective.columns.delete(table);
        } else {
          effective.columns.set(table, columns);
        }
      }
    }
  }
  return effective;
};

const sortedColumns = (grants: EffectiveSelectGrants) =>
  Object.fromEntries(
    [...grants.columns.entries()]
      .toSorted(([a], [b]) => getCollator("en").compare(a, b))
      .map(([table, columns]) => [table, [...columns].toSorted()]),
  );

describe("public-law reader migrations", () => {
  const GRANT_STAGES = [
    "initial",
    "later",
    "listing",
    "textAvailability",
  ] as const;
  test.each(GRANT_STAGES)(
    "%s committed decision-view grants match their stage registry",
    (stage) => {
      const migrations = readdirSync(DRIZZLE_DIR, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) =>
          nodePath.resolve(DRIZZLE_DIR, entry.name, "migration.sql"),
        )
        .filter((path) => existsSync(path))
        .toSorted()
        .map((path) => readFileSync(path, "utf-8"))
        .filter((source) =>
          source.includes("-- generated case-law decision view grants: start"),
        );
      expect(migrations).toHaveLength(GRANT_STAGES.length);
      const migration =
        migrations.at(GRANT_STAGES.indexOf(stage)) ??
        panic("Grant migration not found");
      const startMarker = "-- generated case-law decision view grants: start";
      const endMarker = "-- generated case-law decision view grants: end";
      const start = migration.indexOf(startMarker) + startMarker.length;
      const end = migration.indexOf(endMarker);
      expect(end).toBeGreaterThan(start);
      const statements = migration
        .slice(start, end)
        .replaceAll("--> statement-breakpoint", "")
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean);
      const expected = caseLawDecisionViewGrantStatements(stage);

      expect(statements).toEqual(expected);
      expect(statements.join("\n")).not.toContain('"text_state"');
      if (stage === "initial") {
        expect(statements.join("\n")).not.toContain('"extraction_warnings"');
      } else {
        expect(statements.join("\n")).toContain('"extraction_warnings"');
      }
      expect(expected).toHaveLength(
        Object.keys(CASE_LAW_DECISION_VIEW_SELECT_GRANTS_BY_STAGE[stage])
          .length,
      );
      for (const statement of statements) {
        for (const view of CASE_LAW_DECISION_VIEWS) {
          expect(statement).toContain(`"${view}"`);
        }
      }
    },
  );

  // The attestation's bounds, held against what the migrations grant: every
  // required column, nothing beyond required plus permitted, and no table-wide
  // grant. A permitted column may be granted or not; one whose read has gone
  // away stays granted until a later release revokes it.
  test("effective grants lie between the required and the declared columns", () => {
    const sources = readdirSync(DRIZZLE_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) =>
        nodePath.resolve(DRIZZLE_DIR, entry.name, "migration.sql"),
      )
      .filter((path) => existsSync(path))
      .toSorted()
      .map((path) => readFileSync(path, "utf-8"));

    const grants = foldReaderSelectGrants(sources, READER_ROLE);
    const granted = new Set(
      [...grants.columns.entries()].flatMap(([relation, columns]) =>
        [...columns].map((column) => `${relation}.${column}`),
      ),
    );
    const pairs = publicLawColumnPairs(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION);
    const declared = new Set(
      pairs.map(({ relation, column }) => `${relation}.${column}`),
    );
    const required = pairs
      .filter(({ grant }) => grant === "required")
      .map(({ relation, column }) => `${relation}.${column}`);

    expect([...grants.tables]).toEqual([]);
    expect(required.filter((column) => !granted.has(column))).toEqual([]);
    expect([...granted].filter((column) => !declared.has(column))).toEqual([]);
  });

  test("keeps the legacy reader on the published views, not the base table", () => {
    const sources = readdirSync(DRIZZLE_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) =>
        nodePath.resolve(DRIZZLE_DIR, entry.name, "migration.sql"),
      )
      .filter((path) => existsSync(path))
      .toSorted()
      .map((path) => readFileSync(path, "utf-8"));

    const grants = foldReaderSelectGrants(sources, ROLLOUT_READER_ROLE);

    expect([...grants.tables].toSorted()).toEqual(
      [...ROLLOUT_CASE_LAW_WHOLE_RELATIONS].toSorted(),
    );
    expect(sortedColumns(grants)).toEqual({
      [ROLLOUT_CASE_LAW_SOURCE_RELATION]: [
        ...ROLLOUT_CASE_LAW_SOURCE_COLUMNS,
      ].toSorted(),
    });
  });

  test("a later REVOKE undoes table and column grants", () => {
    const grants = foldReaderSelectGrants(
      [
        `GRANT SELECT ON TABLE "a", "b" TO stella_public_law_reader;
         GRANT SELECT (x, y) ON TABLE "c" TO stella_public_law_reader;`,
        `REVOKE SELECT ON TABLE "b" FROM stella_public_law_reader;
         REVOKE SELECT (y) ON TABLE "c" FROM stella_public_law_reader;`,
      ],
      READER_ROLE,
    );

    expect([...grants.tables].toSorted()).toEqual(["a"]);
    expect(sortedColumns(grants)).toEqual({ c: ["x"] });
  });

  test("rejects reader SELECT syntax outside the audited grammar", () => {
    expect(() =>
      foldReaderSelectGrants(
        [
          "GRANT SELECT ON ALL TABLES IN SCHEMA public TO stella_public_law_reader;",
        ],
        READER_ROLE,
      ),
    ).toThrow("Unsupported reader SELECT statement");
    expect(() =>
      foldReaderSelectGrants(
        ['GRANT SELECT ON TABLE "a" TO other_role, stella_public_law_reader;'],
        READER_ROLE,
      ),
    ).toThrow("Unsupported reader SELECT statement");
    expect(() =>
      foldReaderSelectGrants(
        ['GRANT SELECT ON TABLE "a" TO GROUP stella_public_law_reader;'],
        READER_ROLE,
      ),
    ).toThrow("Unsupported reader SELECT statement");
  });
});
