import { Result } from "better-result";
import { SQL } from "bun";
import { describe, expect, expectTypeOf, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import { fileURLToPath } from "node:url";

import { defaultConfig, initialBatchState } from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";

import { ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL } from "@/api/lib/billing/settlement-account-backfill";
import { PREVIOUS_FALLBACK_DECISION_INDEX } from "@/api/lib/case-law/fallback-decision-identity-constants";
import { PROVISION_STATE_BACKFILL_STEPS } from "@/api/lib/case-law/provision-state-backfill/backfill";

import {
  loadGateHealthConfig,
  readOnlineIndexConfig,
} from "../env-online-index";
import { REWRITTEN_MIGRATION_INDEXES } from "../lib/db/migration-history";
import { PG_ERROR } from "../lib/pg-error";
import { ACCOUNT_AUDIT_CONSTRAINT_VALIDATION } from "./account-audit-constraint-validation";
import { BackfillHeldError } from "./backfill-runtime";
import {
  CASE_LAW_IDENTIFIER_RETRY_CONSTRAINT_VALIDATION,
  CASE_LAW_IDENTIFIER_RETRY_CONSTRAINTS,
} from "./case-law-identifier-retry-constraint-validation";
import {
  CASE_LAW_SITEMAP_PACKING_ENROLLMENT,
  CASE_LAW_SITEMAP_RANGE_ENROLLMENT,
} from "./case-law-sitemap-packing-enrollment";
import { CASE_LAW_UOHS_INSTANCE_BACKFILL } from "./case-law-uohs-instance-backfill";
import {
  CLIENT_INVOICE_TENANT_KEY,
  INVOICE_TENANT_KEY,
} from "./client-invoice-backfill";
import { CORPUS_PROJECTION_CLEANUP_STALL_REPAIR } from "./corpus-projection-cleanup-stall-repair";
import { CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR } from "./corpus-projection-delete-receipt-repair";
import {
  createDecisionDateCeilingRepair,
  DECISION_DATE_CEILING_REPAIR,
} from "./decision-date-ceiling-repair";
import { FUNCTION_DEPENDENT_INDEX_REINDEXES } from "./function-dependent-index-reindex";
import { HIGH_VOLUME_TABLES } from "./high-volume-tables";
import { IMPORT_PROVENANCE_CONSTRAINT_VALIDATIONS } from "./import-provenance-constraint-validation";
import {
  LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS,
  LIBRARY_USAGE_ORGANIZATION_KEYS,
} from "./library-usage-org-keys";
import type { MigrationTimingRecord } from "./migration-timing";
import type { OnlineIndexDeclaration, TenantKey } from "./online-ddl";
import {
  createUngatedTableGateForTests,
  declaresOnlineBuild,
  OnlineConstraintViolatedError,
} from "./online-ddl";
import { createOnlineIndexHold } from "./online-index-gate";
import type { OnlineIndexGateOptions } from "./online-index-gate";
import { neededRepairNames } from "./online-migration-connection";
import type {
  OnlineMigrationConnection,
  OnlineMigrationPool,
  OnlineRepair,
  OnlineRepairCompletion,
  OnlineRepairNeeds,
} from "./online-migration-connection";
import { REQUIRED_REPAIRS } from "./online-migration-registry";
import { assertOnlineRepairRehearsalCoverage } from "./online-migration-rehearsal-guard";
import type { OnlineRepairRehearsalRecord } from "./online-migration-rehearsal-guard";
import {
  ensureOnlineIndexValid,
  EXPRESSION_STATISTICS_MIN_INDEX_BYTES,
  ONLINE_CONSTRAINT_VALIDATIONS,
  ONLINE_INDEX_REPLACEMENTS,
  ONLINE_MIGRATION_INDEX_CUTOVERS,
  ONLINE_MIGRATION_INDEXES,
  ONLINE_MIGRATION_REPAIRS,
  OnlineCompletionReadError,
  type OnlineMigrationStartupReport,
  type OnlineRepairOptions,
  pendingOnlineUnitKey,
  reportOnlineMigrations as reportOnlineMigrationsWithOwnership,
  runNextPendingOnlineUnit,
  runOnlineMigrations as runOnlineMigrationsWithGate,
  SETTLED_REPAIRS_STATE,
} from "./online-migrations";
import { ONLINE_SCOPE, onlineStepLifecycle } from "./online-step-lifecycle";
import {
  EXECUTABLE_ONLINE_UNIQUE_INDEX_NAMES,
  type ExecutableOnlineUniqueIndexName,
  FALLBACK_DECISION_UNIQUE_INDEXES,
  ONLINE_UNIQUE_INDEX_VALIDATION_DEFINITIONS,
  onlineUniqueIndexDefinition,
} from "./online-unique-indexes";
import { ORGANIZATION_AI_INSTRUCTIONS_CONSTRAINT_VALIDATIONS } from "./organization-ai-instructions-constraint-validation";
import { drainPendingOnlineUnits } from "./pending-online-drain";
import { isPendingRowRepair } from "./pending-row-backfill";
import { SANCTIONS_MONITORING_CONSTRAINT_VALIDATIONS } from "./sanctions-monitoring-constraint-validation";
import { caseLawPolarityRules } from "./schema/case-law";
import {
  SKILL_GRANT_TENANT_KEY,
  skillGrantKeyRepair,
} from "./skill-grant-backfill";
import { USER_LOCALE_CONSTRAINT_VALIDATION } from "./user-locale-constraint-validation";

const testClock = () => Date.parse("2026-10-01T12:00:00.000Z");
const healthyIndexGate = {
  config: {
    ...readOnlineIndexConfig({}),
    health: { ...defaultConfig, busyWindows: [] },
  },
  clock: testClock,
  ebs: {
    type: "reader",
    read: async () => ({
      indicator: "ebs_balance",
      kind: "normal",
      value: 100,
      threshold: 70,
      observedAt: new Date(testClock()).toISOString(),
      reason: "Injected balance",
    }),
  },
  log: () => undefined,
} satisfies OnlineIndexGateOptions;
const heldIndexGate = {
  ...healthyIndexGate,
  ebs: {
    type: "reader",
    read: async () => ({
      indicator: "ebs_balance",
      kind: "unknown",
      value: null,
      threshold: 70,
      observedAt: null,
      reason: "Injected unavailable metric",
    }),
  },
} satisfies OnlineIndexGateOptions;
const reserveHealthyObserver =
  async (): Promise<OnlineMigrationConnection> => ({
    execute: async () => undefined,
    query: async (query) => {
      if (query.includes("pg_blocking_pids")) {
        return [];
      }
      if (query.includes("pg_backend_pid() AS pid")) {
        return [{ pid: 2, database: "test" }];
      }
      if (query.includes('"stateAgeMs"')) {
        return [];
      }
      if (query.includes("ageMs")) {
        return [{ ageMs: 0, observedAt: new Date(testClock()).toISOString() }];
      }
      return [
        { active: false, observedAt: new Date(testClock()).toISOString() },
      ];
    },
    release: () => undefined,
  });
const runOnlineMigrations = async (
  pool: Parameters<typeof runOnlineMigrationsWithGate>[0],
  options: Partial<OnlineRepairOptions> & Pick<OnlineRepairOptions, "repairs">,
) =>
  await runOnlineMigrationsWithGate(pool, {
    indexGate: healthyIndexGate,
    timing: { clock: () => 0, emit: () => undefined },
    ...options,
    reserveObserver: reserveHealthyObserver,
  });

const reportOnlineMigrations = async (
  ...args: Parameters<typeof reportOnlineMigrationsWithOwnership>
): Promise<OnlineMigrationStartupReport> => {
  const outcome = await reportOnlineMigrationsWithOwnership(...args);
  switch (outcome.type) {
    case "validated":
      return outcome.report;
    case "migrator_active":
      throw new TypeError("Expected startup validation ownership");
    default:
      outcome satisfies never;
      throw new TypeError("Unknown validation ownership");
  }
};

/** Every tenant key a registered repair installs. */
const TENANT_KEYS: readonly TenantKey[] = [
  INVOICE_TENANT_KEY,
  ...LIBRARY_USAGE_ORGANIZATION_KEYS,
  SKILL_GRANT_TENANT_KEY,
];

/** PostgreSQL's error for a statement that ran past `statement_timeout`. */
const statementTimeout = () =>
  new SQL.PostgresError("canceling statement due to statement timeout", {
    code: "ERR_POSTGRES_SERVER_ERROR",
    errno: PG_ERROR.QUERY_CANCELED,
    detail: "",
    hint: "",
    severity: "ERROR",
  });

/** The budget a repair's completion probe runs under before a walk. */
const PROBE_BUDGET_SQL = `SET statement_timeout = '${String(loadGateHealthConfig().readTimeoutMs)}ms'`;

/** A statement that opens, ends or marks a transaction, sent as text. */
const TRANSACTION_CONTROL_SQL =
  /^\s*(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE)\b/iu;

/**
 * A probe that ran out of its budget ends no transaction, since the walk's
 * session holds none: the next statement puts the walk's budget back.
 */
const expectTimedOutProbeRestoresBudget = (statements: readonly string[]) => {
  expect(statements.at(statements.indexOf(PROBE_BUDGET_SQL) + 1)).toBe(
    "SET statement_timeout = '0'",
  );
  expect(
    statements.filter((statement) => TRANSACTION_CONTROL_SQL.test(statement)),
  ).toEqual([]);
};

/** Relations a catalog statement may read. */
const CATALOG_RELATION = /^(?:pg_catalog\.\w+|drizzle\.__drizzle_migrations)$/u;
/**
 * Whole statements that read no relation: session settings and the online
 * lock, with their literals emptied.
 */
const SESSION_STATEMENT =
  /^(?:SET\s+\w+\s*(?:=|TO)\s*(?:''|\w+)|SHOW\s+\w+|SELECT\s+(?:pg_try_advisory_lock\(hashtext\(''\)\)\s+AS\s+\w+|pg_advisory_unlock\(hashtext\(''\)\)|current_setting\(''\)\s+AS\s+\w+|set_config\('',\s*\$\d+,\s*(?:true|false)\)))$/iu;
/** Where a FROM list ends at its own depth. */
const FROM_LIST_END =
  /^(?:WHERE|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|ON|USING|GROUP|ORDER|LIMIT|OFFSET|HAVING|WINDOW|UNION|EXCEPT|INTERSECT|FOR|RETURNING)\b/iu;

/** The items of every FROM list, split on the list's own commas. */
const fromItems = (text: string): string[] =>
  [...text.matchAll(/\bFROM\b/giu)].flatMap(({ index }) => {
    const items = [""];
    let depth = 0;
    for (let at = index + "FROM".length; at < text.length; at += 1) {
      const char = text.charAt(at);
      if (depth === 0) {
        if (char === ")" || char === ";") {
          break;
        }
        if (char === ",") {
          items.push("");
          continue;
        }
        if (
          /\s/u.test(char) &&
          FROM_LIST_END.test(text.slice(at).trimStart())
        ) {
          break;
        }
      }
      if (char === "(") {
        depth += 1;
      }
      if (char === ")") {
        depth -= 1;
      }
      items[items.length - 1] += char;
    }
    return items.map((item) => item.trim());
  });

/**
 * Whether a statement reads the catalog or the session only. It is one
 * statement; every FROM item and JOIN target is a catalog relation (or a
 * subquery, which this check reads too); every function it calls with a
 * schema is a catalog one; and every other qualified name is a catalog one
 * or a column of an alias the statement defines. A statement that names no
 * relation must be a whole session statement.
 */
const isCatalogStatement = (statement: string): boolean => {
  // A literal names a relation only as text, as a regclass cast does.
  const text = statement.replaceAll(/'(?:[^']|'')*'/gu, "''").trim();
  if (/;\s*\S/u.test(text)) {
    return false;
  }
  const relations = [
    ...fromItems(text),
    ...[...text.matchAll(/\bJOIN\s+([^\s()]+)/giu)].map(
      ([, relation]) => relation ?? "",
    ),
  ].filter((item) => !item.startsWith("("));
  if (relations.length === 0) {
    return SESSION_STATEMENT.test(text);
  }
  const aliases = new Set(
    [
      ...text.matchAll(
        /(?:\b(?:FROM|JOIN)\s+[\w.]+|\))\s+(?:AS\s+)?(?!(?:WHERE|ON|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|GROUP|ORDER|LIMIT|UNION|AND|OR)\b)(\w+)/giu,
      ),
    ].map(([, alias]) => alias ?? ""),
  );
  return (
    relations.every((relation) =>
      CATALOG_RELATION.test(relation.split(/\s/u).at(0) ?? ""),
    ) &&
    [...text.matchAll(/\b(\w+)\.(\w+)\s*(\()?/gu)].every(
      ([qualified, schema, , call]) =>
        schema === "pg_catalog" ||
        (call === undefined &&
          (aliases.has(schema ?? "") ||
            CATALOG_RELATION.test(qualified.trim()))),
    )
  );
};

/** A repair's completion as the harness's database reads it. */
const completionOf = async (
  harness: ReturnType<typeof createHarness>,
  repair: OnlineRepair,
): Promise<OnlineRepairCompletion> => {
  const connection = await harness.pool.reserve();
  try {
    return await repair.readCompletion(connection);
  } finally {
    connection.release();
  }
};

const CREATE_INDEX_FRAGMENT = "CREATE INDEX CONCURRENTLY";
const DROP_INDEX_FRAGMENT = "DROP INDEX CONCURRENTLY";
const REINDEX_FRAGMENT = "REINDEX INDEX CONCURRENTLY";
const REPORT_EXPORT_INDEX = "report_exports_workspace_requester_created_idx";
const CREDENTIAL_INDEX = "account_credential_singleton_uidx";
const CHAT_RUN_INDEX = "chat_turns_org_run_id_uidx";
const SOURCE_DOCUMENT_INDEX = "case_law_decisions_source_document_idx";
const [
  { name: FALLBACK_IDENTITY_INDEX_NAME },
  { name: FALLBACK_CONTENT_INDEX_NAME },
] = FALLBACK_DECISION_UNIQUE_INDEXES;
const LEGACY_SOURCE_CASE_INDEX = "case_law_decisions_source_case_lang_idx";
const DOCUMENT_DATE_INDEX =
  "case_law_decisions_document_open_outstanding_date_idx";
const LEGACY_DOCUMENT_DATE_INDEX =
  "case_law_decisions_document_pending_date_idx";
const ACCOUNT_INDEX = "account_provider_account_id_uidx";
const LEGACY_ACCOUNT_INDEX = "account_issuer_account_id_uidx";
const FILTER_INDEX_CUTOVER = ONLINE_MIGRATION_INDEX_CUTOVERS.at(0);
if (!FILTER_INDEX_CUTOVER) {
  throw new TypeError("Expected the filter index cutover");
}
const FILTER_INDEX = FILTER_INDEX_CUTOVER.final.name;
const FILTER_INDEX_REPLACEMENT = FILTER_INDEX_CUTOVER.staged.name;
const DECISION_DATE_CONSTRAINT = "case_law_decisions_decision_date_bounds";
const VALIDATE_CONSTRAINT_FRAGMENT = `VALIDATE CONSTRAINT "${DECISION_DATE_CONSTRAINT}"`;
const DELETE_RECEIPT_CONSTRAINT =
  "corpus_index_projection_intents_delete_receipt_paired";
const VALIDATE_DELETE_RECEIPT_FRAGMENT = `VALIDATE CONSTRAINT "${DELETE_RECEIPT_CONSTRAINT}"`;
const POLARITY_RULE_TABLE = getTableName(caseLawPolarityRules);
/** A pooled session's own timeout, not the role default. */
const SESSION_STATEMENT_TIMEOUT = "30s";
const SESSION_LOCK_TIMEOUT = "5s";
const RESTORED_SESSION_TIMEOUT = `SELECT set_config('statement_timeout', $1, false)\n-- params ${JSON.stringify([SESSION_STATEMENT_TIMEOUT])}`;
const CLEANUP_STALL_CONSTRAINTS = [
  "corpus_index_projection_intents_status_values",
  "corpus_index_projection_intents_status_shape",
  "corpus_index_projection_intents_delete_reissues_nonnegative",
] as const;

describe("online migrations", () => {
  test("analyzes each table once whose large expression indexes lack statistics", async () => {
    const harness = createHarness({
      expressionIndexesWithoutStatistics: [
        { name: "keys_match_key_idx", tableName: "keys" },
        { name: "keys_other_match_key_idx", tableName: "keys" },
        { name: "names_match_key_idx", tableName: "names" },
      ],
    });
    expect(await runOnlineMigrations(harness.pool, { repairs: [] })).toEqual({
      type: "complete",
    });
    const analyzes = harness.statements.filter((statement) =>
      statement.startsWith("ANALYZE "),
    );
    expect(analyzes).toEqual([
      'ANALYZE public."keys"',
      'ANALYZE public."names"',
    ]);
    const census = harness.statements.find((statement) =>
      statement.includes('AS "tableName"'),
    );
    expect(census).toContain(
      `-- params [${EXPRESSION_STATISTICS_MIN_INDEX_BYTES},null]`,
    );
  });

  test("analyzes nothing when every large expression index has statistics", async () => {
    const harness = createHarness();
    await runOnlineMigrations(harness.pool, { repairs: [] });
    expect(
      harness.statements.filter((statement) =>
        statement.startsWith("ANALYZE "),
      ),
    ).toEqual([]);
  });

  test.each(ONLINE_MIGRATION_REPAIRS)(
    "the default harness reports $name complete",
    async (repair) => {
      const harness = createHarness();
      const connection = await harness.pool.reserve();
      expect(await repair.readCompletion(connection)).toEqual({
        type: "complete",
      });
      connection.release();
    },
  );

  test("the online runner does not rebuild the retired docket-only fallback index", () => {
    expect(
      ONLINE_MIGRATION_INDEXES.some(
        ({ name }) => name === PREVIOUS_FALLBACK_DECISION_INDEX,
      ),
    ).toBe(false);
    expect(
      ONLINE_INDEX_REPLACEMENTS.flatMap(
        ({ replacementNames }) => replacementNames,
      ),
    ).not.toContain(PREVIOUS_FALLBACK_DECISION_INDEX);
  });

  test("registers the identifier retry shape for bounded online validation", () => {
    expect(ONLINE_MIGRATION_REPAIRS).toContain(
      CASE_LAW_IDENTIFIER_RETRY_CONSTRAINT_VALIDATION,
    );
    expect(ONLINE_CONSTRAINT_VALIDATIONS).toContain(
      CASE_LAW_IDENTIFIER_RETRY_CONSTRAINTS[0],
    );
  });

  test("keeps executable and validation-only unique indexes in their roles", () => {
    expectTypeOf(
      onlineUniqueIndexDefinition(
        EXECUTABLE_ONLINE_UNIQUE_INDEX_NAMES.CONTACTS_ORG_ID_UNIQUE,
      ),
    ).toExtend<OnlineIndexDeclaration>();
    expectTypeOf<"case_law_decisions_slug_uidx">().not.toExtend<ExecutableOnlineUniqueIndexName>();

    const validationNames = new Set(
      ONLINE_UNIQUE_INDEX_VALIDATION_DEFINITIONS.map(({ name }) => name),
    );
    const rewrittenUniqueNames = REWRITTEN_MIGRATION_INDEXES.filter(
      ({ isUnique }) => isUnique,
    ).map(({ name }) => name);
    expect(rewrittenUniqueNames.length).toBeGreaterThan(0);
    expect(
      rewrittenUniqueNames.filter((name) => !validationNames.has(name)),
    ).toEqual([]);
  });

  const startupIndex = ONLINE_MIGRATION_INDEXES.find(
    ({ name }) => name === REPORT_EXPORT_INDEX,
  );
  if (!startupIndex) {
    throw new TypeError("Expected startup fixture index");
  }

  const startupMigration = startupIndex.introducedBy;
  if (typeof startupMigration !== "string") {
    throw new TypeError("Expected migration-owned startup fixture");
  }

  test.each([
    { label: "missing", state: undefined },
    { label: "invalid", state: false },
    { label: "not ready", state: { isValid: true, isReady: false } },
  ])(
    "reports a newest-set $label index and rejects the same older step",
    async ({ state }) => {
      const pendingNewest = createHarness({
        newestAppliedMigration: startupMigration,
        indexStates: { [startupIndex.name]: [state] },
      });
      expect(await reportOnlineMigrations(pendingNewest.pool)).toEqual({
        newestAppliedMigration: startupMigration,
        pending: [
          {
            kind: "index",
            name: startupIndex.name,
            introducedBy: startupMigration,
          },
        ],
      });
      expect(pendingNewest.released()).toBe(true);
      expect(
        pendingNewest.statements.some((statement) =>
          statement.includes("SELECT pg_advisory_lock("),
        ),
      ).toBe(false);
      expect(
        pendingNewest.statements.some(
          (statement) =>
            statement.includes(CREATE_INDEX_FRAGMENT) ||
            statement.includes(REINDEX_FRAGMENT),
        ),
      ).toBe(false);
      const pendingOlder = createHarness({
        indexStates: { [startupIndex.name]: [state] },
      });
      expect(
        await rejectionOf(reportOnlineMigrations(pendingOlder.pool)),
      ).toMatchObject({
        message: expect.stringContaining(
          `Online index ${startupIndex.name} introduced by ${startupMigration} is not complete`,
        ),
      });
    },
  );

  test.each([true, false])(
    "rejects a definition mismatch even for the newest set (valid=%s)",
    async (isValid) => {
      const harness = createHarness({
        newestAppliedMigration: startupMigration,
        indexStates: {
          [startupIndex.name]: [
            {
              isValid,
              definitionBody: "ON public.report_exports USING btree (id)",
            },
          ],
        },
      });
      expect(
        await rejectionOf(reportOnlineMigrations(harness.pool)),
      ).toMatchObject({
        message: expect.stringContaining(
          `Required migration index ${startupIndex.name} has an unexpected definition`,
        ),
      });
    },
  );

  test("code-owned index artifact reports its source owner", async () => {
    const index = ONLINE_MIGRATION_INDEXES.find(
      ({ introducedBy }) => typeof introducedBy !== "string",
    );
    if (!index || typeof index.introducedBy === "string") {
      throw new TypeError("Expected code-owned index fixture");
    }
    const harness = createHarness({
      artifacts: {
        [index.name]: [{ name: `${index.name}_ccnew`, isValid: true }],
      },
    });
    expect(
      await rejectionOf(reportOnlineMigrations(harness.pool)),
    ).toMatchObject({
      message: `Required migration index ${index.name} owned by ${index.introducedBy.owner} has a valid reindex artifact`,
    });
  });

  test.each([true, false])(
    "validates reindex artifacts before classifying pending work (valid=%s)",
    async (isValid) => {
      const artifacts = {
        [startupIndex.name]: [{ name: `${startupIndex.name}_ccnew`, isValid }],
      };
      const newest = createHarness({
        newestAppliedMigration: startupMigration,
        artifacts,
      });
      if (isValid) {
        expect(
          await rejectionOf(reportOnlineMigrations(newest.pool)),
        ).toMatchObject({
          message: expect.stringContaining("has a valid reindex artifact"),
        });
      } else {
        expect((await reportOnlineMigrations(newest.pool)).pending).toEqual([
          {
            kind: "index",
            name: startupIndex.name,
            introducedBy: startupMigration,
          },
        ]);
      }
      const older = createHarness({ artifacts });
      expect(
        await rejectionOf(reportOnlineMigrations(older.pool)),
      ).toMatchObject({
        message: expect.stringContaining(
          isValid
            ? "has a valid reindex artifact"
            : `introduced by ${startupMigration} is not complete`,
        ),
      });
    },
  );

  /**
   * The class guard. A repair's completion reads shared rows that every
   * running task already serves, and its cost grows with them, so startup
   * reads none: on a busy database such a read outlasts the boot budget and the task
   * never starts. Every statement outside an allowlist of catalog and
   * session statements is cancelled here as that budget cancels it, however
   * it names its table; startup validates anyway, having sent none.
   */
  test("startup reads only the catalog, so no repair's rows can stop boot", async () => {
    expectTypeOf(reportOnlineMigrationsWithOwnership).parameters.toEqualTypeOf<
      [OnlineMigrationPool]
    >();
    const harness = createHarness();
    const cancelled: string[] = [];
    const cancelTableReads = (
      connection: OnlineMigrationConnection,
    ): OnlineMigrationConnection => {
      const cancel = (query: string) => {
        if (!isCatalogStatement(query)) {
          cancelled.push(query);
          throw Object.assign(
            new Error("canceling statement due to statement timeout"),
            { code: PG_ERROR.QUERY_CANCELED },
          );
        }
      };
      return {
        ...connection,
        execute: async (query, params) => {
          cancel(query);
          await connection.execute(query, params);
        },
        query: async (query, params) => {
          cancel(query);
          return await connection.query(query, params);
        },
      };
    };
    expect(
      await reportOnlineMigrations({
        reserve: async () => cancelTableReads(await harness.pool.reserve()),
      }),
    ).toEqual({
      newestAppliedMigration: "99999999999999_later_release",
      pending: [],
    });
    expect(cancelled).toEqual([]);
    expect(harness.released()).toBe(true);
    // The same cancellation stops the registered repairs that read rows, so
    // the check above is not vacuous.
    const connection = cancelTableReads(await harness.pool.reserve());
    const stopped = (
      await Promise.all(
        ONLINE_MIGRATION_REPAIRS.map(async (repair) =>
          (await Result.tryPromise(
            async () => await repair.readCompletion(connection),
          ).then((read) => read.isErr()))
            ? [repair.name]
            : [],
        ),
      )
    ).flat();
    expect(stopped).toContain(CASE_LAW_UOHS_INSTANCE_BACKFILL.name);
    // A table read is outside the allowlist however the statement names it.
    for (const statement of [
      "SELECT 1 FROM case_law_decisions LIMIT 1",
      "SELECT name FROM drizzle.__drizzle_migrations JOIN chat_turns ON true",
      "SELECT 1 FROM pg_catalog.pg_class c, public.case_law_decisions d",
      "SELECT 1 FROM pg_catalog.pg_class c, case_law_decisions",
      "SELECT 1 FROM pg_catalog.pg_class WHERE relname IN (SELECT name FROM chat_turns)",
      "SELECT public.read_every_row() AS rows",
      "SELECT public.read_every_row() FROM pg_catalog.pg_class public",
      "SET statement_timeout = '5s'; SELECT 1 FROM case_law_decisions",
      "SELECT current_setting('statement_timeout') AS timeout; DELETE FROM chat_turns",
      "SHOW statement_timeout, (SELECT 1 FROM chat_turns)",
    ]) {
      expect({ statement, catalog: isCatalogStatement(statement) }).toEqual({
        statement,
        catalog: false,
      });
    }
    for (const statement of [
      "SET statement_timeout = '5s'",
      "SHOW statement_timeout",
      "SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = 'public.chat_turns'::regclass",
    ]) {
      expect({ statement, catalog: isCatalogStatement(statement) }).toEqual({
        statement,
        catalog: true,
      });
    }
  });

  test("walks only the repairs it is passed, never the registry", async () => {
    const { name } = ACCOUNT_AUDIT_CONSTRAINT_VALIDATION;
    expect(ONLINE_MIGRATION_REPAIRS).toContain(
      ACCOUNT_AUDIT_CONSTRAINT_VALIDATION,
    );
    const harness = createHarness({
      newestAppliedMigration: startupMigration,
      unvalidatedConstraints: [name],
    });
    expect(await runOnlineMigrations(harness.pool, { repairs: [] })).toEqual({
      type: "complete",
    });
    expect(
      indexOfStatement(harness.statements, `VALIDATE CONSTRAINT "${name}"`),
    ).toBe(-1);
  });

  test("reports a newest-set cutover and rejects its older pending state", async () => {
    const cutover = FILTER_INDEX_CUTOVER;
    const newest = createHarness({
      newestAppliedMigration: cutover.introducedBy,
      indexStates: {
        [cutover.final.name]: [undefined],
        [cutover.staged.name]: [true],
      },
    });
    expect((await reportOnlineMigrations(newest.pool)).pending).toEqual([
      {
        kind: "cutover",
        name: cutover.final.name,
        introducedBy: cutover.introducedBy,
      },
    ]);
    expect(
      await rejectionOf(
        reportOnlineMigrations(
          createHarness({ indexStates: { [cutover.final.name]: [undefined] } })
            .pool,
        ),
      ),
    ).toMatchObject({
      message: expect.stringContaining(
        `introduced by ${cutover.introducedBy} is not complete`,
      ),
    });
  });

  test("reports a newest-set cutover while the final index has its legacy definition", async () => {
    const cutover = FILTER_INDEX_CUTOVER;
    const harness = createHarness({
      newestAppliedMigration: cutover.introducedBy,
      indexStates: {
        [cutover.final.name]: [
          {
            isValid: true,
            definitionBody: cutover.legacy.definitionBody,
          },
        ],
        [cutover.staged.name]: [true],
      },
    });

    expect(await reportOnlineMigrations(harness.pool)).toEqual({
      newestAppliedMigration: cutover.introducedBy,
      pending: [
        {
          kind: "cutover",
          name: cutover.final.name,
          introducedBy: cutover.introducedBy,
        },
      ],
    });
  });

  test("rejects an unexpected final index definition during a newest-set cutover", async () => {
    const cutover = FILTER_INDEX_CUTOVER;
    const harness = createHarness({
      newestAppliedMigration: cutover.introducedBy,
      indexStates: {
        [cutover.final.name]: [
          {
            isValid: true,
            definitionBody:
              "ON public.case_law_decisions USING btree (document_date)",
          },
        ],
        [cutover.staged.name]: [true],
      },
    });

    expect(
      await rejectionOf(reportOnlineMigrations(harness.pool)),
    ).toMatchObject({
      message: expect.stringContaining(
        `Required migration index ${cutover.final.name} has an unexpected definition`,
      ),
    });
  });

  test("reports a completed cutover when the final index has its new definition", async () => {
    const cutover = FILTER_INDEX_CUTOVER;
    const harness = createHarness({
      newestAppliedMigration: cutover.introducedBy,
      indexStates: {
        [cutover.final.name]: [true],
        [cutover.staged.name]: [undefined],
      },
    });

    expect(await reportOnlineMigrations(harness.pool)).toEqual({
      newestAppliedMigration: cutover.introducedBy,
      pending: [],
    });
  });

  test("reports publisher identity indexes and their legacy retirements as newest-set work", async () => {
    const introducedBy = "20261019091000_legislation_publisher_identity";
    const missingIndexes = [
      "legislation_documents_work_version_lang_idx",
      "legislation_documents_publisher_identity_idx",
      "legislation_documents_legacy_version_lang_idx",
      "legislation_documents_legacy_current_lang_idx",
    ];
    const legacyNames = [
      "legislation_documents_eli_version_lang_idx",
      "legislation_documents_eli_current_lang_idx",
    ];
    const harness = createHarness({
      newestAppliedMigration: introducedBy,
      missingIndexes,
      indexStates: Object.fromEntries(
        legacyNames.map((name) => [name, [true]]),
      ),
    });

    expect(await reportOnlineMigrations(harness.pool)).toEqual({
      newestAppliedMigration: introducedBy,
      pending: [
        ...missingIndexes.map((name) => ({
          kind: "index" as const,
          name,
          introducedBy,
        })),
        ...legacyNames.map((name) => ({
          kind: "replacement_drop" as const,
          name,
          introducedBy,
        })),
      ],
    });
  });

  test("reports newest-set retirement work and rejects an older leftover", async () => {
    const replacement = ONLINE_INDEX_REPLACEMENTS.find(
      ({ introducedBy }) => typeof introducedBy === "string",
    );
    if (!replacement || typeof replacement.introducedBy !== "string") {
      throw new TypeError("Expected migration-owned retirement fixture");
    }
    const states = { [replacement.legacyName]: [true] };
    const newest = createHarness({
      newestAppliedMigration: replacement.introducedBy,
      indexStates: states,
    });
    expect((await reportOnlineMigrations(newest.pool)).pending).toEqual([
      {
        kind: "replacement_drop",
        name: replacement.legacyName,
        introducedBy: replacement.introducedBy,
      },
    ]);
    expect(
      await rejectionOf(
        reportOnlineMigrations(createHarness({ indexStates: states }).pool),
      ),
    ).toMatchObject({
      message: expect.stringContaining(
        `introduced by ${replacement.introducedBy} is not complete`,
      ),
    });
  });

  /**
   * The online phase runs inside the release's migrate run, so a walk or a
   * full-table scan there holds the release for its whole length. The
   * provision state backfill is a scheduler job instead.
   */
  test("keeps the provision state backfill out of the online phase", () => {
    const repairNames = new Set(
      ONLINE_MIGRATION_REPAIRS.map(({ name }) => name),
    );
    expect(PROVISION_STATE_BACKFILL_STEPS.length).toBeGreaterThan(0);
    expect(
      PROVISION_STATE_BACKFILL_STEPS.filter(({ name }) =>
        repairNames.has(name),
      ),
    ).toEqual([]);
    // Its validations scan the provision citation table, which only the
    // scheduler job may do.
    expect(
      ONLINE_CONSTRAINT_VALIDATIONS.filter(
        ({ tableName }) => tableName === "case_law_provision_citations",
      ),
    ).toEqual([]);
  });

  // A `window` pick with no prefix reads its page index from the first row
  // to the last whatever it finds owed (`PendingRowPick`), so on a table that
  // grows with the corpus one pass writes a row version of every row; its
  // own dead rows then bring autovacuum to the table, which slows the walk
  // for as long as the vacuum runs, and no deploy's drain can bound that.
  // Such a pass is a scheduler backfill (`scheduledPendingRowWalk`). A prefix
  // window reads one value's range, a pending-index pick only owed rows, an
  // own pick declares its own (the aliases name the retirement's rows).
  test("no drain repair walks the whole key of a high-volume table", () => {
    const highVolume = new Set<string>(HIGH_VOLUME_TABLES);
    const walks = ONLINE_MIGRATION_REPAIRS.filter(isPendingRowRepair).map(
      ({ pendingRowWalk }) => pendingRowWalk,
    );
    expect(
      walks.filter(({ tableName }) => highVolume.has(tableName)).length,
    ).toBeGreaterThan(0);
    expect(
      walks
        .filter(
          ({ tableName, pick }) =>
            highVolume.has(tableName) &&
            pick?.kind === "window" &&
            pick.prefix === undefined,
        )
        .map(({ name }) => name),
    ).toEqual([]);
  });

  test("startup validation never waits on the online lock and bounds its own statements", async () => {
    const harness = createHarness();
    expect(await reportOnlineMigrations(harness.pool)).toEqual({
      newestAppliedMigration: "99999999999999_later_release",
      pending: [],
    });
    expect(harness.statements.at(1)).toBe("SET statement_timeout = '5s'");
    expect(harness.statements.at(-1)).toBe(RESTORED_SESSION_TIMEOUT);
    expect(
      harness.statements.filter((statement) =>
        statement.includes("SELECT pg_advisory_lock("),
      ),
    ).toEqual([]);
    expect(harness.released()).toBe(true);
  });

  test("startup leaves the online phase to a migrate run that holds the lock", async () => {
    const harness = createHarness({
      missingIndexes: ONLINE_MIGRATION_INDEXES.map(({ name }) => name),
      onlineLockHeld: true,
    });
    expect(await reportOnlineMigrationsWithOwnership(harness.pool)).toEqual({
      type: "migrator_active",
    });
    expect(
      harness.statements.filter(
        (statement) =>
          statement.includes("pg_catalog") ||
          statement.includes("pg_advisory_unlock"),
      ),
    ).toEqual([]);
    expect(harness.statements.at(-1)).toBe(RESTORED_SESSION_TIMEOUT);
    expect(harness.released()).toBe(true);
  });

  test.each([
    ...SANCTIONS_MONITORING_CONSTRAINT_VALIDATIONS,
    ...IMPORT_PROVENANCE_CONSTRAINT_VALIDATIONS,
    ...ORGANIZATION_AI_INSTRUCTIONS_CONSTRAINT_VALIDATIONS,
    USER_LOCALE_CONSTRAINT_VALIDATION,
  ])(
    "validates registered constraint $name once and reads it incomplete until then",
    async (validation) => {
      const { name } = validation;
      const harness = createHarness({ unvalidatedConstraints: [name] });
      // Not validated yet still enforces new writes.
      expect(await completionOf(harness, validation)).toMatchObject({
        type: "incomplete",
        reason: `constraint ${name} is not validated`,
      });
      const beforeRepair = harness.statements.length;
      await runOnlineMigrations(harness.pool, { repairs: [validation] });
      await reportOnlineMigrations(harness.pool);
      await runOnlineMigrations(harness.pool, { repairs: [validation] });
      const validations = harness.statements
        .slice(beforeRepair)
        .filter((statement) =>
          statement.includes(`VALIDATE CONSTRAINT "${name}"`),
        );
      expect(validations).toHaveLength(1);
      expect(harness.released()).toBe(true);
    },
  );

  test.each([
    { repair: CLIENT_INVOICE_TENANT_KEY, key: INVOICE_TENANT_KEY },
    { repair: skillGrantKeyRepair, key: SKILL_GRANT_TENANT_KEY },
    ...LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS.map((repair, offset) => ({
      repair,
      key: LIBRARY_USAGE_ORGANIZATION_KEYS[offset],
    })),
  ])(
    "installs tenant key $key.foreignKey.name once from its catalog state and reads incomplete until then",
    async ({ repair, key }) => {
      if (key === undefined) {
        throw new TypeError("Every library usage repair has its key");
      }
      const { name } = key.foreignKey;
      // The invoice key's references are validated by repairs of their own.
      const validatesItself = repair !== CLIENT_INVOICE_TENANT_KEY;
      const harness = createHarness({
        uninstalledTenantKeys: [name],
        unvalidatedConstraints: validatesItself ? [name] : [],
      });
      expect((await completionOf(harness, repair)).type).toBe("incomplete");
      await runOnlineMigrations(harness.pool, { repairs: [repair] });
      await runOnlineMigrations(harness.pool, { repairs: [repair] });
      expect(
        harness.statements.filter((statement) =>
          statement.includes(`ADD CONSTRAINT "${name}"`),
        ),
      ).toHaveLength(1);
      expect(
        harness.statements.filter((statement) =>
          statement.includes(`VALIDATE CONSTRAINT "${name}"`),
        ),
      ).toHaveLength(validatesItself ? 1 : 0);
      expect(await completionOf(harness, repair)).toEqual({
        type: "complete",
      });
      expect(harness.released()).toBe(true);
    },
  );

  test("validates the account audit event check once and reads it incomplete until then", async () => {
    const { name } = ACCOUNT_AUDIT_CONSTRAINT_VALIDATION;
    const harness = createHarness({ unvalidatedConstraints: [name] });
    // Not validated yet still enforces new writes.
    expect(
      await completionOf(harness, ACCOUNT_AUDIT_CONSTRAINT_VALIDATION),
    ).toMatchObject({
      type: "incomplete",
      reason: `constraint ${name} is not validated`,
    });
    const beforeRepair = harness.statements.length;
    await runOnlineMigrations(harness.pool, {
      repairs: [ACCOUNT_AUDIT_CONSTRAINT_VALIDATION],
    });
    await reportOnlineMigrations(harness.pool);
    await runOnlineMigrations(harness.pool, {
      repairs: [ACCOUNT_AUDIT_CONSTRAINT_VALIDATION],
    });
    expect(
      harness.statements
        .slice(beforeRepair)
        .filter((statement) =>
          statement.includes(`VALIDATE CONSTRAINT "${name}"`),
        ),
    ).toHaveLength(1);
    expect(harness.released()).toBe(true);
  });

  test("every validation a registered repair runs is declared, and each runs once", async () => {
    const declared = ONLINE_CONSTRAINT_VALIDATIONS.map(
      ({ tableName, constraintName }) =>
        `ALTER TABLE public."${tableName}" VALIDATE CONSTRAINT "${constraintName}"`,
    );
    expect(new Set(declared).size).toBe(declared.length);
    // A repair's name keys its lifecycle and its pending unit, so two repairs
    // with one name would read as one.
    const names = ONLINE_MIGRATION_REPAIRS.map(({ name }) => name);
    expect(
      names.filter((name, index) => names.indexOf(name) !== index),
    ).toEqual([]);
    const harness = createHarness({
      emptyRepairTables: true,
      unvalidatedConstraints: ONLINE_CONSTRAINT_VALIDATIONS.map(
        ({ constraintName }) => constraintName,
      ),
    });
    expect(
      await runOnlineMigrations(harness.pool, {
        repairs: ONLINE_MIGRATION_REPAIRS,
      }),
    ).toEqual({
      type: "complete",
    });
    await reportOnlineMigrations(harness.pool);
    expect(
      harness.statements
        .filter((statement) => statement.includes("VALIDATE CONSTRAINT"))
        .toSorted(),
    ).toEqual(declared.toSorted());
  });

  test("accepts an already valid index without rebuilding it", async () => {
    const harness = createHarness();

    await runOnlineMigrations(harness.pool, { repairs: [] });

    expect(indexOfStatement(harness.statements, CREATE_INDEX_FRAGMENT)).toBe(
      -1,
    );
    expect(indexOfStatement(harness.statements, REINDEX_FRAGMENT)).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test.each([ONLINE_SCOPE.all, ONLINE_SCOPE.finalized])(
    "a %s run walks exactly the steps of its scope",
    async (scope) => {
      const harness = createHarness();
      const records: MigrationTimingRecord[] = [];
      let now = 0;

      await runOnlineMigrations(harness.pool, {
        scope,
        repairs: ONLINE_MIGRATION_REPAIRS,
        timing: {
          clock: () => (now += 5),
          emit: (record) => {
            records.push(record);
          },
        },
      });

      const walked = records.flatMap((record) =>
        record.event === "migrate.online_step_duration"
          ? [`${record.kind}:${record.name}`]
          : [],
      );
      const inScope = (kind: "index" | "cutover", name: string) =>
        scope === ONLINE_SCOPE.all ||
        onlineStepLifecycle(kind, name) === ONLINE_SCOPE.finalized;
      const expected = [
        ...ONLINE_MIGRATION_INDEXES.filter(({ name }) =>
          inScope("index", name),
        ).map(({ name }) => `index:${name}`),
        ...ONLINE_MIGRATION_INDEX_CUTOVERS.filter(({ final }) =>
          inScope("cutover", final.name),
        ).map(({ final }) => `cutover:${final.name}`),
      ];
      expect(
        walked.filter((step) => !step.startsWith("replacement_drop:")),
      ).toEqual(expected);
      const pendingDrops = walked.filter(
        (step) =>
          step.startsWith("replacement_drop:") &&
          onlineStepLifecycle(
            "replacement_drop",
            step.slice("replacement_drop:".length),
          ) === ONLINE_SCOPE.pending,
      );
      expect(pendingDrops.length > 0).toBe(scope === ONLINE_SCOPE.all);
      // The registry holds pending indexes, so the finalized walk is smaller.
      expect(
        expected.length <
          ONLINE_MIGRATION_INDEXES.length +
            ONLINE_MIGRATION_INDEX_CUTOVERS.length,
      ).toBe(scope === ONLINE_SCOPE.finalized);
    },
  );

  test("a finalized run neither reads nor runs a pending repair", async () => {
    const pendingRepair = ONLINE_MIGRATION_REPAIRS.find(
      ({ name }) =>
        onlineStepLifecycle("repair", name) === ONLINE_SCOPE.pending,
    );
    if (!pendingRepair) {
      throw new TypeError("Expected a pending repair fixture");
    }
    const touched: string[] = [];
    const watched = {
      ...pendingRepair,
      readCompletion: async () => {
        touched.push("read");
        return await Promise.resolve({
          type: "incomplete",
          reason: "fixture postcondition",
        } as const);
      },
      repair: async () => {
        touched.push("repair");
        return await Promise.resolve({ type: "complete" } as const);
      },
    } satisfies OnlineRepair;

    await runOnlineMigrations(createHarness().pool, {
      scope: ONLINE_SCOPE.finalized,
      repairs: [watched],
    });

    expect(touched).toEqual([]);
  });

  test("startup records a pending entry's missing index whatever migration is newest", async () => {
    const pendingIndex = ONLINE_MIGRATION_INDEXES.find(
      ({ name, introducedBy }) =>
        typeof introducedBy === "string" &&
        onlineStepLifecycle("index", name) === ONLINE_SCOPE.pending,
    );
    if (!pendingIndex || typeof pendingIndex.introducedBy !== "string") {
      throw new TypeError("Expected a pending migration-owned index fixture");
    }
    const newestAppliedMigration = "99991231000000_later_fixture";
    const harness = createHarness({
      newestAppliedMigration,
      missingIndexes: [pendingIndex.name],
    });
    expect(await reportOnlineMigrations(harness.pool)).toEqual({
      newestAppliedMigration,
      pending: [
        {
          kind: "index",
          name: pendingIndex.name,
          introducedBy: pendingIndex.introducedBy,
        },
      ],
    });
    const finalizedIndex = ONLINE_MIGRATION_INDEXES.find(
      ({ name, introducedBy }) =>
        typeof introducedBy === "string" &&
        onlineStepLifecycle("index", name) === ONLINE_SCOPE.finalized,
    );
    if (!finalizedIndex) {
      throw new TypeError("Expected a finalized migration-owned index fixture");
    }
    expect(
      await rejectionOf(
        reportOnlineMigrations(
          createHarness({
            newestAppliedMigration,
            missingIndexes: [finalizedIndex.name],
          }).pool,
        ),
      ),
    ).toMatchObject({
      message: expect.stringContaining(
        `Online index ${finalizedIndex.name} introduced by`,
      ),
    });
  });

  describe("pending runner", () => {
    const runPending = async (
      pool: Parameters<typeof runNextPendingOnlineUnit>[0],
    ) =>
      await runNextPendingOnlineUnit(pool, {
        indexGate: healthyIndexGate,
        timing: { clock: () => 0, emit: () => undefined },
        repairs: ONLINE_MIGRATION_REPAIRS,
        reserveObserver: reserveHealthyObserver,
      });
    const pendingIndexes = ONLINE_MIGRATION_INDEXES.filter(
      ({ name }) => onlineStepLifecycle("index", name) === ONLINE_SCOPE.pending,
    );
    const finalizedIndex = ONLINE_MIGRATION_INDEXES.find(
      ({ name }) =>
        onlineStepLifecycle("index", name) === ONLINE_SCOPE.finalized,
    );
    const builds = (statements: readonly string[]) =>
      statements.filter((statement) =>
        statement.includes("INDEX CONCURRENTLY"),
      );
    const pendingRepairKeys = ONLINE_MIGRATION_REPAIRS.filter(
      ({ name }) =>
        onlineStepLifecycle("repair", name) === ONLINE_SCOPE.pending,
    ).map(({ name }) => pendingOnlineUnitKey({ kind: "repair", name }));

    test("reports busy and reads nothing while the online lock is held", async () => {
      const harness = createHarness({
        missingIndexes: pendingIndexes.map(({ name }) => name),
        onlineLockHeld: true,
      });
      expect(await runPending(harness.pool)).toEqual({ type: "busy" });
      expect(
        harness.statements.filter((statement) =>
          statement.includes("pg_catalog"),
        ),
      ).toEqual([]);
      expect(harness.released()).toBe(true);
    });

    test("is idle once every pending unit is complete, naming the repairs it read complete", async () => {
      const harness = createHarness();
      expect(pendingRepairKeys.length).toBeGreaterThan(0);
      expect(await runPending(harness.pool)).toEqual({
        type: "idle",
        proven: pendingRepairKeys,
      });
      expect(builds(harness.statements)).toEqual([]);
      expect(harness.released()).toBe(true);
    });

    test("builds the first missing pending index and nothing else", async () => {
      const [first, second] = pendingIndexes.filter(declaresOnlineBuild);
      if (!first || !second || !finalizedIndex) {
        throw new TypeError("Expected two pending and a finalized index");
      }
      const harness = createHarness({
        missingIndexes: [second.name, first.name, finalizedIndex.name],
      });
      expect(await runPending(harness.pool)).toEqual({
        type: "ran",
        step: {
          kind: "index",
          name: first.name,
          introducedBy: first.introducedBy,
        },
        outcome: { type: "complete" },
        proven: [],
      });
      const built = builds(harness.statements);
      expect(built.length).toBeGreaterThan(0);
      for (const statement of built) {
        expect(statement).toContain(`INDEX CONCURRENTLY "${first.name}"`);
      }
      // The session goes back to the pool with the timeouts it came with.
      expect(harness.statements).toContain(RESTORED_SESSION_TIMEOUT);
      expect(harness.statements).toContain(
        `SELECT set_config('lock_timeout', $1, false)\n-- params ${JSON.stringify([SESSION_LOCK_TIMEOUT])}`,
      );
      expect(harness.released()).toBe(true);
    });

    test("passes over a unit the caller set aside", async () => {
      const [first, second] = pendingIndexes.filter(declaresOnlineBuild);
      if (!first || !second) {
        throw new TypeError("Expected two pending indexes");
      }
      const harness = createHarness({
        missingIndexes: [first.name, second.name],
      });
      const outcome = await runNextPendingOnlineUnit(harness.pool, {
        indexGate: healthyIndexGate,
        timing: { clock: () => 0, emit: () => undefined },
        repairs: [],
        reserveObserver: reserveHealthyObserver,
        skip: new Set([
          pendingOnlineUnitKey({ kind: "index", name: first.name }),
        ]),
      });
      expect(outcome).toMatchObject({
        type: "ran",
        step: { kind: "index", name: second.name },
      });
    });

    test("answers a repair as waiting while an index it needs is set aside", async () => {
      const [skillKey] = LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS;
      const index = ONLINE_MIGRATION_INDEXES.find(
        ({ name }) => name === skillKey?.needsIndexes.at(0),
      );
      if (skillKey === undefined || index === undefined) {
        throw new TypeError("Expected a key repair that names its index");
      }
      const { name, introducedBy } = index;
      let reads = 0;
      const repair = {
        ...skillKey,
        readCompletion: async () => {
          reads += 1;
          return await Promise.resolve(
            reads <= 2
              ? ({ type: "incomplete", reason: "fixture" } as const)
              : ({ type: "complete" } as const),
          );
        },
        repair: async () =>
          await Promise.resolve({ type: "complete" } as const),
      } satisfies OnlineRepair;
      const skipIndex = new Set([
        pendingOnlineUnitKey({ kind: "index", name }),
      ]);
      const run = async (skip: ReadonlySet<string>) =>
        await runNextPendingOnlineUnit(createHarness().pool, {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs: [repair],
          reserveObserver: reserveHealthyObserver,
          skip,
        });
      expect(await run(skipIndex)).toEqual({
        type: "waiting",
        step: {
          kind: "repair",
          name: skillKey.name,
          introducedBy: skillKey.introducedBy,
        },
        needs: { kind: "index", name, introducedBy },
        proven: [],
      });
      expect(reads).toBe(1);
      expect(await run(new Set())).toMatchObject({
        type: "ran",
        step: { kind: "repair", name: skillKey.name },
        outcome: { type: "complete" },
      });
      // Once it is complete it waits for nothing, so it is not named.
      expect(await run(skipIndex)).toEqual({
        type: "idle",
        proven: [pendingOnlineUnitKey({ kind: "repair", name: skillKey.name })],
      });
    });

    test("a repair waits for an ANALYZE only when an index it needs has an expression", async () => {
      const [skillKey] = LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS;
      if (skillKey === undefined) {
        throw new TypeError("Expected a key repair");
      }
      const outcomeOf = async (
        index: (typeof ONLINE_MIGRATION_INDEXES)[number],
      ) => {
        let isRepaired = false;
        return await runNextPendingOnlineUnit(createHarness().pool, {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs: [
            {
              ...skillKey,
              needsIndexes: [index.name],
              readCompletion: async () =>
                await Promise.resolve(
                  isRepaired
                    ? ({ type: "complete" } as const)
                    : ({ type: "incomplete", reason: "fixture" } as const),
                ),
              repair: async () => {
                isRepaired = true;
                return await Promise.resolve({ type: "complete" } as const);
              },
            },
          ],
          reserveObserver: reserveHealthyObserver,
          skip: new Set([
            pendingOnlineUnitKey({
              kind: "statistics",
              name: index.tableName,
            }),
          ]),
        });
      };
      const columns = ONLINE_MIGRATION_INDEXES.find(
        ({ name }) => name === skillKey.needsIndexes.at(0),
      );
      const expression = ONLINE_MIGRATION_INDEXES.find(({ definitionBody }) =>
        definitionBody.includes("USING btree (lower("),
      );
      if (columns === undefined || expression === undefined) {
        throw new TypeError("Expected an index of each kind");
      }
      expect(await outcomeOf(expression)).toMatchObject({
        type: "waiting",
        needs: { kind: "statistics", name: expression.tableName },
      });
      expect(await outcomeOf(columns)).toMatchObject({
        type: "ran",
        step: { kind: "repair", name: skillKey.name },
        outcome: { type: "complete" },
      });
    });

    test("a stopped ANALYZE of the census is charged to its table, not to the repair being walked", async () => {
      const [repair] = LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS;
      if (repair === undefined) {
        throw new TypeError("Expected a pending repair");
      }
      const harness = createHarness({
        expressionIndexesWithoutStatistics: [
          { name: "names_lower_idx", tableName: "names" },
        ],
      });
      let repairs = 0;
      expect(
        await runNextPendingOnlineUnit(
          {
            reserve: async () => {
              const connection = await harness.pool.reserve();
              return {
                ...connection,
                execute: async (statement: string) => {
                  await connection.execute(statement);
                  if (statement === 'ANALYZE public."names"') {
                    throw new SQL.PostgresError("fixture lock timeout", {
                      code: "ERR_POSTGRES_SERVER_ERROR",
                      errno: PG_ERROR.LOCK_NOT_AVAILABLE,
                      detail: "",
                      hint: "",
                      severity: "ERROR",
                    });
                  }
                },
              };
            },
          },
          {
            indexGate: healthyIndexGate,
            timing: { clock: () => 0, emit: () => undefined },
            repairs: [
              {
                ...repair,
                readCompletion: async () =>
                  await Promise.resolve({
                    type: "incomplete",
                    reason: "fixture",
                  }),
                repair: async () => {
                  repairs += 1;
                  return await Promise.resolve({ type: "complete" } as const);
                },
              },
            ],
            reserveObserver: reserveHealthyObserver,
          },
        ),
      ).toMatchObject({
        type: "ran",
        step: { kind: "repair", name: repair.name },
        outcome: {
          type: "deferred",
          attempt: "statistics_stopped",
          tableName: "names",
        },
      });
      expect(repairs).toBe(0);
    });

    test("a walk leaves out the ANALYZE of a table the caller skips", async () => {
      const first = pendingIndexes.find(declaresOnlineBuild);
      if (!first) {
        throw new TypeError("Expected a pending index");
      }
      const analyzes = async (skip: readonly string[]) => {
        const harness = createHarness({
          missingIndexes: [first.name],
          expressionIndexesWithoutStatistics: [
            { name: "names_lower_idx", tableName: "names" },
          ],
        });
        await runNextPendingOnlineUnit(harness.pool, {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs: [],
          reserveObserver: reserveHealthyObserver,
          skip: new Set(skip),
        });
        return harness.statements.filter(
          (statement) => statement === 'ANALYZE public."names"',
        ).length;
      };
      expect(await analyzes([])).toBe(1);
      expect(await analyzes(["statistics:names"])).toBe(0);
    });

    test("an index is built, or rebuilt, without the ANALYZE of a table the caller skips", async () => {
      const index = pendingIndexes.find(declaresOnlineBuild);
      if (!index) {
        throw new TypeError("Expected a pending index");
      }
      const statisticsKey = `statistics:${index.tableName}`;
      for (const state of [
        { missingIndexes: [index.name] },
        // Invalid to the choice, the gate and the work; valid once rebuilt.
        { indexStates: { [index.name]: [false, false, false, true] } },
      ]) {
        for (const skip of [[], [statisticsKey]]) {
          const harness = createHarness({
            ...state,
            buildsExpressionIndexes: true,
          });
          expect(
            await runNextPendingOnlineUnit(harness.pool, {
              indexGate: healthyIndexGate,
              timing: { clock: () => 0, emit: () => undefined },
              repairs: [],
              reserveObserver: reserveHealthyObserver,
              skip: new Set(skip),
            }),
          ).toMatchObject({
            type: "ran",
            step: { kind: "index", name: index.name },
            outcome: { type: "complete" },
          });
          expect(builds(harness.statements)).toHaveLength(1);
          expect(
            harness.statements.filter((statement) =>
              statement.startsWith("ANALYZE "),
            ),
          ).toHaveLength(skip.length === 0 ? 1 : 0);
        }
      }
    });

    test("an index the busy window keeps from starting says so, one the load does not", async () => {
      const index = pendingIndexes.find(declaresOnlineBuild);
      if (!index) {
        throw new TypeError("Expected a pending index");
      }
      const outcomeOf = async (indexGate: OnlineIndexGateOptions) => {
        const ran = await runNextPendingOnlineUnit(
          createHarness({ missingIndexes: [index.name] }).pool,
          {
            indexGate,
            timing: { clock: () => 0, emit: () => undefined },
            repairs: [],
            reserveObserver: reserveHealthyObserver,
          },
        );
        return ran.type === "ran" ? ran.outcome : ran;
      };
      const waiting = {
        type: "deferred",
        step: index.name,
        attempt: "not_started",
        retryAfterMs: healthyIndexGate.config.retryMs,
      } as const;
      const busyWindows = [{ start: "11:00", end: "13:00", timeZone: "UTC" }];
      const inWindow = {
        ...healthyIndexGate.config,
        health: { ...healthyIndexGate.config.health, busyWindows },
      };
      expect(
        await outcomeOf({ ...healthyIndexGate, config: inWindow }),
      ).toEqual({ ...waiting, inBusyWindow: true });
      // The window would hold it whatever the disk balance says.
      expect(await outcomeOf({ ...heldIndexGate, config: inWindow })).toEqual({
        ...waiting,
        inBusyWindow: true,
      });
      expect(await outcomeOf(heldIndexGate)).toEqual(waiting);
    });

    test("a held repair says that its checkpoint moved only when its own cursor did", async () => {
      const pendingRepair = ONLINE_MIGRATION_REPAIRS.find(
        ({ name }) =>
          onlineStepLifecycle("repair", name) === ONLINE_SCOPE.pending,
      );
      if (!pendingRepair) {
        throw new TypeError("Expected a pending repair");
      }
      const harness = createHarness();
      const checkpoint = `${pendingRepair.name}-pages`;
      /** One walk that stores these cursors under these names, then is held. */
      const walk = async (
        cursors: readonly { name: string; cursor: string | null }[],
        other: readonly { name: string; cursor: string | null }[] = [],
      ) => {
        const store = async (
          connection: OnlineMigrationConnection,
          rows: readonly { name: string; cursor: string | null }[],
        ) => {
          for (const { name, cursor } of rows) {
            await connection.query(
              "UPDATE public.database_backfill_states SET cursor = $2, batch = $3::text::jsonb WHERE name = $1",
              [name, cursor, "{}"],
            );
          }
        };
        const completions: OnlineRepairCompletion[] = [
          { type: "incomplete", reason: "fixture rows remain" },
          {
            type: "pending",
            reason: "fixture hold",
            cursor: null,
            holdUntil: null,
            heldSince: null,
          },
        ];
        const outcome = await runNextPendingOnlineUnit(harness.pool, {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs: [
            {
              ...pendingRepair,
              readCompletion: async () =>
                await Promise.resolve(
                  completions.shift() ?? { type: "complete" },
                ),
              repair: async (connection) => {
                await store(connection, cursors);
                await store(await harness.pool.reserve(), other);
                throw new BackfillHeldError({
                  message: "Backfill fixture deferred (held)",
                  holdUntil: null,
                  heldSince: null,
                  heldBy: [],
                });
              },
            },
          ],
          reserveObserver: reserveHealthyObserver,
          log: () => undefined,
        });
        expect(outcome).toMatchObject({ outcome: { type: "held" } });
        return outcome.type === "ran" && outcome.checkpointMoved === true;
      };
      expect(await walk([])).toBe(false);
      expect(await walk([{ name: checkpoint, cursor: "10" }])).toBe(true);
      // It ran again and stored the same cursor.
      expect(await walk([{ name: checkpoint, cursor: "10" }])).toBe(false);
      // It walked everything again and ended where it began.
      expect(
        await walk([
          { name: checkpoint, cursor: "20" },
          { name: checkpoint, cursor: "10" },
        ]),
      ).toBe(false);
      // Another session's walk moved, this one did not.
      expect(
        await walk(
          [{ name: checkpoint, cursor: "10" }],
          [{ name: "another-walk", cursor: "7" }],
        ),
      ).toBe(false);
      expect(await walk([{ name: checkpoint, cursor: null }])).toBe(true);
    });

    test("every index a repair names exists, once, and is built before a repair another index requires", async () => {
      const order = ONLINE_MIGRATION_INDEXES.map(({ name }) => name);
      const registered = new Set([
        ...order,
        ...ONLINE_MIGRATION_INDEX_CUTOVERS.map(({ final }) => final.name),
      ]);
      const byMigration = new Set<string>();
      for (const { name, needsIndexes } of ONLINE_MIGRATION_REPAIRS) {
        for (const index of needsIndexes) {
          if (!registered.has(index)) {
            byMigration.add(index);
          }
        }
        expect(new Set(needsIndexes).size, name).toBe(needsIndexes.length);
      }
      // What no online step builds, an ordinary migration must have built: a
      // primary key with its table, any other index by name.
      const unbuilt = new Set(
        [...byMigration].filter((index) => !index.endsWith("_pkey")),
      );
      for await (const path of new Bun.Glob("*/migration.sql").scan({
        cwd: fileURLToPath(new URL("../../drizzle", import.meta.url)),
        absolute: true,
      })) {
        const sql = await Bun.file(path).text();
        for (const index of unbuilt) {
          if (sql.includes(`"${index}"`)) {
            unbuilt.delete(index);
          }
        }
      }
      expect([...unbuilt]).toEqual([]);
      const late = [...REQUIRED_REPAIRS].flatMap(([index, { needsIndexes }]) =>
        needsIndexes.filter(
          (need) => order.indexOf(need) > order.indexOf(index),
        ),
      );
      expect(late).toEqual([]);
    });

    /** SQL reduced to what two spellings of one predicate share. */
    const bareSql = (sql: string) =>
      sql
        .toLowerCase()
        .replaceAll(/"|\bpublic\./gu, "")
        .replaceAll(/\b[a-z_]+\.(?=[a-z_])/gu, "")
        .replaceAll(/[\s()]+/gu, " ")
        .trim();

    // What a completion read shows: a partial index whose whole predicate a
    // statement repeats, over that index's table, was made for it. It shows
    // neither a plain index a lookup reads nor what only a batch reads.
    test("a repair names every partial index its completion read repeats the predicate of", async () => {
      const partial = ONLINE_MIGRATION_INDEXES.flatMap((index) => {
        const predicate = declaresOnlineBuild(index)
          ? / WHERE (.+)$/su.exec(index.createSql)?.[1]
          : undefined;
        return predicate === undefined
          ? []
          : [
              {
                name: index.name,
                table: bareSql(index.tableName),
                terms: bareSql(predicate).split(" and "),
              },
            ];
      });
      const seen = new Map<string, readonly string[]>();
      for (const repair of ONLINE_MIGRATION_REPAIRS) {
        const statements: string[] = [];
        const record = async (statement: string) => {
          statements.push(bareSql(statement));
          return await Promise.resolve([]);
        };
        // A repair that refuses an empty answer has shown its statement.
        await Result.tryPromise({
          try: async () =>
            await repair.readCompletion({
              query: record,
              execute: async (statement) => {
                await record(statement);
              },
              release: () => undefined,
            }),
          catch: (cause: unknown) => cause,
        });
        const needed = partial
          .filter(
            ({ name, table, terms }) =>
              // An index that waits for this repair cannot serve it.
              REQUIRED_REPAIRS.get(name)?.name !== repair.name &&
              statements.some(
                (statement) =>
                  ` ${statement} `.includes(` ${table} `) &&
                  terms.every((term) => ` ${statement} `.includes(` ${term} `)),
              ),
          )
          .map(({ name }) => name);
        if (needed.length > 0) {
          seen.set(repair.name, needed);
        }
      }
      const unnamed = ONLINE_MIGRATION_REPAIRS.flatMap(
        ({ name, needsIndexes }) =>
          (seen.get(name) ?? [])
            .filter((index) => !needsIndexes.includes(index))
            .map((index) => `${name}: ${index}`),
      );
      // Predicates a repair repeats while it reads the table another way.
      expect(unnamed.toSorted()).toEqual([
        // The matter key's index; the grant repair walks the primary key.
        "agent-skill-default-grants: agent_skills_bound_workspace_idx",
        // The people's feed; an editor is found by item, through an index an
        // ordinary migration built.
        ...[
          "agent-skills",
          "clauses",
          "playbook-definitions",
          "style-sets",
          "templates",
        ].map(
          (table) =>
            `library-last-editor-${table}: audit_logs_org_people_created_id_idx`,
        ),
      ]);
      expect([...seen.keys()]).toContain("library-usage-all-time-uncounted");
      expect(seen.size).toBeGreaterThan(5);
    });

    test("a repair that walks an index names it", () => {
      expect(
        ONLINE_MIGRATION_REPAIRS.filter(isPendingRowRepair).filter(
          ({ needsIndexes, pendingRowWalk: { pageIndex, probeIndex } }) =>
            [pageIndex, probeIndex].some(
              (index) => index !== null && !needsIndexes.includes(index),
            ),
        ),
      ).toEqual([]);
    });

    test("every repair another one names exists and comes before it, so none wait in a circle", () => {
      // An empty list is refused by the type; independence must carry a reason.
      expectTypeOf<readonly []>().not.toExtend<OnlineRepairNeeds>();
      expectTypeOf<{
        readonly none: string;
      }>().toExtend<OnlineRepairNeeds>();
      expectTypeOf<
        readonly [string, ...string[]]
      >().toExtend<OnlineRepairNeeds>();

      const order = ONLINE_MIGRATION_REPAIRS.map(({ name }) => name);
      const isFinalized = (name: string) =>
        onlineStepLifecycle("repair", name) === ONLINE_SCOPE.finalized;
      for (const { name, needsRepairs } of ONLINE_MIGRATION_REPAIRS) {
        if (needsRepairs === undefined) {
          continue;
        }
        if ("none" in needsRepairs) {
          expect(needsRepairs.none.trim().length, name).toBeGreaterThan(0);
        } else {
          expect(needsRepairs.length, name).toBeGreaterThan(0);
        }
      }
      const named = ONLINE_MIGRATION_REPAIRS.flatMap(({ name, needsRepairs }) =>
        neededRepairNames(needsRepairs).map((needs) => ({ name, needs })),
      );
      expect(named.length).toBeGreaterThan(0);
      for (const { name, needs } of named) {
        expect(order, name).toContain(needs);
        expect(order.indexOf(needs), name).toBeLessThan(order.indexOf(name));
        // `migrate --online=finalized` leaves a pending one out.
        expect(!isFinalized(name) || isFinalized(needs), name).toBe(true);
      }
      expect(new Set(named.map((pair) => JSON.stringify(pair))).size).toBe(
        named.length,
      );
      // An index has its repair run before the repairs registered earlier.
      expect(
        [...REQUIRED_REPAIRS.values()].flatMap(({ needsRepairs }) =>
          neededRepairNames(needsRepairs),
        ),
      ).toEqual([]);
    });

    /**
     * Whether a repair only validates registered constraints, by what it runs
     * against a database where none is validated: its validations, and reads
     * of the catalog. One that reads a row, or a checkpoint, works on data and
     * is stopped there.
     */
    const onlyValidates = async (repair: OnlineRepair): Promise<boolean> => {
      const harness = createHarness({
        unvalidatedConstraints: ONLINE_CONSTRAINT_VALIDATIONS.map(
          ({ constraintName }) => constraintName,
        ),
      });
      const validations = new Set(
        ONLINE_CONSTRAINT_VALIDATIONS.map(
          ({ tableName, constraintName }) =>
            `ALTER TABLE public."${tableName}" VALIDATE CONSTRAINT "${constraintName}"`,
        ),
      );
      let validated = 0;
      const admit = (statement: string) => {
        if (validations.has(statement)) {
          validated += 1;
        } else if (!isCatalogStatement(statement)) {
          throw new TypeError("It works on data");
        }
      };
      const base = await harness.pool.reserve();
      const connection: OnlineMigrationConnection = {
        ...base,
        execute: async (statement) => {
          admit(statement);
          await base.execute(statement);
        },
        query: async (statement, parameters) => {
          admit(statement);
          return await base.query(statement, parameters);
        },
      };
      const ran = await Result.tryPromise({
        try: async () => {
          await repair.readCompletion(connection);
          await repair.repair(
            connection,
            createUngatedTableGateForTests(connection),
          );
        },
        catch: (cause: unknown) => cause,
      });
      return ran.isOk() && validated > 0;
    };

    test("a data repair after another one of its migration states which repairs it needs", async () => {
      const byMigration = new Map<string, OnlineRepair[]>();
      let validations = 0;
      for (const repair of ONLINE_MIGRATION_REPAIRS) {
        if (
          typeof repair.introducedBy !== "string" ||
          onlineStepLifecycle("repair", repair.name) !== ONLINE_SCOPE.pending
        ) {
          continue;
        }
        if (await onlyValidates(repair)) {
          validations += 1;
          continue;
        }
        byMigration.set(repair.introducedBy, [
          ...(byMigration.get(repair.introducedBy) ?? []),
          repair,
        ]);
      }
      expect(validations).toBeGreaterThan(100);
      const later = [...byMigration.values()].flatMap((repairs) =>
        repairs.slice(1),
      );
      expect(later.map(({ name }) => name)).toContain(
        ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL.name,
      );
      // State `needsRepairs`: a non-empty list of earlier repairs whose rows
      // it reads, or `{ none }` with the reason when independent.
      expect(
        later
          .filter(
            ({ needsRepairs }) =>
              needsRepairs === undefined ||
              ("none" in needsRepairs
                ? needsRepairs.none.trim().length === 0
                : needsRepairs.length === 0),
          )
          .map(({ name }) => name),
      ).toEqual([]);
    });

    test("reports a repair its health verdict holds as held, not complete", async () => {
      const pendingRepair = ONLINE_MIGRATION_REPAIRS.find(
        ({ name }) =>
          onlineStepLifecycle("repair", name) === ONLINE_SCOPE.pending,
      );
      if (!pendingRepair || typeof pendingRepair.introducedBy !== "string") {
        throw new TypeError("Expected a pending migration-owned repair");
      }
      const incomplete = {
        type: "incomplete",
        reason: "fixture rows remain",
      } as const;
      // The walk reuses the read that chose the unit, then reads once after.
      const completions: OnlineRepairCompletion[] = [
        incomplete,
        {
          type: "pending",
          reason: "fixture hold",
          cursor: null,
          holdUntil: null,
          heldSince: null,
        },
      ];
      const held = {
        ...pendingRepair,
        readCompletion: async () => {
          const next = completions.shift();
          if (next === undefined) {
            throw new TypeError("Read past the fixture's completions");
          }
          return await Promise.resolve(next);
        },
        repair: async () =>
          await Promise.resolve({ type: "complete" } as const),
      } satisfies OnlineRepair;
      const outcome = await runNextPendingOnlineUnit(createHarness().pool, {
        indexGate: healthyIndexGate,
        timing: { clock: () => 0, emit: () => undefined },
        repairs: [held],
        reserveObserver: reserveHealthyObserver,
        log: () => undefined,
      });
      expect(outcome).toEqual({
        type: "ran",
        step: {
          kind: "repair",
          name: pendingRepair.name,
          introducedBy: pendingRepair.introducedBy,
        },
        outcome: { type: "held", reason: "fixture hold" },
        proven: [],
      });
      expect(completions).toEqual([]);
    });

    // The drain checks the owner of each signal that held a unit, so the
    // signals of the verdict that held the walk reach the held outcome.
    test("names the verdict signals that held a pending repair's walk", async () => {
      const pendingRepair = ONLINE_MIGRATION_REPAIRS.find(
        ({ name }) =>
          onlineStepLifecycle("repair", name) === ONLINE_SCOPE.pending,
      );
      if (!pendingRepair || typeof pendingRepair.introducedBy !== "string") {
        throw new TypeError("Expected a pending migration-owned repair");
      }
      const backlog = {
        indicator: "population_backlog",
        kind: "stop",
        value: 8193,
        threshold: 8192,
        observedAt: "2026-12-10T00:00:00.000Z",
        reason: "Population backlog exceeds maintenance high water",
      } as const;
      const completions: OnlineRepairCompletion[] = [
        { type: "incomplete", reason: "fixture rows remain" },
        {
          type: "pending",
          reason: "fixture hold",
          cursor: null,
          holdUntil: null,
          heldSince: null,
        },
      ];
      const held = {
        ...pendingRepair,
        readCompletion: async () => {
          const next = completions.shift();
          if (next === undefined) {
            throw new TypeError("Read past the fixture's completions");
          }
          return await Promise.resolve(next);
        },
        repair: async () => {
          await Promise.resolve();
          throw new BackfillHeldError({
            message: "Backfill fixture deferred (held)",
            holdUntil: null,
            heldSince: null,
            heldBy: [backlog],
          });
        },
      } satisfies OnlineRepair;
      const outcome = await runNextPendingOnlineUnit(createHarness().pool, {
        indexGate: healthyIndexGate,
        timing: { clock: () => 0, emit: () => undefined },
        repairs: [held],
        reserveObserver: reserveHealthyObserver,
        log: () => undefined,
      });
      expect(outcome).toMatchObject({
        type: "ran",
        outcome: { type: "held", reason: "fixture hold", heldBy: [backlog] },
      });
      expect(completions).toEqual([]);
    });

    test("probes a pending repair under the online gate's reading budget, then restores the walk's", async () => {
      const pendingRepair = ONLINE_MIGRATION_REPAIRS.find(
        ({ name }) =>
          onlineStepLifecycle("repair", name) === ONLINE_SCOPE.pending,
      );
      if (!pendingRepair) {
        throw new TypeError("Expected a pending repair");
      }
      const harness = createHarness();
      const budgets: (string | undefined)[] = [];
      const probed = {
        ...pendingRepair,
        readCompletion: async () => {
          budgets.push(
            harness.statements.findLast((statement) =>
              statement.startsWith("SET statement_timeout"),
            ),
          );
          return await Promise.resolve({ type: "complete" } as const);
        },
      } satisfies OnlineRepair;
      expect(
        await runNextPendingOnlineUnit(harness.pool, {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs: [probed],
          reserveObserver: reserveHealthyObserver,
        }),
      ).toEqual({
        type: "idle",
        proven: [pendingOnlineUnitKey({ kind: "repair", name: probed.name })],
      });
      expect(budgets).toEqual([PROBE_BUDGET_SQL]);
      expect(
        harness.statements.at(harness.statements.indexOf(PROBE_BUDGET_SQL) + 1),
      ).toBe("SET statement_timeout = '0'");
      expect(harness.statements).toContain(RESTORED_SESSION_TIMEOUT);
      expect(harness.released()).toBe(true);
    });

    describe("a repair whose probe runs out of its budget", () => {
      const pendingRepairs = ONLINE_MIGRATION_REPAIRS.filter(
        ({ name }) =>
          onlineStepLifecycle("repair", name) === ONLINE_SCOPE.pending,
      );
      const [pendingRepair, laterRepair] = pendingRepairs;
      if (!pendingRepair || !laterRepair) {
        throw new TypeError("Expected two pending repairs");
      }
      /** Every bounded read times out; an unbounded one answers `answer`. */
      const slowRepair = (
        base: OnlineRepair,
        harness: ReturnType<typeof createHarness>,
        answer: () => OnlineRepairCompletion,
        reads: string[],
      ) =>
        ({
          ...base,
          readCompletion: async () => {
            const budget = harness.statements.findLast((statement) =>
              statement.startsWith("SET statement_timeout"),
            );
            if (budget === PROBE_BUDGET_SQL) {
              reads.push(`${base.name} bounded`);
              throw statementTimeout();
            }
            reads.push(`${base.name} unbounded`);
            return await Promise.resolve(answer());
          },
        }) satisfies OnlineRepair;
      const run = async (
        harness: ReturnType<typeof createHarness>,
        repairs: readonly OnlineRepair[],
        options: Partial<Parameters<typeof runNextPendingOnlineUnit>[1]> = {},
      ) =>
        await runNextPendingOnlineUnit(harness.pool, {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs,
          reserveObserver: reserveHealthyObserver,
          log: () => undefined,
          ...options,
        });

      test("reads it once more without a budget and walks it on that read alone", async () => {
        const harness = createHarness();
        const reads: string[] = [];
        const records: unknown[] = [];
        let walks = 0;
        const answers: OnlineRepairCompletion[] = [
          { type: "incomplete", reason: "fixture rows remain" },
          { type: "complete" },
        ];
        const slow = {
          ...slowRepair(
            pendingRepair,
            harness,
            () => answers.shift() ?? { type: "complete" },
            reads,
          ),
          repair: async () => {
            walks += 1;
            return await Promise.resolve({ type: "complete" } as const);
          },
        } satisfies OnlineRepair;
        expect(
          await run(harness, [slow], {
            log: (record) => {
              records.push(record);
            },
          }),
        ).toEqual({
          type: "ran",
          step: {
            kind: "repair",
            name: pendingRepair.name,
            introducedBy: pendingRepair.introducedBy,
          },
          outcome: { type: "complete" },
          proven: [],
        });
        expect({ reads, walks }).toEqual({
          reads: [
            `${pendingRepair.name} bounded`,
            `${pendingRepair.name} unbounded`,
            `${pendingRepair.name} unbounded`,
          ],
          walks: 1,
        });
        expect(records).toEqual([
          {
            event: "migrate.online_repair_probe_timed_out",
            repair: pendingRepair.name,
            budgetMs: loadGateHealthConfig().readTimeoutMs,
          },
        ]);
        expectTimedOutProbeRestoresBudget(harness.statements);
        expect(harness.released()).toBe(true);
      });

      test("passes over it, proven, when the unbounded read finds it complete", async () => {
        const harness = createHarness();
        const reads: string[] = [];
        const slow = {
          ...slowRepair(
            pendingRepair,
            harness,
            () => ({ type: "complete" }),
            reads,
          ),
          repair: async () =>
            await Promise.reject(new Error("A complete repair is not walked")),
        } satisfies OnlineRepair;
        expect(await run(harness, [slow])).toEqual({
          type: "idle",
          proven: [
            pendingOnlineUnitKey({ kind: "repair", name: pendingRepair.name }),
          ],
        });
        expect(reads).toEqual([
          `${pendingRepair.name} bounded`,
          `${pendingRepair.name} unbounded`,
        ]);
      });

      test("reports it unread while the disk balance holds, reading its rows no further", async () => {
        const harness = createHarness();
        const reads: string[] = [];
        const slow = slowRepair(
          pendingRepair,
          harness,
          () => ({ type: "complete" }),
          reads,
        );
        expect(
          await run(harness, [slow], { indexGate: heldIndexGate }),
        ).toEqual({
          type: "unread",
          step: {
            kind: "repair",
            name: pendingRepair.name,
            introducedBy: pendingRepair.introducedBy,
          },
          reason: "the disk balance holds a completion read past its budget",
          proven: [],
        });
        expect(reads).toEqual([`${pendingRepair.name} bounded`]);
        expect(harness.released()).toBe(true);
      });

      test("a drain over it reaches idle, reading a complete slow repair once while a held one is retried", async () => {
        const harness = createHarness();
        const reads: string[] = [];
        const slow = {
          ...slowRepair(
            pendingRepair,
            harness,
            () => ({ type: "complete" }),
            reads,
          ),
          repair: async () =>
            await Promise.reject(new Error("A complete repair is not walked")),
        } satisfies OnlineRepair;
        // Held at its checkpoint once, then complete.
        const laterAnswers: OnlineRepairCompletion[] = [
          { type: "incomplete", reason: "fixture rows remain" },
          {
            type: "pending",
            reason: "fixture hold",
            cursor: null,
            holdUntil: null,
            heldSince: null,
          },
        ];
        const later = {
          ...laterRepair,
          readCompletion: async () => {
            reads.push(`${laterRepair.name} read`);
            return await Promise.resolve(
              laterAnswers.shift() ?? { type: "complete" },
            );
          },
          repair: async () =>
            await Promise.resolve({ type: "complete" } as const),
        } satisfies OnlineRepair;
        const outcomes: string[] = [];
        let clock = 0;
        expect(
          await drainPendingOnlineUnits({
            runUnit: async (skip, proven) =>
              await run(harness, [slow, later], { skip, proven }),
            now: () => clock,
            busyWindows: [],
            sleep: async (milliseconds) => {
              clock += milliseconds;
              await Promise.resolve();
            },
            stops: {
              counted: async () => await Promise.resolve([]),
              record: async () =>
                await Promise.reject(new Error("No unit is stopped here")),
              clear: async () =>
                await Promise.reject(new Error("No unit has a count here")),
            },
            onSetAside: () => undefined,
            ownerStopped: async () => await Promise.resolve(undefined),
            emit: (outcome) => {
              outcomes.push(
                outcome.type === "ran"
                  ? `${outcome.step.name} ${outcome.outcome.type}`
                  : outcome.type,
              );
            },
          }),
        ).toEqual({ units: 1, blocked: [] });
        expect(outcomes).toEqual([`${laterRepair.name} held`, "idle", "idle"]);
        expect(reads).toEqual([
          `${pendingRepair.name} bounded`,
          `${pendingRepair.name} unbounded`,
          `${laterRepair.name} read`,
          `${laterRepair.name} read`,
          `${laterRepair.name} read`,
        ]);
      });
    });

    test("sets a repair blocked on its rows aside, typed, so the next call reaches the units after it", async () => {
      const [skillKey, styleSetKey] = LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS;
      if (skillKey === undefined || styleSetKey === undefined) {
        throw new TypeError("Expected both library item key repairs");
      }
      const blockingKey =
        'Key (skill_id, organization_id)=(00000000-0000-4000-8000-000000000001, other) is not present in table "agent_skills".';
      const incomplete = async () =>
        await Promise.resolve({
          type: "incomplete",
          reason: "fixture key not validated",
        } as const);
      const violated = {
        ...skillKey,
        readCompletion: incomplete,
        repair: async () => {
          await Promise.resolve();
          throw new OnlineConstraintViolatedError({
            message: "fixture rows break the key",
            tableName: "library_usage_items",
            constraintName: skillKey.name,
            blockingKey,
            cause: undefined,
          });
        },
      } satisfies OnlineRepair;
      let laterRepaired = false;
      const later = {
        ...styleSetKey,
        readCompletion: async () =>
          laterRepaired ? { type: "complete" as const } : await incomplete(),
        repair: async () => {
          laterRepaired = true;
          return await Promise.resolve({ type: "complete" } as const);
        },
      } satisfies OnlineRepair;
      const run = async (skip: ReadonlySet<string>) =>
        await runNextPendingOnlineUnit(createHarness().pool, {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs: [violated, later],
          reserveObserver: reserveHealthyObserver,
          log: () => undefined,
          skip,
        });
      expect(await run(new Set())).toEqual({
        type: "ran",
        step: {
          kind: "repair",
          name: skillKey.name,
          introducedBy: skillKey.introducedBy,
        },
        outcome: {
          type: "blocked",
          reason: "fixture rows break the key",
          tableName: "library_usage_items",
          constraintName: skillKey.name,
          blockingKey,
        },
        proven: [],
      });
      expect(laterRepaired).toBe(false);
      const blocked = pendingOnlineUnitKey({
        kind: "repair",
        name: skillKey.name,
      });
      expect(await run(new Set([blocked]))).toMatchObject({
        type: "ran",
        step: { kind: "repair", name: styleSetKey.name },
        outcome: { type: "complete" },
      });
      expect(laterRepaired).toBe(true);
      // Any other failure still fails the run.
      const failing = {
        ...violated,
        repair: async () => {
          await Promise.resolve();
          throw new TypeError("fixture failure");
        },
      } satisfies OnlineRepair;
      expect(
        await rejectionOf(
          runNextPendingOnlineUnit(createHarness().pool, {
            indexGate: healthyIndexGate,
            timing: { clock: () => 0, emit: () => undefined },
            repairs: [failing],
            reserveObserver: reserveHealthyObserver,
            log: () => undefined,
          }),
        ),
      ).toMatchObject({ message: "fixture failure" });
    });

    test("names a repair whose completion read fails, typed, and sets it aside", async () => {
      const [skillKey, styleSetKey] = LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS;
      if (skillKey === undefined || styleSetKey === undefined) {
        throw new TypeError("Expected both library item key repairs");
      }
      const unreadable = {
        ...skillKey,
        readCompletion: async () => {
          await Promise.resolve();
          throw new SQL.PostgresError("completion read statement timeout", {
            code: "ERR_POSTGRES_SERVER_ERROR",
            errno: "57014",
            detail: "",
            hint: "",
            severity: "ERROR",
          });
        },
      } satisfies OnlineRepair;
      let laterRepaired = false;
      const later = {
        ...styleSetKey,
        readCompletion: async () =>
          await Promise.resolve(
            laterRepaired
              ? ({ type: "complete" } as const)
              : ({ type: "incomplete", reason: "fixture key" } as const),
          ),
        repair: async () => {
          laterRepaired = true;
          return await Promise.resolve({ type: "complete" } as const);
        },
      } satisfies OnlineRepair;
      const harness = createHarness();
      const run = async (skip: ReadonlySet<string>) =>
        await runNextPendingOnlineUnit(harness.pool, {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs: [unreadable, later],
          reserveObserver: reserveHealthyObserver,
          log: () => undefined,
          skip,
        });
      expect(await run(new Set())).toEqual({
        type: "ran",
        step: {
          kind: "repair",
          name: skillKey.name,
          introducedBy: skillKey.introducedBy,
        },
        outcome: {
          type: "unread",
          reason: `Online repair ${skillKey.name}: its completion could not be read (57014)`,
          code: "57014",
        },
        proven: [],
      });
      // The session goes back with the timeout it came with.
      expect(harness.statements).toContain(RESTORED_SESSION_TIMEOUT);
      expect(laterRepaired).toBe(false);
      const unread = pendingOnlineUnitKey({
        kind: "repair",
        name: skillKey.name,
      });
      expect(await run(new Set([unread]))).toMatchObject({
        type: "ran",
        step: { kind: "repair", name: styleSetKey.name },
        outcome: { type: "complete" },
      });
      expect(laterRepaired).toBe(true);
    });

    test("leaves a missing finalized index to migrate", async () => {
      if (!finalizedIndex) {
        throw new TypeError("Expected a finalized index");
      }
      const harness = createHarness({
        missingIndexes: [finalizedIndex.name],
      });
      expect(await runPending(harness.pool)).toEqual({
        type: "idle",
        proven: pendingRepairKeys,
      });
      expect(builds(harness.statements)).toEqual([]);
    });
  });

  test("every online step reports its duration, in the order the phase runs them", async () => {
    const harness = createHarness();
    const records: MigrationTimingRecord[] = [];
    let now = 0;

    await runOnlineMigrations(harness.pool, {
      repairs: ONLINE_MIGRATION_REPAIRS,
      timing: {
        clock: () => (now += 5),
        emit: (record) => {
          records.push(record);
        },
      },
    });

    const steps = records.flatMap((record) =>
      record.event === "migrate.online_step_duration" ? [record] : [],
    );
    expect(steps).toHaveLength(records.length);
    const named = (kind: string) =>
      steps.filter((step) => step.kind === kind).map(({ name }) => name);
    expect(named("index")).toEqual(
      ONLINE_MIGRATION_INDEXES.map(({ name }) => name),
    );
    expect(named("cutover")).toEqual(
      ONLINE_MIGRATION_INDEX_CUTOVERS.map(({ final }) => final.name),
    );
    expect(named("replacement_drop").length).toBeGreaterThan(0);
    // Indexes, then cutovers, then the replaced indexes they retire.
    expect(steps.map(({ kind }) => kind)).toEqual(
      [...steps.map(({ kind }) => kind)].toSorted(
        (left, right) =>
          ["index", "cutover", "replacement_drop", "repair"].indexOf(left) -
          ["index", "cutover", "replacement_drop", "repair"].indexOf(right),
      ),
    );
    for (const step of steps) {
      expect(step.durationMs, step.name).toBe(5);
      expect(step.retriesSpent, step.name).toBe(0);
      expect(step.outcome, step.name).toBe("complete");
    }
  });

  describe("an index that waits for a repair", () => {
    const [index, sibling] = ONLINE_MIGRATION_INDEXES.filter(
      ({ name }) => onlineStepLifecycle("index", name) === ONLINE_SCOPE.pending,
    ).filter(declaresOnlineBuild);
    if (!index || !sibling) {
      throw new TypeError("Expected two pending indexes");
    }
    const held = {
      type: "pending",
      reason: "fixture hold",
      cursor: null,
      holdUntil: null,
      heldSince: null,
    } as const;
    const repairStep = {
      kind: "repair",
      name: "required-fixture",
      introducedBy: "20200101000000_required_fixture",
    } as const;
    const indexStep = {
      kind: "index",
      name: index.name,
      introducedBy: index.introducedBy,
    } as const;

    /** Reads incomplete until `outcome` leaves it otherwise. */
    const fixture = (outcome?: OnlineRepairCompletion) => {
      const after = outcome ?? ({ type: "complete" } as const);
      let completion: OnlineRepairCompletion = {
        type: "incomplete",
        reason: "fixture rows remain",
      };
      const calls = { reads: 0, repairs: 0 };
      const repair = {
        name: repairStep.name,
        introducedBy: repairStep.introducedBy,
        needsIndexes: [],
        readCompletion: async () => {
          calls.reads += 1;
          return await Promise.resolve(completion);
        },
        repair: async () => {
          calls.repairs += 1;
          completion = after;
          return await Promise.resolve({ type: "complete" } as const);
        },
      } satisfies OnlineRepair;
      return { calls, repair };
    };
    const isBuild = (statement: string) =>
      statement.includes("INDEX CONCURRENTLY");

    type WalkOptions = {
      missingIndexes?: readonly string[];
      repair: OnlineRepair;
      requiredRepairs?: ReadonlyMap<string, OnlineRepair>;
      settledRepairs?: readonly string[];
    };
    const walk = async ({
      missingIndexes = [index.name],
      repair,
      requiredRepairs,
      settledRepairs = [],
    }: WalkOptions) => {
      const harness = createHarness({ missingIndexes, settledRepairs });
      const records: unknown[] = [];
      const steps: string[] = [];
      const run = await Result.tryPromise({
        try: async () =>
          await runOnlineMigrations(harness.pool, {
            repairs: [repair],
            settlement: "tracked",
            ...(requiredRepairs === undefined ? {} : { requiredRepairs }),
            log: (record) => {
              records.push(record);
            },
            timing: {
              clock: () => 0,
              emit: (record) => {
                if (record.event === "migrate.online_step_duration") {
                  steps.push(`${record.kind}:${record.name}`);
                }
              },
            },
          }),
        catch: (cause: unknown) => cause,
      });
      return { harness, records, run, steps };
    };

    test("the repair runs once, just before its index; every other step keeps its order", async () => {
      const declared = fixture();
      const { harness, records, run, steps } = await walk({
        repair: declared.repair,
        requiredRepairs: new Map([[index.name, declared.repair]]),
        settledRepairs: [repairStep.name],
      });
      expect(run).toEqual(Result.ok({ type: "complete" }));
      // Read before and after its walk, and not again in the repair phase.
      expect(declared.calls).toEqual({ reads: 2, repairs: 1 });
      const repairAt = steps.indexOf(`repair:${repairStep.name}`);
      expect(steps.at(repairAt + 1)).toBe(`index:${index.name}`);
      // Reported as in the repair phase, and once.
      expect(records).toEqual([
        {
          event: "migrate.online_repair_regressed",
          severity: "ERROR",
          repairs: [
            {
              name: repairStep.name,
              introducedBy: repairStep.introducedBy,
              reason: "fixture rows remain",
            },
          ],
        },
      ]);

      const today = fixture();
      const undeclared = await walk({
        repair: today.repair,
        settledRepairs: [repairStep.name],
      });
      // Undeclared, the same repair runs last, after every index.
      expect(undeclared.steps.at(-1)).toBe(`repair:${repairStep.name}`);
      expect(undeclared.records).toEqual(records);
      const others = (all: readonly string[]) =>
        all.filter((step) => !step.startsWith("repair:"));
      expect(others(steps)).toEqual(others(undeclared.steps));
      expect(harness.statements.filter(isBuild)).toEqual(
        undeclared.harness.statements.filter(isBuild),
      );
    });

    test("two indexes that wait for one repair have it run once", async () => {
      const { calls, repair } = fixture();
      const { harness, run } = await walk({
        missingIndexes: [index.name, sibling.name],
        repair,
        requiredRepairs: new Map([
          [index.name, repair],
          [sibling.name, repair],
        ]),
      });
      expect(run).toEqual(Result.ok({ type: "complete" }));
      expect(calls).toEqual({ reads: 2, repairs: 1 });
      expect(harness.statements.filter(isBuild)).toHaveLength(2);
    });

    test("an index already built leaves its repair to the repair phase", async () => {
      const { calls, repair } = fixture();
      const { steps } = await walk({
        missingIndexes: [],
        repair,
        requiredRepairs: new Map([[index.name, repair]]),
      });
      expect(calls.repairs).toBe(1);
      expect(steps.at(-1)).toBe(`repair:${repairStep.name}`);
    });

    test("a repair that fails stops the run before the index, by name", async () => {
      const repair = {
        ...fixture().repair,
        repair: async () => {
          await Promise.resolve();
          throw new TypeError("fixture failure");
        },
      } satisfies OnlineRepair;
      const { harness, records, run } = await walk({
        missingIndexes: [index.name, sibling.name],
        repair,
        requiredRepairs: new Map([[index.name, repair]]),
      });
      expect(run.isErr() ? run.error : undefined).toMatchObject({
        message: "fixture failure",
      });
      expect(harness.statements.filter(isBuild)).toEqual([]);
      expect(records).toEqual([
        {
          event: "migrate.online_index_withheld",
          index: index.name,
          repair: repairStep.name,
          reason:
            "the repair failed; resolve what it reports, then run the migration again",
        },
      ]);
    });

    test("a held repair defers the run at the index", async () => {
      const { repair } = fixture(held);
      const { harness, records, run } = await walk({
        missingIndexes: [index.name, sibling.name],
        repair,
        requiredRepairs: new Map([[index.name, repair]]),
      });
      expect(run).toEqual(
        Result.ok({
          type: "deferred",
          step: repairStep.name,
          attempt: "not_started",
          retryAfterMs: healthyIndexGate.config.retryMs,
          reason: "fixture hold",
        }),
      );
      expect(harness.statements.filter(isBuild)).toEqual([]);
      expect(records.at(-1)).toEqual({
        event: "migrate.online_index_withheld",
        index: index.name,
        repair: repairStep.name,
        reason: "the repair is held; the migration resumes it: fixture hold",
      });
    });

    const runPendingUnit = async (
      repair: OnlineRepair,
      skip: readonly string[] = [],
    ) => {
      const harness = createHarness({
        missingIndexes: [index.name, sibling.name],
      });
      const outcome = await runNextPendingOnlineUnit(harness.pool, {
        indexGate: healthyIndexGate,
        timing: { clock: () => 0, emit: () => undefined },
        repairs: [],
        requiredRepairs: new Map([[index.name, repair]]),
        reserveObserver: reserveHealthyObserver,
        log: () => undefined,
        skip: new Set(skip),
      });
      return { outcome, builds: harness.statements.filter(isBuild) };
    };

    test("the pending runner walks the repair first, then builds the index", async () => {
      const { calls, repair } = fixture();
      const first = await runPendingUnit(repair);
      expect(first).toEqual({
        outcome: {
          type: "ran",
          step: repairStep,
          heldBack: indexStep,
          outcome: { type: "complete" },
          proven: [],
        },
        builds: [],
      });
      const second = await runPendingUnit(repair);
      expect(second.outcome).toEqual({
        type: "ran",
        step: indexStep,
        outcome: { type: "complete" },
        proven: [pendingOnlineUnitKey(repairStep)],
      });
      expect(second.builds).not.toEqual([]);
      expect(calls.repairs).toBe(1);
    });

    test("a held repair holds back only its own index", async () => {
      const { repair } = fixture(held);
      const { outcome, builds } = await runPendingUnit(repair);
      expect(outcome).toEqual({
        type: "ran",
        step: repairStep,
        heldBack: indexStep,
        outcome: { type: "held", reason: "fixture hold" },
        proven: [],
      });
      expect(builds).toEqual([]);
      const next = await runPendingUnit(repair, [
        pendingOnlineUnitKey(repairStep),
        pendingOnlineUnitKey(indexStep),
      ]);
      expect(next.outcome).toMatchObject({
        type: "ran",
        step: { kind: "index", name: sibling.name },
        outcome: { type: "complete" },
      });
    });

    test("a repair the caller skips is not walked again for another index", async () => {
      const { calls, repair } = fixture();
      const { outcome, builds } = await runPendingUnit(repair, [
        pendingOnlineUnitKey(repairStep),
      ]);
      expect(outcome).toEqual({
        type: "waiting",
        step: indexStep,
        needs: repairStep,
        proven: [],
      });
      // Not read either: a failed read would replace why it was set aside.
      expect(calls).toEqual({ reads: 0, repairs: 0 });
      expect(builds).toEqual([]);
    });

    test("a required repair waits for an index it needs, as any other does", async () => {
      const entry = [...REQUIRED_REPAIRS].find(
        ([, { needsIndexes }]) => needsIndexes.length > 0,
      );
      const [waitingName, required] = entry ?? [];
      const waitingIndex = ONLINE_MIGRATION_INDEXES.find(
        ({ name }) => name === waitingName,
      );
      const needed = ONLINE_MIGRATION_INDEXES.find(
        ({ name }) => name === required?.needsIndexes.at(0),
      );
      if (
        required === undefined ||
        waitingIndex === undefined ||
        needed === undefined
      ) {
        throw new TypeError("Expected a required repair that needs an index");
      }
      const unitOf = (
        kind: "index" | "repair",
        { name, introducedBy }: Pick<OnlineRepair, "name" | "introducedBy">,
      ) => ({ kind, name, introducedBy }) as const;
      const { calls, repair } = fixture();
      const outcome = await runNextPendingOnlineUnit(
        createHarness({ missingIndexes: [needed.name, waitingIndex.name] })
          .pool,
        {
          indexGate: healthyIndexGate,
          timing: { clock: () => 0, emit: () => undefined },
          repairs: [],
          requiredRepairs: new Map([
            [
              waitingIndex.name,
              {
                ...required,
                readCompletion: repair.readCompletion,
                repair: repair.repair,
              },
            ],
          ]),
          reserveObserver: reserveHealthyObserver,
          log: () => undefined,
          skip: new Set([pendingOnlineUnitKey(unitOf("index", needed))]),
        },
      );
      expect(outcome).toEqual({
        type: "waiting",
        step: unitOf("repair", required),
        needs: unitOf("index", needed),
        heldBack: unitOf("index", waitingIndex),
        proven: [],
      });
      expect(calls.repairs).toBe(0);
    });

    test("a legacy index stays while the index that replaces it is set aside", async () => {
      const replacement = ONLINE_INDEX_REPLACEMENTS.find(
        ({ legacyName, replacementNames }) =>
          onlineStepLifecycle("replacement_drop", legacyName) ===
            ONLINE_SCOPE.pending && replacementNames.length === 1,
      );
      const [replacing] = replacement?.replacementNames ?? [];
      if (replacement === undefined || replacing === undefined) {
        throw new TypeError("Expected a pending retirement");
      }
      const nextUnit = async (skip: readonly string[]) =>
        await runNextPendingOnlineUnit(
          createHarness({
            missingIndexes: skip.length === 0 ? [] : [replacing],
            retiredIndexes: ONLINE_INDEX_REPLACEMENTS.map(
              ({ legacyName }) => legacyName,
            ).filter((name) => name !== replacement.legacyName),
          }).pool,
          {
            indexGate: healthyIndexGate,
            timing: { clock: () => 0, emit: () => undefined },
            repairs: [],
            reserveObserver: reserveHealthyObserver,
            log: () => undefined,
            skip: new Set(skip),
          },
        );
      expect(await nextUnit([])).toMatchObject({
        type: "ran",
        step: { kind: "replacement_drop", name: replacement.legacyName },
      });
      expect(
        await nextUnit([
          pendingOnlineUnitKey({ kind: "index", name: replacing }),
        ]),
      ).toMatchObject({
        type: "waiting",
        step: { kind: "replacement_drop", name: replacement.legacyName },
        needs: { kind: "index", name: replacing },
      });
    });
  });

  test("a deferred index is the last step reported, as deferred", async () => {
    const harness = createHarness({
      indexStates: { [REPORT_EXPORT_INDEX]: [undefined, undefined] },
    });
    const records: MigrationTimingRecord[] = [];

    const outcome = await runOnlineMigrations(harness.pool, {
      repairs: [],
      indexGate: {
        ...healthyIndexGate,
        ebs: {
          type: "reader",
          read: async () => ({
            indicator: "ebs_balance",
            kind: "unknown",
            value: null,
            threshold: 70,
            observedAt: null,
            reason: "Injected unavailable metric",
          }),
        },
      },
      timing: {
        clock: () => 0,
        emit: (record) => {
          records.push(record);
        },
      },
    });

    expect(outcome.type).toBe("deferred");
    expect(records.at(-1)).toEqual({
      event: "migrate.online_step_duration",
      kind: "index",
      name: REPORT_EXPORT_INDEX,
      durationMs: 0,
      retriesSpent: 0,
      outcome: "deferred",
    });
  });

  test("creates a missing index online and verifies completion", async () => {
    for (const { name } of ONLINE_MIGRATION_INDEXES.filter(
      declaresOnlineBuild,
    )) {
      const harness = createHarness({ missingIndexes: [name] });

      await runOnlineMigrations(harness.pool, { repairs: [] });

      expect(
        indexOfStatement(harness.statements, `INDEX CONCURRENTLY "${name}"`),
        name,
      ).toBeGreaterThan(-1);
      expect(harness.released()).toBe(true);
    }
  });

  test("refuses an online build without a declared create statement", async () => {
    const declared = ONLINE_MIGRATION_INDEXES.find(
      ({ name }) => name === REPORT_EXPORT_INDEX,
    );
    if (!declared) {
      throw new TypeError("Expected the report export index declaration");
    }
    const index = {
      definitionBody: declared.definitionBody,
      isUnique: declared.isUnique,
      name: declared.name,
      tableName: declared.tableName,
    };
    const harness = createHarness({
      indexStates: { [REPORT_EXPORT_INDEX]: [false, undefined] },
    });
    const connection = await harness.pool.reserve();

    const rejection = await rejectionOf(
      ensureOnlineIndexValid({
        connection,
        gate: healthyIndexGate,
        index,
        reserveObserver: reserveHealthyObserver,
      }),
    );

    expect(String(rejection)).toContain(
      `Required migration index ${REPORT_EXPORT_INDEX} is missing`,
    );
    expect(indexOfStatement(harness.statements, CREATE_INDEX_FRAGMENT)).toBe(
      -1,
    );
  });

  /**
   * A gate that sleeps until health returns would hold the migrate run for
   * that long. A held build ends the phase instead, and nothing after it runs:
   * later steps may depend on the index it would have built.
   */
  test("defers at an index the gate holds, without waiting or running a later step", async () => {
    const heldIndexAt = ONLINE_MIGRATION_INDEXES.findIndex(
      ({ name }) => name === REPORT_EXPORT_INDEX,
    );
    const laterIndexes = ONLINE_MIGRATION_INDEXES.slice(heldIndexAt + 1);
    expect(laterIndexes.length).toBeGreaterThan(0);
    const harness = createHarness({
      indexStates: {
        [REPORT_EXPORT_INDEX]: [undefined, undefined, undefined, true],
      },
    });
    const waits: number[] = [];

    const held = await runOnlineMigrations(harness.pool, {
      repairs: ONLINE_MIGRATION_REPAIRS,
      indexGate: {
        ...healthyIndexGate,
        ebs: {
          type: "reader",
          read: async () => ({
            indicator: "ebs_balance",
            kind: "unknown",
            value: null,
            threshold: 70,
            observedAt: null,
            reason: "Injected unavailable metric",
          }),
        },
        wait: async (milliseconds) => {
          waits.push(milliseconds);
        },
      },
    });

    expect(held).toEqual({
      type: "deferred",
      step: REPORT_EXPORT_INDEX,
      attempt: "not_started",
      retryAfterMs: healthyIndexGate.config.retryMs,
    });
    expect(waits).toEqual([]);
    expect(indexOfStatement(harness.statements, CREATE_INDEX_FRAGMENT)).toBe(
      -1,
    );
    for (const { name } of laterIndexes) {
      expect(indexOfStatement(harness.statements, `"${name}"`), name).toBe(-1);
    }
    expect(indexOfStatement(harness.statements, FILTER_INDEX)).toBe(-1);
    expect(
      indexOfStatement(harness.statements, "DROP INDEX CONCURRENTLY IF EXISTS"),
    ).toBe(-1);
    expect(indexOfStatement(harness.statements, "pg_constraint")).toBe(-1);
    expect(
      indexOfStatement(
        harness.statements,
        "pg_advisory_unlock(hashtext('stella-online-migrations'))",
      ),
    ).toBeGreaterThan(-1);
    expect(harness.released()).toBe(true);

    // The next run resumes at the held index once the gate admits it, and
    // only then reaches the steps after it.
    const resumedAt = harness.statements.length;
    expect(
      await runOnlineMigrations(harness.pool, {
        repairs: ONLINE_MIGRATION_REPAIRS,
      }),
    ).toEqual({
      type: "complete",
    });
    const resumed = harness.statements.slice(resumedAt);
    expect(
      indexOfStatement(
        resumed,
        `${CREATE_INDEX_FRAGMENT} "${REPORT_EXPORT_INDEX}"`,
      ),
    ).toBeGreaterThan(-1);
    expect(indexOfStatement(resumed, "pg_constraint")).toBeGreaterThan(-1);
  });

  for (const { final, staged } of ONLINE_MIGRATION_INDEX_CUTOVERS) {
    for (const stage of ["missing", "invalid"] as const) {
      test(`a held ${stage} stage preserves ${final.name} and defers every later phase`, async () => {
        const harness = createHarness({
          indexStates: {
            [final.name]: [
              {
                definitionBody:
                  "ON public.case_law_decisions USING btree (updated_at, id)",
                isValid: true,
              },
            ],
            [staged.name]: [stage === "missing" ? undefined : false],
          },
        });
        const waits: number[] = [];
        expect(
          await runOnlineMigrations(harness.pool, {
            repairs: ONLINE_MIGRATION_REPAIRS,
            indexGate: {
              ...heldIndexGate,
              wait: async (milliseconds) => {
                waits.push(milliseconds);
              },
            },
          }),
        ).toEqual({
          type: "deferred",
          step: staged.name,
          attempt: "not_started",
          retryAfterMs: heldIndexGate.config.retryMs,
        });
        expect(waits).toEqual([]);
        for (const fragment of [
          CREATE_INDEX_FRAGMENT,
          REINDEX_FRAGMENT,
          DROP_INDEX_FRAGMENT,
          "ALTER INDEX",
          "pg_constraint",
          "database_backfill_states",
        ]) {
          expect(indexOfStatement(harness.statements, fragment), fragment).toBe(
            -1,
          );
        }
        expect(harness.released()).toBe(true);
      });
    }
  }

  test("online migration retries share the hold through the actual index gate and alert once", async () => {
    const harness = createHarness({
      indexStates: { [REPORT_EXPORT_INDEX]: [undefined] },
    });
    const hold = createOnlineIndexHold();
    let now = testClock();
    const records: unknown[] = [];
    const indexGate = {
      ...heldIndexGate,
      hold,
      clock: () => now,
      log: (record: unknown) => {
        records.push(record);
      },
    };
    const run = async () => {
      expect(
        await runOnlineMigrations(harness.pool, { indexGate, repairs: [] }),
      ).toMatchObject({
        type: "deferred",
        step: REPORT_EXPORT_INDEX,
      });
    };
    const alerts = () =>
      records.filter(
        (record) =>
          typeof record === "object" &&
          record !== null &&
          "event" in record &&
          record.event === "database_load_gate_held_too_long",
      );
    await run();
    expect(hold.current).toEqual({ type: "held", since: now });
    expect(alerts()).toHaveLength(0);
    now += indexGate.config.health.maxHeldMs + 1;
    await run();
    expect(alerts()).toHaveLength(1);
    await run();
    expect(alerts()).toHaveLength(1);
    expect(hold.current).toEqual({ type: "alerted", since: testClock() });
  });

  test("concurrently repairs an interrupted invalid build", async () => {
    const harness = createHarness({
      indexStates: { [CREDENTIAL_INDEX]: [false, false, true] },
    });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    expect(
      indexOfStatement(
        harness.statements,
        `${REINDEX_FRAGMENT} public."${CREDENTIAL_INDEX}"`,
      ),
    ).toBeGreaterThan(-1);
    expect(harness.released()).toBe(true);
  });

  /**
   * A concurrent build interrupted after PostgreSQL marked the index ready
   * leaves it INVALID but maintained, and a unique one keeps rejecting
   * duplicates. Dropping it before its replacement is valid would let a
   * duplicate commit, after which the rebuild fails for good.
   */
  test("never drops a ready invalid index it repairs, so uniqueness stays enforced", async () => {
    const readyInvalid = { isReady: true, isValid: false } as const;
    expect(ONLINE_MIGRATION_INDEXES.some(({ isUnique }) => isUnique)).toBe(
      true,
    );
    for (const { name } of ONLINE_MIGRATION_INDEXES) {
      const harness = createHarness({
        indexStates: { [name]: [readyInvalid, readyInvalid, true] },
      });

      // The rebuild alone. A required repair reads the index state once more;
      // online-repairs-beside-writer.postgres.test.ts runs the real one.
      await runOnlineMigrations(harness.pool, {
        repairs: [],
        requiredRepairs: new Map(),
      });

      expect(
        indexOfStatement(
          harness.statements,
          `${DROP_INDEX_FRAGMENT} public."${name}"`,
        ),
        name,
      ).toBe(-1);
      expect(
        indexOfStatement(
          harness.statements,
          `${REINDEX_FRAGMENT} public."${name}"`,
        ),
        name,
      ).toBeGreaterThan(-1);
      expect(
        indexOfStatement(harness.statements, `INDEX CONCURRENTLY "${name}"`),
        name,
      ).toBe(-1);
    }
  });

  test("drops an interrupted reindex artifact before retrying", async () => {
    const artifactName = `${CREDENTIAL_INDEX}_ccnew`;
    const harness = createHarness({
      artifacts: {
        [CREDENTIAL_INDEX]: [{ isValid: false, name: artifactName }],
      },
      indexStates: { [CREDENTIAL_INDEX]: [false, false, true] },
    });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    const drop = indexOfStatement(
      harness.statements,
      `${DROP_INDEX_FRAGMENT} public."${artifactName}"`,
    );
    expect(drop).toBeGreaterThan(-1);
    expect(
      indexOfStatement(
        harness.statements,
        `${REINDEX_FRAGMENT} public."${CREDENTIAL_INDEX}"`,
      ),
    ).toBeGreaterThan(drop);
  });

  test("repairs an invalid chat run index after an interrupted build", async () => {
    expect(
      ONLINE_MIGRATION_INDEXES.some(({ name }) => name === CHAT_RUN_INDEX),
    ).toBe(true);
    const artifactName = `${CHAT_RUN_INDEX}_ccnew`;
    const harness = createHarness({
      artifacts: {
        [CHAT_RUN_INDEX]: [{ isValid: false, name: artifactName }],
      },
      indexStates: { [CHAT_RUN_INDEX]: [false, false, true] },
    });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    const drop = indexOfStatement(
      harness.statements,
      `${DROP_INDEX_FRAGMENT} public."${artifactName}"`,
    );
    const repair = indexOfStatement(
      harness.statements,
      `${REINDEX_FRAGMENT} public."${CHAT_RUN_INDEX}"`,
    );
    expect(drop).toBeGreaterThan(-1);
    expect(repair).toBeGreaterThan(drop);
    expect(harness.released()).toBe(true);
  });

  test("rejects a valid same-named index with the wrong definition", async () => {
    const harness = createHarness({
      indexStates: {
        [CREDENTIAL_INDEX]: [
          {
            definitionBody: "ON public.account USING btree (id)",
            isValid: true,
          },
        ],
      },
    });

    const rejection: unknown = await runOnlineMigrations(harness.pool, {
      repairs: [],
    })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(rejection).toMatchObject({
      message: `Required migration index ${CREDENTIAL_INDEX} has an unexpected definition`,
    });
  });

  test("startup validation rejects an invalid required index", async () => {
    const harness = createHarness({
      indexStates: { [CREDENTIAL_INDEX]: [false] },
    });

    const rejection: unknown = await reportOnlineMigrations(harness.pool)
      .then(() => null)
      .catch((error: unknown) => error);

    expect(rejection).toMatchObject({
      message: expect.stringMatching(
        new RegExp(
          `Online index ${CREDENTIAL_INDEX} introduced by .* is not complete:`,
          "u",
        ),
      ),
    });
    expect(indexOfStatement(harness.statements, REINDEX_FRAGMENT)).toBe(-1);
  });

  test("startup refuses an incomplete code-owned index retirement", async () => {
    const retirementName = "case_law_provision_citations_work_subtree_idx";
    const harness = createHarness({
      retiredIndexes: ONLINE_INDEX_REPLACEMENTS.map(
        ({ legacyName }) => legacyName,
      ).filter((name) => name !== retirementName),
    });
    expect(
      await rejectionOf(reportOnlineMigrations(harness.pool)),
    ).toMatchObject({
      message: `Online replacement_drop ${retirementName} owned by src/db/online-migrations.ts is not complete: retired index remains`,
    });
  });

  test("retires a legacy index only after publisher and fallback replacements validate", async () => {
    const harness = createHarness({ retiredIndexes: [] });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    const dropOffset = indexOfStatement(
      harness.statements,
      `DROP INDEX CONCURRENTLY IF EXISTS public."${LEGACY_SOURCE_CASE_INDEX}"`,
    );
    for (const replacement of [
      SOURCE_DOCUMENT_INDEX,
      FALLBACK_IDENTITY_INDEX_NAME,
    ]) {
      const replacementOffset = indexOfStatement(
        harness.statements,
        replacement,
      );
      expect(replacementOffset).toBeGreaterThan(-1);
      expect(dropOffset).toBeGreaterThan(replacementOffset);
    }
  });

  test("retires the docket-only fallback index after both decision replacements validate", async () => {
    const harness = createHarness({ retiredIndexes: [] });
    await runOnlineMigrations(harness.pool, { repairs: [] });
    const dropOffset = indexOfStatement(
      harness.statements,
      `DROP INDEX CONCURRENTLY IF EXISTS public."${PREVIOUS_FALLBACK_DECISION_INDEX}"`,
    );
    for (const replacement of [
      FALLBACK_IDENTITY_INDEX_NAME,
      FALLBACK_CONTENT_INDEX_NAME,
    ]) {
      const replacementOffset = indexOfStatement(
        harness.statements,
        replacement,
      );
      expect(replacementOffset).toBeGreaterThan(-1);
      expect(dropOffset).toBeGreaterThan(replacementOffset);
    }
  });

  test("retires the broad document index only after its exact replacement validates", async () => {
    const harness = createHarness({
      retiredIndexes: [],
      missingIndexes: [DOCUMENT_DATE_INDEX],
    });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    const createOffset = indexOfStatement(
      harness.statements,
      `${CREATE_INDEX_FRAGMENT} "${DOCUMENT_DATE_INDEX}"`,
    );
    const dropOffset = indexOfStatement(
      harness.statements,
      `DROP INDEX CONCURRENTLY IF EXISTS public."${LEGACY_DOCUMENT_DATE_INDEX}"`,
    );
    expect(createOffset).toBeGreaterThan(-1);
    expect(dropOffset).toBeGreaterThan(createOffset);
  });

  test("preserves the broad document index when its replacement loses validity", async () => {
    const harness = createHarness({
      retiredIndexes: [],
      indexStates: { [DOCUMENT_DATE_INDEX]: [true, false] },
    });

    const rejection: unknown = await runOnlineMigrations(harness.pool, {
      repairs: [],
    })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({
      message: `Required migration index ${DOCUMENT_DATE_INDEX} is not ready`,
    });
    expect(indexOfStatement(harness.statements, CREATE_INDEX_FRAGMENT)).toBe(
      -1,
    );
    expect(indexOfStatement(harness.statements, REINDEX_FRAGMENT)).toBe(-1);
    expect(
      indexOfStatement(harness.statements, LEGACY_DOCUMENT_DATE_INDEX),
    ).toBe(-1);
  });

  test("retires the account issuer index only after its replacement validates", async () => {
    const harness = createHarness({ retiredIndexes: [] });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    expect(
      indexOfStatement(
        harness.statements,
        `DROP INDEX CONCURRENTLY IF EXISTS public."${LEGACY_ACCOUNT_INDEX}"`,
      ),
    ).toBeGreaterThan(indexOfStatement(harness.statements, ACCOUNT_INDEX));
  });

  test("preserves the account issuer index when its replacement is not ready", async () => {
    // Valid on the index phase's read, not ready on the retirement gate's:
    // the phase has to pass for the gate to be what refuses, and an invalid
    // state on both reads would fail during the phase instead, leaving the
    // legacy drop unreached for the wrong reason.
    const harness = createHarness({
      retiredIndexes: [],
      indexStates: { [ACCOUNT_INDEX]: [true, false] },
    });

    const rejection: unknown = await runOnlineMigrations(harness.pool, {
      repairs: [],
    })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({
      message: `Required migration index ${ACCOUNT_INDEX} is not ready`,
    });
    // The phase found the replacement valid, so it neither rebuilt nor
    // reindexed it; the gate is the only thing that refused.
    expect(indexOfStatement(harness.statements, CREATE_INDEX_FRAGMENT)).toBe(
      -1,
    );
    expect(indexOfStatement(harness.statements, REINDEX_FRAGMENT)).toBe(-1);
    expect(indexOfStatement(harness.statements, LEGACY_ACCOUNT_INDEX)).toBe(-1);
  });

  test("preserves a legacy index when a replacement is not ready", async () => {
    // Valid on the index phase's read, not ready on the retirement gate's, so
    // the gate is what refuses. Invalid on both reads would fail during the
    // phase instead and never reach the gate this test is about.
    const harness = createHarness({
      retiredIndexes: [],
      indexStates: { [FALLBACK_IDENTITY_INDEX_NAME]: [true, false] },
    });

    const rejection: unknown = await runOnlineMigrations(harness.pool, {
      repairs: [],
    })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({
      message: `Required migration index ${FALLBACK_IDENTITY_INDEX_NAME} is not ready`,
    });
    // The phase found both replacements valid, so it neither rebuilt nor
    // reindexed either one.
    expect(indexOfStatement(harness.statements, CREATE_INDEX_FRAGMENT)).toBe(
      -1,
    );
    expect(indexOfStatement(harness.statements, REINDEX_FRAGMENT)).toBe(-1);
    expect(indexOfStatement(harness.statements, LEGACY_SOURCE_CASE_INDEX)).toBe(
      -1,
    );
  });

  test("defers at a replaced index the gate holds, keeping it and skipping later steps", async () => {
    const harness = createHarness({ retiredIndexes: [] });
    const records: MigrationTimingRecord[] = [];
    const firstLegacy = ONLINE_INDEX_REPLACEMENTS.at(0)?.legacyName;
    if (firstLegacy === undefined) {
      throw new TypeError("Expected a replaced index");
    }

    const outcome = await runOnlineMigrations(harness.pool, {
      repairs: ONLINE_MIGRATION_REPAIRS,
      indexGate: heldIndexGate,
      timing: {
        clock: () => 0,
        emit: (record) => {
          records.push(record);
        },
      },
    });

    expect(outcome).toEqual({
      type: "deferred",
      step: firstLegacy,
      attempt: "not_started",
      retryAfterMs: heldIndexGate.config.retryMs,
    });
    expect(records.at(-1)).toEqual({
      event: "migrate.online_step_duration",
      kind: "replacement_drop",
      name: firstLegacy,
      durationMs: 0,
      retriesSpent: 0,
      outcome: "deferred",
    });
    expect(indexOfStatement(harness.statements, DROP_INDEX_FRAGMENT)).toBe(-1);
    expect(indexOfStatement(harness.statements, "VALIDATE CONSTRAINT")).toBe(
      -1,
    );
    expect(harness.released()).toBe(true);
  });

  test("retired indexes cost only a catalog read, so a held gate never defers over them", async () => {
    const harness = createHarness({
      retiredIndexes: ONLINE_INDEX_REPLACEMENTS.map(
        ({ legacyName }) => legacyName,
      ),
    });

    expect(
      await runOnlineMigrations(harness.pool, {
        indexGate: heldIndexGate,
        repairs: [],
      }),
    ).toEqual({ type: "complete" });
    expect(indexOfStatement(harness.statements, DROP_INDEX_FRAGMENT)).toBe(-1);
  });

  test.each([
    ...SANCTIONS_MONITORING_CONSTRAINT_VALIDATIONS,
    ...ORGANIZATION_AI_INSTRUCTIONS_CONSTRAINT_VALIDATIONS,
  ])(
    "defers at validation $name while the gate holds it, then validates it on a healthy run",
    async (validation) => {
      const { name } = validation;
      const harness = createHarness({
        unvalidatedConstraints: [name],
        retiredIndexes: ONLINE_INDEX_REPLACEMENTS.map(
          ({ legacyName }) => legacyName,
        ),
      });
      const records: MigrationTimingRecord[] = [];

      expect(
        await runOnlineMigrations(harness.pool, {
          repairs: [validation],
          indexGate: heldIndexGate,
          timing: {
            clock: () => 0,
            emit: (record) => {
              records.push(record);
            },
          },
        }),
      ).toEqual({
        type: "deferred",
        step: name,
        attempt: "not_started",
        retryAfterMs: heldIndexGate.config.retryMs,
      });
      expect(records.at(-1)).toEqual({
        event: "migrate.online_step_duration",
        kind: "repair",
        name,
        durationMs: 0,
        retriesSpent: 0,
        outcome: "deferred",
      });
      expect(
        indexOfStatement(harness.statements, `VALIDATE CONSTRAINT "${name}"`),
      ).toBe(-1);
      // Deferred, not deployable: the migrate run still owes the validation.
      // The NOT VALID check already enforces new writes.
      expect((await completionOf(harness, validation)).type).toBe("incomplete");

      expect(
        await runOnlineMigrations(harness.pool, { repairs: [validation] }),
      ).toEqual({
        type: "complete",
      });
      await reportOnlineMigrations(harness.pool);
      const validated = harness.statements.length;
      // A validated constraint costs one catalog read, so a held gate never
      // defers over it again.
      expect(
        await runOnlineMigrations(harness.pool, {
          indexGate: heldIndexGate,
          repairs: [validation],
        }),
      ).toEqual({ type: "complete" });
      expect(
        harness.statements
          .slice(validated)
          .filter((statement) => statement.includes("VALIDATE CONSTRAINT")),
      ).toEqual([]);
      expect(harness.released()).toBe(true);
    },
  );

  test("a second run after every drop is a fixed point", async () => {
    const harness = createHarness({ retiredIndexes: [] });

    expect(await runOnlineMigrations(harness.pool, { repairs: [] })).toEqual({
      type: "complete",
    });
    const afterFirstRun = harness.statements.length;
    expect(
      await runOnlineMigrations(harness.pool, {
        indexGate: heldIndexGate,
        repairs: [],
      }),
    ).toEqual({ type: "complete" });
    expect(
      indexOfStatement(
        harness.statements.slice(afterFirstRun),
        DROP_INDEX_FRAGMENT,
      ),
    ).toBe(-1);
  });

  test("rejects a missing index required by a rewritten migration", async () => {
    const harness = createHarness({
      indexStates: { [CREDENTIAL_INDEX]: [undefined] },
    });

    const rejection: unknown = await runOnlineMigrations(harness.pool, {
      repairs: [],
    })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({
      message: `Required migration index ${CREDENTIAL_INDEX} is missing`,
    });
    expect(harness.released()).toBe(true);
  });

  test("reuses a valid staged index when retrying the cutover", async () => {
    const harness = createHarness({
      indexStates: {
        [FILTER_INDEX]: [undefined, true],
        [FILTER_INDEX_REPLACEMENT]: [true],
      },
    });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    expect(
      indexOfStatement(
        harness.statements,
        `ALTER INDEX public."${FILTER_INDEX_REPLACEMENT}" RENAME TO "${FILTER_INDEX}"`,
      ),
    ).toBeGreaterThan(-1);
    expect(
      indexOfStatement(
        harness.statements,
        `${DROP_INDEX_FRAGMENT} public."${FILTER_INDEX_REPLACEMENT}"`,
      ),
    ).toBe(-1);
    expect(indexOfStatement(harness.statements, CREATE_INDEX_FRAGMENT)).toBe(
      -1,
    );
  });

  test("keeps a ready final index and removes a stale staged copy", async () => {
    const harness = createHarness({
      indexStates: {
        [FILTER_INDEX]: [true],
        [FILTER_INDEX_REPLACEMENT]: [true],
      },
    });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    expect(
      indexOfStatement(
        harness.statements,
        `${DROP_INDEX_FRAGMENT} public."${FILTER_INDEX_REPLACEMENT}"`,
      ),
    ).toBeGreaterThan(-1);
    expect(
      indexOfStatement(
        harness.statements,
        `${DROP_INDEX_FRAGMENT} public."${FILTER_INDEX}"`,
      ),
    ).toBe(-1);
  });

  test("cleans interrupted final-index maintenance before completing", async () => {
    const artifactName = `${FILTER_INDEX}_ccnew`;
    const harness = createHarness({
      artifacts: {
        [FILTER_INDEX]: [{ isValid: false, name: artifactName }],
      },
      indexStates: {
        [FILTER_INDEX]: [true, true],
      },
    });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    expect(
      indexOfStatement(
        harness.statements,
        `${DROP_INDEX_FRAGMENT} public."${artifactName}"`,
      ),
    ).toBeGreaterThan(-1);
  });

  test("repairs the staged index before replacing an older definition", async () => {
    const harness = createHarness({
      indexStates: {
        [FILTER_INDEX]: [
          {
            definitionBody:
              "ON public.case_law_decisions USING btree (updated_at, id)",
            isValid: true,
          },
          true,
        ],
        [FILTER_INDEX_REPLACEMENT]: [false, false, true],
      },
    });

    await runOnlineMigrations(harness.pool, { repairs: [] });

    const reindexOffset = indexOfStatement(
      harness.statements,
      `${REINDEX_FRAGMENT} public."${FILTER_INDEX_REPLACEMENT}"`,
    );
    const dropOffset = indexOfStatement(
      harness.statements,
      `${DROP_INDEX_FRAGMENT} public."${FILTER_INDEX}"`,
    );
    const renameOffset = indexOfStatement(
      harness.statements,
      `ALTER INDEX public."${FILTER_INDEX_REPLACEMENT}" RENAME TO "${FILTER_INDEX}"`,
    );
    expect(reindexOffset).toBeGreaterThan(-1);
    expect(dropOffset).toBeGreaterThan(reindexOffset);
    expect(renameOffset).toBeGreaterThan(dropOffset);
  });

  test("defers the decision-date repair when health cannot be read", async () => {
    const harness = createHarness({
      newestAppliedMigration: DECISION_DATE_CEILING_REPAIR.introducedBy,
      unvalidatedConstraints: [DECISION_DATE_CONSTRAINT],
    });
    const pending: unknown[] = [];
    await runOnlineMigrations(harness.pool, {
      repairs: [DECISION_DATE_CEILING_REPAIR],
      log: (record) => {
        pending.push(record);
      },
    });
    expect(
      (await completionOf(harness, DECISION_DATE_CEILING_REPAIR)).type,
    ).toBe("pending");
    expect(pending).toHaveLength(1);
    expect(pending).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "online_repair_pending",
          completion: expect.objectContaining({
            type: "pending",
            holdUntil: expect.any(Number),
            heldSince: expect.any(Number),
          }),
        }),
      ]),
    );
    expect(
      indexOfStatement(harness.statements, VALIDATE_CONSTRAINT_FRAGMENT),
    ).toBe(-1);
    expect(
      indexOfStatement(harness.statements, "corrupt AS MATERIALIZED"),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test("validates the cleanup-stall checks without walking the intents", async () => {
    const harness = createHarness({
      unvalidatedConstraints: CLEANUP_STALL_CONSTRAINTS,
    });

    await runOnlineMigrations(harness.pool, {
      repairs: [CORPUS_PROJECTION_CLEANUP_STALL_REPAIR],
    });
    await reportOnlineMigrations(harness.pool);

    for (const constraint of CLEANUP_STALL_CONSTRAINTS) {
      expect(
        indexOfStatement(
          harness.statements,
          `VALIDATE CONSTRAINT "${constraint}"`,
        ),
      ).toBeGreaterThan(-1);
    }
    expect(
      indexOfStatement(
        harness.statements,
        'UPDATE public."corpus_index_projection_intents"',
      ),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test("reads an unvalidated cleanup-stall check incomplete without repairing", async () => {
    const [constraint] = CLEANUP_STALL_CONSTRAINTS;
    const harness = createHarness({ unvalidatedConstraints: [constraint] });

    // Not validated yet still enforces new writes.
    expect(
      await completionOf(harness, CORPUS_PROJECTION_CLEANUP_STALL_REPAIR),
    ).toMatchObject({
      type: "incomplete",
      reason: `constraint ${constraint} is not validated`,
    });
    expect(
      indexOfStatement(
        harness.statements,
        `VALIDATE CONSTRAINT "${constraint}"`,
      ),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test("defers the delete-receipt walk when health cannot be read", async () => {
    const harness = createHarness({
      newestAppliedMigration:
        CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR.introducedBy,
      unvalidatedConstraints: [DELETE_RECEIPT_CONSTRAINT],
    });
    const pending: unknown[] = [];
    await runOnlineMigrations(harness.pool, {
      repairs: [CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR],
      log: (record) => {
        pending.push(record);
      },
    });
    expect(
      (await completionOf(harness, CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR))
        .type,
    ).toBe("pending");
    expect(pending).toHaveLength(1);
    expect(pending).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "online_repair_pending",
          completion: expect.objectContaining({
            type: "pending",
            holdUntil: expect.any(Number),
            heldSince: expect.any(Number),
          }),
        }),
      ]),
    );
    expect(
      indexOfStatement(harness.statements, VALIDATE_DELETE_RECEIPT_FRAGMENT),
    ).toBe(-1);
    expect(
      indexOfStatement(
        harness.statements,
        'UPDATE public."corpus_index_projection_intents"',
      ),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test("a repair its completion check rejects is reported as failed, never as pending", async () => {
    const harness = createHarness();
    const records: MigrationTimingRecord[] = [];
    const completions: OnlineRepairCompletion[] = [
      { type: "incomplete", reason: "not started" },
      { type: "incomplete", reason: "rows left behind" },
    ];
    const repair = {
      introducedBy: "20261001123000_database_backfill_state",
      name: "probe-repair",
      needsIndexes: [],
      readCompletion: async () =>
        completions.shift() ?? {
          type: "incomplete",
          reason: "unexpected read",
        },
      repair: async () => ({ type: "complete" }) as const,
    } satisfies OnlineRepair;

    const failure = await rejectionOf(
      runOnlineMigrations(harness.pool, {
        repairs: [repair],
        timing: {
          clock: () => 0,
          emit: (record) => {
            records.push(record);
          },
        },
      }),
    );

    expect(String(failure)).toContain("probe-repair");
    expect(records.at(-1)).toEqual({
      event: "migrate.online_step_duration",
      kind: "repair",
      name: "probe-repair",
      durationMs: 0,
      retriesSpent: 0,
      outcome: "failed",
    });
  });

  test("a migrate-phase batch statement timeout stays pending and deployment proceeds", async () => {
    const harness = createHarness({
      newestAppliedMigration: DECISION_DATE_CEILING_REPAIR.introducedBy,
      unvalidatedConstraints: [DECISION_DATE_CONSTRAINT],
      timeoutRepairBatch: true,
    });
    const repair = createDecisionDateCeilingRepair({
      readVerdict: async () => ({ kind: "normal", signals: [] }),
      clock: () => 0,
      log: () => undefined,
    });
    const pending: unknown[] = [];
    await runOnlineMigrations(harness.pool, {
      repairs: [repair],
      log: (record) => {
        pending.push(record);
      },
    });
    expect((await completionOf(harness, repair)).type).toBe("pending");
    expect(pending).toHaveLength(1);
    expect(pending).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "online_repair_pending",
          repair: repair.name,
          // The timed-out smallest batch holds durably for the first
          // backoff, so the next drain waits it out instead of retrying.
          completion: expect.objectContaining({
            type: "pending",
            holdUntil: 30_000,
            heldSince: 0,
          }),
        }),
      ]),
    );
    expect(
      indexOfStatement(harness.statements, "corrupt AS MATERIALIZED"),
    ).toBeGreaterThan(-1);
    expect(
      indexOfStatement(harness.statements, VALIDATE_CONSTRAINT_FRAGMENT),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test("a hold without a durable checkpoint remains a deployment failure", async () => {
    const harness = createHarness();
    const rejection: unknown = await runOnlineMigrations(harness.pool, {
      repairs: [
        {
          introducedBy: "20261001123000_database_backfill_state",
          name: "unpersisted-hold",
          needsIndexes: [],
          readCompletion: async () => ({
            type: "incomplete",
            reason: "not attempted",
          }),
          repair: async () => {
            throw new BackfillHeldError({
              message: "held",
              holdUntil: 1,
              heldSince: 0,
            });
          },
        },
      ],
    })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(
      rejection instanceof Error ? rejection.message : String(rejection),
    ).toContain("hold has no durable pending checkpoint");
    expect(harness.released()).toBe(true);
  });

  test("an ordinary repair failure still fails the online phase", async () => {
    const harness = createHarness();
    const rejection: unknown = await runOnlineMigrations(harness.pool, {
      repairs: [
        {
          introducedBy: "20261001123000_database_backfill_state",
          name: "failed-repair",
          needsIndexes: [],
          readCompletion: async () => ({
            type: "incomplete",
            reason: "not attempted",
          }),
          repair: async () => {
            throw new TypeError("repair write failed");
          },
        },
      ],
    })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(
      rejection instanceof Error ? rejection.message : String(rejection),
    ).toContain("repair write failed");
    expect(harness.released()).toBe(true);
  });

  test("validates empty fresh tables without waiting for a metric source", async () => {
    const harness = createHarness({
      emptyRepairTables: true,
      unvalidatedConstraints: [
        DECISION_DATE_CONSTRAINT,
        DELETE_RECEIPT_CONSTRAINT,
      ],
    });
    await runOnlineMigrations(harness.pool, {
      repairs: [
        DECISION_DATE_CEILING_REPAIR,
        CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR,
      ],
    });
    expect(
      indexOfStatement(harness.statements, VALIDATE_CONSTRAINT_FRAGMENT),
    ).toBeGreaterThan(-1);
    expect(
      indexOfStatement(harness.statements, VALIDATE_DELETE_RECEIPT_FRAGMENT),
    ).toBeGreaterThan(-1);
    // Completion reads may inspect a prior checkpoint; fresh empty tables
    // validate without opening a batch or creating checkpoint state.
    expect(indexOfStatement(harness.statements, "BEGIN")).toBe(-1);
    expect(
      harness.statements.filter(
        (statement) =>
          statement.includes("database_backfill_states") &&
          !statement.startsWith("SELECT"),
      ),
    ).toEqual([]);
    expect(harness.released()).toBe(true);
  });

  test.each([
    {
      label: "an earlier run read it complete",
      settledRepairs: ["regression-fixture"],
      regressed: true,
    },
    // A repair merged with an older migration after the record, or one an
    // older bundle's overlapping run never walked: other names only.
    {
      label: "earlier runs read only other repairs complete",
      settledRepairs: ["other-repair"],
      regressed: false,
    },
    {
      label: "nothing is recorded",
      settledRepairs: undefined,
      regressed: false,
    },
  ])(
    "reports a finalized repair that reads incomplete when $label as regressed: $regressed",
    async ({ settledRepairs, regressed }) => {
      const completions: OnlineRepairCompletion[] = [
        { type: "incomplete", reason: "fixture rows remain" },
        { type: "complete" },
      ];
      const repair = {
        name: "regression-fixture",
        // Older than any migration a record could have been taken at.
        introducedBy: "20200101000000_regression_fixture",
        needsIndexes: [],
        readCompletion: async () =>
          await Promise.resolve(completions.shift() ?? { type: "complete" }),
        repair: async () =>
          await Promise.resolve({ type: "complete" } as const),
      } satisfies OnlineRepair;
      const records: unknown[] = [];
      expect(
        await runOnlineMigrations(
          createHarness(settledRepairs === undefined ? {} : { settledRepairs })
            .pool,
          {
            repairs: [repair],
            settlement: "tracked",
            log: (record) => {
              records.push(record);
            },
          },
        ),
      ).toEqual({ type: "complete" });
      expect(records).toEqual(
        regressed
          ? [
              {
                event: "migrate.online_repair_regressed",
                severity: "ERROR",
                repairs: [
                  {
                    name: repair.name,
                    introducedBy: repair.introducedBy,
                    reason: "fixture rows remain",
                  },
                ],
              },
            ]
          : [],
      );
    },
  );

  test.each([
    { label: "malformed JSON", settledCursor: '["regression-fixture"' },
    { label: "NULL", settledCursor: null },
    { label: "an object", settledCursor: '{"regression-fixture":true}' },
  ])(
    "reads a settled record holding $label as empty, warns, and still completes",
    async ({ settledCursor }) => {
      const completions: OnlineRepairCompletion[] = [
        { type: "incomplete", reason: "fixture rows remain" },
        { type: "complete" },
      ];
      const repair = {
        name: "regression-fixture",
        introducedBy: "20200101000000_regression_fixture",
        needsIndexes: [],
        readCompletion: async () =>
          await Promise.resolve(completions.shift() ?? { type: "complete" }),
        repair: async () =>
          await Promise.resolve({ type: "complete" } as const),
      } satisfies OnlineRepair;
      const records: unknown[] = [];
      expect(
        await runOnlineMigrations(createHarness({ settledCursor }).pool, {
          repairs: [repair],
          settlement: "tracked",
          log: (record) => {
            records.push(record);
          },
        }),
      ).toEqual({ type: "complete" });
      expect(records).toEqual([
        {
          event: "migrate.online_repair_settled_record_unreadable",
          severity: "WARN",
        },
      ]);
    },
  );

  test("reports no regression for a held checkpoint, rows a pass has yet to read, a timed-out probe, or outside the migrator", async () => {
    const records: unknown[] = [];
    const log = (record: unknown) => {
      records.push(record);
    };
    const fixture = (
      ...completions: (OnlineRepairCompletion | "timeout")[]
    ): OnlineRepair => ({
      name: "regression-fixture",
      introducedBy: "20260101000000_regression_fixture",
      needsIndexes: [],
      readCompletion: async () => {
        const next = completions.shift() ?? { type: "complete" };
        if (next === "timeout") {
          throw statementTimeout();
        }
        return await Promise.resolve(next);
      },
      repair: async () => await Promise.resolve({ type: "complete" } as const),
    });
    const rowsRemain = {
      type: "incomplete",
      reason: "fixture rows remain",
    } as const;
    for (const [repair, settlement] of [
      [
        fixture({
          type: "pending",
          reason: "fixture hold",
          cursor: null,
          holdUntil: null,
          heldSince: null,
        }),
        "tracked",
      ],
      [fixture("timeout", { type: "complete" }), "tracked"],
      [fixture(rowsRemain, { type: "complete" }), undefined],
    ] as const) {
      expect(
        await runOnlineMigrations(
          createHarness({ settledRepairs: ["regression-fixture"] }).pool,
          { repairs: [repair], settlement, log },
        ),
      ).toEqual({ type: "complete" });
    }
    expect(
      records.filter(
        (record) =>
          typeof record === "object" &&
          record !== null &&
          "event" in record &&
          record.event === "migrate.online_repair_regressed",
      ),
    ).toEqual([]);
  });

  test("records the finalized repairs a migrate run reads complete, and no others", async () => {
    const complete = (name: string): OnlineRepair => ({
      name,
      introducedBy: "20260101000000_regression_fixture",
      needsIndexes: [],
      readCompletion: async () =>
        await Promise.resolve({ type: "complete" } as const),
      repair: async () => await Promise.resolve({ type: "complete" } as const),
    });
    const deferring = {
      ...complete("deferring-fixture"),
      readCompletion: async () =>
        await Promise.resolve({
          type: "incomplete",
          reason: "fixture rows remain",
        } as const),
      repair: async () =>
        await Promise.resolve({
          type: "deferred",
          step: "deferring-fixture",
          attempt: "not_started",
          retryAfterMs: 1,
        } as const),
    } satisfies OnlineRepair;
    const pendingRepair = ONLINE_MIGRATION_REPAIRS.find(
      ({ name }) =>
        onlineStepLifecycle("repair", name) === ONLINE_SCOPE.pending,
    );
    if (!pendingRepair) {
      throw new TypeError("Expected a pending repair");
    }
    /** The names each run adds to the record, read from its write. */
    const run = async (
      repairs: readonly OnlineRepair[],
      options: Partial<OnlineRepairOptions>,
    ) => {
      const harness = createHarness();
      const recorded: unknown[] = [];
      const outcome = await runOnlineMigrations(
        {
          reserve: async () => {
            const connection: OnlineMigrationConnection =
              await harness.pool.reserve();
            return {
              ...connection,
              execute: async (query, params) => {
                if (params?.at(0) === SETTLED_REPAIRS_STATE) {
                  recorded.push(JSON.parse(String(params.at(1))));
                }
                await connection.execute(query, params);
              },
            };
          },
        },
        { repairs, log: () => undefined, ...options },
      );
      return { type: outcome.type, recorded };
    };
    expect(
      await run([complete("b-fixture"), complete("a-fixture")], {
        settlement: "tracked",
      }),
    ).toEqual({ type: "complete", recorded: [["a-fixture", "b-fixture"]] });
    // A deferred run still records what it read complete before stopping.
    expect(
      await run([complete("a-fixture"), deferring], { settlement: "tracked" }),
    ).toEqual({ type: "deferred", recorded: [["a-fixture"]] });
    expect(await run([deferring], { settlement: "tracked" })).toEqual({
      type: "deferred",
      recorded: [],
    });
    // A pending repair is the drain's: reading it complete records nothing.
    expect(
      await run(
        [
          {
            ...pendingRepair,
            readCompletion: async () =>
              await Promise.resolve({ type: "complete" } as const),
          },
        ],
        { settlement: "tracked" },
      ),
    ).toEqual({ type: "complete", recorded: [] });
    expect(await run([complete("a-fixture")], {})).toEqual({
      type: "complete",
      recorded: [],
    });
  });

  test("a deploy passes when its repair's probe times out, the gate holds the walk, and its rows read complete after", async () => {
    const records: unknown[] = [];
    const reads: string[] = [];
    let walks = 0;
    const repair = {
      name: "regression-fixture",
      introducedBy: "20260101000000_regression_fixture",
      needsIndexes: [],
      readCompletion: async () => {
        reads.push(`read ${String(reads.length + 1)}`);
        if (reads.length === 1) {
          throw statementTimeout();
        }
        return await Promise.resolve(
          reads.length === 2
            ? ({ type: "incomplete", reason: "fixture rows remain" } as const)
            : ({ type: "complete" } as const),
        );
      },
      recordComplete: async () => {
        reads.push("recorded");
        await Promise.resolve();
      },
      repair: async () => {
        walks += 1;
        // Another writer finished the rows while the gate held the batch.
        return await Promise.reject(
          new BackfillHeldError({
            message: "held",
            holdUntil: 1,
            heldSince: 0,
          }),
        );
      },
    } satisfies OnlineRepair;
    const harness = createHarness();
    expect(
      await runOnlineMigrations(harness.pool, {
        repairs: [repair],
        settlement: "tracked",
        log: (record) => {
          records.push(record);
        },
      }),
    ).toEqual({ type: "complete" });
    expect({ reads, walks }).toEqual({
      reads: ["read 1", "read 2", "read 3", "recorded"],
      walks: 1,
    });
    expect(records).toEqual([
      {
        event: "migrate.online_repair_probe_timed_out",
        repair: repair.name,
        budgetMs: loadGateHealthConfig().readTimeoutMs,
      },
    ]);
    expectTimedOutProbeRestoresBudget(harness.statements);
    expect(harness.released()).toBe(true);
  });

  test("defers a repair whose probe timed out while the disk balance holds, without reading its rows again", async () => {
    let reads = 0;
    const repair = {
      name: "regression-fixture",
      introducedBy: "20260101000000_regression_fixture",
      needsIndexes: [],
      readCompletion: async () => {
        reads += 1;
        return await Promise.reject(statementTimeout());
      },
      repair: async () => await Promise.resolve({ type: "complete" } as const),
    } satisfies OnlineRepair;
    const harness = createHarness();
    expect(
      await runOnlineMigrations(harness.pool, {
        repairs: [repair],
        indexGate: heldIndexGate,
        settlement: "tracked",
        log: () => undefined,
      }),
    ).toEqual({
      type: "deferred",
      step: repair.name,
      attempt: "not_started",
      retryAfterMs: heldIndexGate.config.retryMs,
      reason: "the disk balance holds a completion read past its budget",
    });
    expect(reads).toBe(1);
    expect(harness.released()).toBe(true);
  });

  // The busy window paces walks, not one read: a repair that is already
  // complete is read and passed inside it instead of deferring the deploy.
  test("reads a timed-out repair again inside the busy window while the disk balance is healthy", async () => {
    const busyIndexGate = {
      ...healthyIndexGate,
      config: {
        ...healthyIndexGate.config,
        health: {
          ...healthyIndexGate.config.health,
          busyWindows: [{ start: "11:00", end: "13:00", timeZone: "UTC" }],
        },
      },
    } satisfies OnlineIndexGateOptions;
    const reads: string[] = [];
    const repair = {
      name: "regression-fixture",
      introducedBy: "20260101000000_regression_fixture",
      needsIndexes: [],
      readCompletion: async () => {
        reads.push(reads.length === 0 ? "bounded" : "unbounded");
        if (reads.length === 1) {
          throw statementTimeout();
        }
        return await Promise.resolve({ type: "complete" } as const);
      },
      repair: async () =>
        await Promise.reject(new Error("A complete repair is not walked")),
    } satisfies OnlineRepair;
    expect(
      await runOnlineMigrations(createHarness().pool, {
        repairs: [repair],
        indexGate: busyIndexGate,
        settlement: "tracked",
        log: () => undefined,
      }),
    ).toEqual({ type: "complete" });
    expect(reads).toEqual(["bounded", "unbounded"]);
  });

  test("skips a repair whose completion already holds", async () => {
    const harness = createHarness();

    await runOnlineMigrations(harness.pool, {
      repairs: ONLINE_MIGRATION_REPAIRS,
    });

    // Every repair reports itself complete, so none of them opens a
    // transaction: no walk over the intents, no decision-date selection, and
    // nothing revalidated.
    expect(indexOfStatement(harness.statements, "BEGIN")).toBe(-1);
    expect(
      indexOfStatement(
        harness.statements,
        'UPDATE public."corpus_index_projection_intents"',
      ),
    ).toBe(-1);
    expect(
      indexOfStatement(harness.statements, VALIDATE_DELETE_RECEIPT_FRAGMENT),
    ).toBe(-1);
    expect(
      indexOfStatement(harness.statements, "corrupt AS MATERIALIZED"),
    ).toBe(-1);
    expect(
      indexOfStatement(harness.statements, VALIDATE_CONSTRAINT_FRAGMENT),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test("reads an unvalidated delete-receipt constraint incomplete without repairing", async () => {
    const harness = createHarness({
      unvalidatedConstraints: [DELETE_RECEIPT_CONSTRAINT],
    });

    // Not validated yet still enforces new writes.
    expect(
      await completionOf(harness, CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR),
    ).toMatchObject({
      type: "incomplete",
      reason: `constraint ${DELETE_RECEIPT_CONSTRAINT} is not validated`,
    });
    expect(
      indexOfStatement(harness.statements, VALIDATE_DELETE_RECEIPT_FRAGMENT),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test("reads an unvalidated decision-date constraint incomplete without repairing", async () => {
    const harness = createHarness({
      unvalidatedConstraints: [DECISION_DATE_CONSTRAINT],
    });

    // Not validated yet still enforces new writes.
    expect(
      await completionOf(harness, DECISION_DATE_CEILING_REPAIR),
    ).toMatchObject({
      type: "incomplete",
      reason: `constraint ${DECISION_DATE_CONSTRAINT} is not validated`,
    });
    expect(
      indexOfStatement(harness.statements, VALIDATE_CONSTRAINT_FRAGMENT),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });
});

type IndexState =
  | boolean
  | undefined
  | { definitionBody: string; isValid: boolean }
  | { isReady: boolean; isValid: boolean };
type IndexStates = Readonly<Record<string, IndexState[]>>;
type Artifact = { isValid: boolean; name: string };
type Artifacts = Readonly<Record<string, Artifact[]>>;

type HarnessOptions = {
  newestAppliedMigration?: string;
  artifacts?: Artifacts;
  /**
   * Constraints `pg_constraint` reports as not validated until a repair's
   * VALIDATE statement runs; the rest are validated from the start.
   */
  unvalidatedConstraints?: readonly string[];
  /**
   * Tenant keys (by foreign key name) the catalog reports missing, their
   * replaced reference still there, until their installation runs.
   */
  uninstalledTenantKeys?: readonly string[];
  emptyRepairTables?: boolean;
  timeoutRepairBatch?: boolean;
  indexStates?: IndexStates;
  /** Missing until their CREATE statement completes, independent of reads. */
  missingIndexes?: readonly string[];
  /** Replaced indexes already gone; the rest are present until dropped. */
  retiredIndexes?: readonly string[];
  /** Large expression indexes the statistics census reports without stats. */
  expressionIndexesWithoutStatistics?: readonly {
    name: string;
    tableName: string;
  }[];
  /** Whether the declared indexes index an expression of a filled table. */
  buildsExpressionIndexes?: boolean;
  /** Another session (a migrate run) holds the online lock. */
  onlineLockHeld?: boolean;
  /** The finalized repairs earlier migrate runs recorded as read complete. */
  settledRepairs?: readonly string[];
  /** The record's raw stored cursor, in place of `settledRepairs`. */
  settledCursor?: unknown;
};

const POSTGRES_IDENTIFIER_MAX_LENGTH = 63;

const artifactPrefix = (name: string, suffix: "_ccnew" | "_ccold") =>
  `${name.slice(0, POSTGRES_IDENTIFIER_MAX_LENGTH - suffix.length)}${suffix}`;

/** Repair probes this fixture answers with no row left to repair. */
const EMPTY_REPAIR_PROBES = [
  "SELECT 1 FROM public.search_history_entries",
  "SELECT 1 FROM public.chat_run_log_entries",
  // No pending-row pass is left open.
  "SELECT 1 AS pass_open FROM public.database_backfill_states",
  // No claim written before asserted dates is left to read.
  "SELECT 1 FROM public.legal_list_claims",
  // The move of list comments into `comments`: none left to move.
  "SELECT 1 FROM public.legal_list_item_comments",
  // No chat turn stored before positions is left to number.
  "SELECT 1 FROM public.chat_turns",
  // No citation stored before its match key is left to key.
  "SELECT 1 FROM public.case_law_citations",
  // No listing-only ÚOHS decision is left owed its stated instance.
  "SELECT 1 FROM public.case_law_decisions",
  // No library item is left whose last editor history can still name.
  "SELECT 1 FROM public.templates",
  "SELECT 1 FROM public.clauses",
  "SELECT 1 FROM public.style_sets",
  "SELECT 1 FROM public.agent_skills",
  "SELECT 1 FROM public.playbook_definitions",
  // No grant is left owed the session its refresh tokens name.
  "SELECT 1 FROM public.oauth_consent",
  // No library item is left with uses its all-time count has not taken.
  "SELECT 1 FROM public.library_usage_items",
  // No redaction audit is left for the tombstone backfill.
  "SELECT 1 FROM public.case_law_index_jobs",
] as const;

/** Billing repairs this harness starts with already done: their selections are empty. */
const COMPLETED_BILLING_REPAIR_QUERIES = [
  // Invoice clients are backfilled.
  "FROM public.invoices i JOIN public.workspaces w",
  // Invoices carry their sent markers and settling payments.
  "i.sent_at IS NULL",
  "FROM public.invoice_payments p",
  // Every allocated number is linked to its invoice.
  "public.number_series_allocations a",
  // No issued invoice repeats a number of its seller unmarked.
  "FROM public.invoices i WHERE NOT i.number_duplicate",
  // Every seller profile with a valid IBAN has a default settlement account.
  "FROM public.seller_profiles sp",
  // Every pre-cutover issued invoice has snapshotted settlement coordinates.
  "i.settlement_snapshotted_at IS NULL",
] as const;

const createHarness = ({
  newestAppliedMigration = "99999999999999_later_release",
  artifacts = {},
  unvalidatedConstraints = [],
  uninstalledTenantKeys = [],
  indexStates = {},
  missingIndexes = [],
  emptyRepairTables = false,
  timeoutRepairBatch = false,
  retiredIndexes = ONLINE_INDEX_REPLACEMENTS.map(
    ({ legacyName }) => legacyName,
  ),
  onlineLockHeld = false,
  expressionIndexesWithoutStatistics = [],
  buildsExpressionIndexes = false,
  settledRepairs,
  settledCursor = settledRepairs === undefined
    ? undefined
    : JSON.stringify(settledRepairs),
}: HarnessOptions = {}) => {
  const statements: string[] = [];
  const legacyIndexes = new Set(
    ONLINE_INDEX_REPLACEMENTS.map(({ legacyName }) => legacyName),
  );
  const droppedLegacyIndexes = new Set(
    retiredIndexes.filter((name) => indexStates[name] === undefined),
  );
  const backfillStates = new Map<unknown, { cursor: unknown; batch: unknown }>(
    FUNCTION_DEPENDENT_INDEX_REINDEXES.map(({ name }) => [
      name,
      {
        cursor: null,
        batch: {
          ...initialBatchState(),
          reindex: { indexes: [], status: "complete" },
        },
      },
    ]),
  );
  if (settledCursor !== undefined) {
    backfillStates.set(SETTLED_REPAIRS_STATE, {
      cursor: settledCursor,
      batch: initialBatchState(),
    });
  }
  const pendingConstraints = new Set(unvalidatedConstraints);
  const uninstalledKeys = new Set(uninstalledTenantKeys);
  const indexOffsets = new Map<string, number>();
  const pendingIndexes = new Set(missingIndexes);
  const remainingArtifacts = new Map(
    Object.entries(artifacts).map(([name, values]) => [name, [...values]]),
  );
  let released = false;
  /**
   * The expression statistics census: every large expression index already
   * has statistics unless a test injects some without. A freshly built
   * declared index is a plain column index here.
   */
  /**
   * A tenant key's catalog state: installed once its installation ran (or
   * from the start), validated once its VALIDATE ran.
   */
  const answerTenantKeyRead = (query: string): unknown[] | undefined => {
    if (!query.includes('AS "legacyPresent"')) {
      return undefined;
    }
    const key = TENANT_KEYS.find(({ foreignKey }) =>
      query.includes(`'${foreignKey.name}'`),
    );
    if (key === undefined) {
      throw new TypeError("Unknown tenant key state query");
    }
    const installed = !uninstalledKeys.has(key.foreignKey.name);
    return [
      {
        tablesPresent: true,
        indexReady: true,
        uniquePresent: installed && key.attachUnique,
        uniqueReady: installed && key.attachUnique,
        foreignPresent: installed,
        foreignReady: installed,
        foreignValidated:
          installed && !pendingConstraints.has(key.foreignKey.name),
        legacyPresent: !installed && key.replaces !== undefined,
      },
    ];
  };
  const answerStatisticsRead = (query: string): unknown[] | undefined => {
    if (query.includes('AS "hasExpressions"')) {
      return [{ hasExpressions: buildsExpressionIndexes, hasPages: true }];
    }
    if (query.includes('AS "tableName"') && query.includes("pg_stats")) {
      return [...expressionIndexesWithoutStatistics];
    }
    return undefined;
  };
  const onlineIndexes = [
    ...ONLINE_MIGRATION_INDEXES,
    ...ONLINE_MIGRATION_INDEX_CUTOVERS.map(({ staged }) => staged),
  ];
  const retiredIndexDefinitions = ONLINE_INDEX_REPLACEMENTS.map(
    (replacement) => {
      const { legacyName, tableName } = replacement;
      if (tableName !== undefined) {
        // Retired without a replacement: the catalog holds it under its own
        // definition, which no step compares.
        return {
          definitionBody: `ON public.${tableName} USING btree (id)`,
          introducedBy: replacement.introducedBy,
          isUnique: false,
          name: legacyName,
          tableName,
        };
      }
      const replacementNames: readonly string[] = replacement.replacementNames;
      const index = onlineIndexes.find(({ name }) =>
        replacementNames.includes(name),
      );
      if (!index) {
        throw new TypeError("Expected replacement index");
      }
      return { ...index, name: legacyName };
    },
  );
  const managedIndexes = [
    ...retiredIndexDefinitions,
    ...onlineIndexes,
    ...ONLINE_MIGRATION_INDEX_CUTOVERS.map(({ final }) => final),
  ];

  const queryBackfillCheckpoint = (
    query: string,
    params: readonly unknown[],
  ) => {
    if (query.startsWith("INSERT")) {
      const serialized = params.at(2);
      if (typeof serialized !== "string") {
        throw new TypeError("Expected checkpoint JSON");
      }
      const batch: unknown = JSON.parse(serialized);
      if (!backfillStates.has(params.at(0))) {
        backfillStates.set(params.at(0), {
          cursor: params.at(1),
          batch,
        });
      }
      return [];
    }
    if (query.startsWith("UPDATE")) {
      const serialized = params.at(2);
      if (typeof serialized !== "string") {
        throw new TypeError("Expected checkpoint JSON");
      }
      const batch: unknown = JSON.parse(serialized);
      backfillStates.set(params.at(0), { cursor: params.at(1), batch });
      return [];
    }
    return [backfillStates.get(params.at(0))];
  };

  const queryIndexArtifacts = (params: readonly unknown[]) => {
    const newPrefix = params.at(2);
    const oldPrefix = params.at(3);
    const index = managedIndexes.find(
      ({ name }) =>
        artifactPrefix(name, "_ccnew") === newPrefix &&
        artifactPrefix(name, "_ccold") === oldPrefix,
    );
    if (!index) {
      throw new TypeError("Expected managed index artifact prefixes");
    }
    return (remainingArtifacts.get(index.name) ?? []).map(({ isValid, name }) =>
      indexRow(index, isValid, name),
    );
  };

  const queryIndexState = (params: readonly unknown[]) => {
    const indexName = params.at(1);
    if (typeof indexName !== "string") {
      throw new TypeError("Expected index name query parameter");
    }
    if (legacyIndexes.has(indexName)) {
      return droppedLegacyIndexes.has(indexName)
        ? []
        : [
            {
              definition: `CREATE INDEX ${indexName} ON public.${String(params.at(2))} USING btree (id)`,
              isReady: true,
              isUnique: false,
              isValid: true,
              name: indexName,
            },
          ];
    }
    const index = managedIndexes.find(({ name }) => name === indexName);
    if (!index) {
      throw new TypeError("Expected managed index name");
    }
    if (pendingIndexes.has(indexName)) {
      return [];
    }
    const offset = indexOffsets.get(indexName) ?? 0;
    const states = indexStates[indexName];
    let state: IndexState =
      indexName === FILTER_INDEX_REPLACEMENT ? undefined : true;
    if (states) {
      state = offset < states.length ? states.at(offset) : states.at(-1);
    }
    indexOffsets.set(indexName, offset + 1);
    if (state === undefined) {
      return [];
    }
    if (typeof state === "boolean") {
      return [indexRow(index, state)];
    }
    if ("isReady" in state) {
      return [{ ...indexRow(index, state.isValid), isReady: state.isReady }];
    }
    return [indexRow(index, state.isValid, index.name, state.definitionBody)];
  };

  return {
    pool: {
      reserve: async () => ({
        execute: async (query: string) => {
          statements.push(query);
          for (const { name, createSql } of onlineIndexes) {
            if (query === createSql) {
              pendingIndexes.delete(name);
            }
          }
          for (const key of uninstalledKeys) {
            if (query.includes(`ADD CONSTRAINT "${key}"`)) {
              uninstalledKeys.delete(key);
            }
          }
          for (const constraint of pendingConstraints) {
            if (query.includes(`VALIDATE CONSTRAINT "${constraint}"`)) {
              pendingConstraints.delete(constraint);
            }
          }
          if (!query.includes(DROP_INDEX_FRAGMENT)) {
            return;
          }
          for (const name of legacyIndexes) {
            if (query.includes(`"${name}"`)) {
              droppedLegacyIndexes.add(name);
            }
          }
          for (const [name, values] of remainingArtifacts) {
            remainingArtifacts.set(
              name,
              values.filter(
                ({ name: artifactName }) =>
                  !query.includes(`"${artifactName}"`),
              ),
            );
          }
        },
        query: async (query: string, params: readonly unknown[] = []) => {
          statements.push(`${query}\n-- params ${JSON.stringify(params)}`);
          if (
            query.includes("public.case_law_population_maintenance_backlog(")
          ) {
            return [{ pending: 0 }];
          }
          if (query.includes("FROM drizzle.__drizzle_migrations")) {
            return [{ name: newestAppliedMigration }];
          }
          const tenantKeyRead = answerTenantKeyRead(query);
          if (tenantKeyRead !== undefined) {
            return tenantKeyRead;
          }
          if (query.includes("pg_backend_pid() AS pid")) {
            return [{ pid: 1, database: "test" }];
          }
          if (query.includes("pg_advisory_xact_lock")) {
            return [];
          }
          if (query.includes("pg_try_advisory_lock(hashtext('stella-online")) {
            return [{ acquired: !onlineLockHeld }];
          }
          if (query.includes("current_setting('statement_timeout')")) {
            return [{ timeout: SESSION_STATEMENT_TIMEOUT }];
          }
          if (query.includes("current_setting('lock_timeout')")) {
            return [{ timeout: SESSION_LOCK_TIMEOUT }];
          }
          if (
            query.includes(" AS acquired") ||
            query.includes("pg_try_advisory_lock") ||
            query.includes("pg_advisory_unlock") ||
            query.includes("pg_locks")
          ) {
            return [{ acquired: true }];
          }
          if (query.startsWith("SELECT set_config(")) {
            return [];
          }
          // The contact VAT ID repair walks organizations before it validates
          // its check; a fresh database has none, so it validates at once.
          if (
            query.startsWith(
              "SELECT id::text AS organization_id FROM public.organization",
            )
          ) {
            return emptyRepairTables
              ? []
              : [{ organization_id: "online-migration-organization" }];
          }
          // The source config repair's probe: no legacy string config left.
          if (query.startsWith("SELECT 1 FROM public.case_law_sources")) {
            return [];
          }
          // No registered seed rules need their kind corrected in this fixture.
          if (
            query.startsWith(`SELECT 1 FROM public."${POLARITY_RULE_TABLE}"`)
          ) {
            return [];
          }
          if (EMPTY_REPAIR_PROBES.some((probe) => query.startsWith(probe))) {
            return [];
          }
          if (query.startsWith("SELECT 1 FROM public.")) {
            return emptyRepairTables ? [] : [{ present: 1 }];
          }
          // The chat content repair's source and leftover reads: no chat
          // rows, so it goes straight to its validations.
          if (/^SELECT id FROM \w+ /u.test(query)) {
            return [];
          }
          if (
            query.trim() ===
            "SELECT to_regproc('public.entity_feature_gate_finish') IS NOT NULL AS installed"
          ) {
            return [{ installed: false }];
          }
          if (
            query === "SELECT name, cursor FROM public.database_backfill_states"
          ) {
            return [...backfillStates].map(([name, { cursor }]) => ({
              name,
              cursor,
            }));
          }
          if (query.includes("database_backfill_states")) {
            // Every watermarked backfill has been seen complete once, so its
            // probe reads only the rows changed since.
            if (query.includes(" AS at")) {
              return [{ at: "2026-10-01T11:00:00.000000Z" }];
            }
            if (
              params.at(0) === CASE_LAW_SITEMAP_PACKING_ENROLLMENT.name ||
              params.at(0) === CASE_LAW_SITEMAP_RANGE_ENROLLMENT.name
            ) {
              return [{ last_country: "complete" }];
            }
            return queryBackfillCheckpoint(query, params);
          }
          if (query.includes("transaction_isolation")) {
            return [{ isolation: "read committed" }];
          }
          // No harness table forces row security.
          if (query.includes('"forcedTables"')) {
            return [{ forcedTables: "", public: true }];
          }
          if (query.includes("pg_constraint")) {
            const constraintName = params.at(2);
            if (typeof constraintName !== "string") {
              throw new TypeError("Expected constraint name query parameter");
            }
            return [{ isValidated: !pendingConstraints.has(constraintName) }];
          }
          if (
            COMPLETED_BILLING_REPAIR_QUERIES.some((marker) =>
              query.includes(marker),
            )
          ) {
            return [];
          }
          // The decision-date repair's selection: nothing left to repair.
          if (query.includes("corrupt AS MATERIALIZED")) {
            if (timeoutRepairBatch) {
              throw new SQL.PostgresError("repair batch statement timeout", {
                code: "ERR_POSTGRES_SERVER_ERROR",
                errno: "57014",
                detail: "",
                hint: "",
                severity: "ERROR",
              });
            }
            return [];
          }
          // The delete-receipt repair's walk: no batch boundary left, so the
          // walk is on its last range.
          if (query.includes("corpus_index_projection_intents")) {
            return [];
          }
          // The population seed's completion: already seeded.
          if (query.includes("case_law_population_seed_state")) {
            return [{ phase: "complete" }];
          }
          // The OAuth-policy repair's completion census: a complete policy.
          // Checked before the table branch below, because the census names
          // both its own CTE and the tables.
          if (query.includes("expected_resource")) {
            return [
              {
                clientsLinked: true,
                linksUseConfiguredResources: true,
                resourcesMatch: true,
              },
            ];
          }
          // Its resource seed and its client walk: nothing stored yet, and no
          // registration to link, so both converge on the first pass.
          // The finding decision backfill's probe: no decided finding is
          // without history, so its completion holds.
          if (query.includes("document_review_finding_decisions event")) {
            return [];
          }
          // The list source decision backfill's probe, likewise.
          if (query.includes("legal_list_item_source_decisions event")) {
            return [];
          }
          // The OAuth repairs' probes: nothing is left to repair.
          if (
            query.includes("oauth_resource") ||
            query.includes("oauth_client") ||
            query.includes("oauth_consent")
          ) {
            return [];
          }
          // The erased-account repair's probe: no erased row still holds a
          // delivery-failure record, so its completion holds.
          if (query.includes("email_undeliverable_address")) {
            return [];
          }
          // The redaction tombstone backfill's job: not created yet.
          if (query.includes("FROM public.scheduler_jobs")) {
            return [];
          }
          if (query.includes("starts_with")) {
            return queryIndexArtifacts(params);
          }
          const statistics = answerStatisticsRead(query);
          if (statistics !== undefined) {
            return statistics;
          }
          // The graph edge backfill's matter walk: no matter holds a
          // verification run or a Spot, so there is nothing to derive.
          if (query.includes('FROM "workspaces" workspace')) {
            return [];
          }

          return queryIndexState(params);
        },
        terminate: async () => undefined,
        release: () => {
          released = true;
        },
      }),
    },
    released: () => released,
    statements,
  };
};

const indexRow = (
  index: (typeof ONLINE_MIGRATION_INDEXES)[number],
  isValid: boolean,
  name = index.name,
  body = index.definitionBody,
) => ({
  definition: `CREATE ${index.isUnique ? "UNIQUE " : ""}INDEX ${name} ${body}`,
  isReady: isValid,
  isUnique: index.isUnique,
  isValid,
  name,
});

const indexOfStatement = (statements: string[], fragment: string): number =>
  statements.findIndex((statement) => statement.includes(fragment));

describe("online repair observations", () => {
  test("records the actual completion census and only the repairs it invokes", async () => {
    const harness = createHarness();
    const records: OnlineRepairRehearsalRecord[] = [];
    const calls: string[] = [];
    const pending = {
      type: "pending",
      reason: "checkpoint",
      cursor: "1",
      holdUntil: 1,
      heldSince: 0,
    } as const;
    const repairs = (["complete", "incomplete", "pending"] as const).map(
      (initial) => {
        let attempted = false;
        return {
          name: initial,
          introducedBy: "20260101000000_rehearsal_fixture",
          needsIndexes: [],
          readCompletion: async (): Promise<OnlineRepairCompletion> => {
            if (
              initial === "complete" ||
              (attempted && initial === "incomplete")
            ) {
              return { type: "complete" };
            }
            return initial === "pending"
              ? pending
              : { type: "incomplete", reason: "upgrade" };
          },
          repair: async () => {
            expect(records.slice(-2)).toEqual([
              { type: "checked", name: initial, completion: initial },
              { type: "attempted", name: initial },
            ]);
            calls.push(initial);
            attempted = true;
            return { type: "complete" } as const;
          },
        } satisfies OnlineRepair;
      },
    );
    await runOnlineMigrations(harness.pool, {
      repairs,
      log: () => undefined,
      observeRepair: (record) => {
        records.push(record);
      },
    });
    expect(records).toEqual([
      { type: "checked", name: "complete", completion: "complete" },
      { type: "checked", name: "incomplete", completion: "incomplete" },
      { type: "attempted", name: "incomplete" },
      { type: "checked", name: "pending", completion: "pending" },
      { type: "attempted", name: "pending" },
    ]);
    expect(calls).toEqual(["incomplete", "pending"]);
    assertOnlineRepairRehearsalCoverage({ records, repairs });
    expect(harness.released()).toBe(true);
  });

  test("a deferred repair resumes with fresh checks without certifying skipped later repairs", async () => {
    const records: OnlineRepairRehearsalRecord[] = [];
    let attempts = 0;
    const repair = {
      name: "resume",
      introducedBy: "20260101000000_rehearsal_fixture",
      needsIndexes: [],
      readCompletion: async (): Promise<OnlineRepairCompletion> =>
        attempts >= 2
          ? { type: "complete" }
          : { type: "incomplete", reason: "upgrade" },
      repair: async () => {
        attempts += 1;
        return attempts === 1
          ? ({
              type: "deferred",
              step: "resume",
              attempt: "not_started",
              retryAfterMs: 1,
            } as const)
          : ({ type: "complete" } as const);
      },
    } satisfies OnlineRepair;
    const later = {
      name: "later",
      introducedBy: "20260101000000_rehearsal_fixture",
      needsIndexes: [],
      readCompletion: async () => ({ type: "complete" }) as const,
      repair: async () => ({ type: "complete" }) as const,
    } satisfies OnlineRepair;
    const repairs = [repair, later];
    const options = {
      repairs,
      observeRepair: (record: OnlineRepairRehearsalRecord) => {
        records.push(record);
      },
    };
    expect(
      (await runOnlineMigrations(createHarness().pool, options)).type,
    ).toBe("deferred");
    expect(() =>
      assertOnlineRepairRehearsalCoverage({ records, repairs }),
    ).toThrow("later");
    expect(
      (await runOnlineMigrations(createHarness().pool, options)).type,
    ).toBe("complete");
    assertOnlineRepairRehearsalCoverage({ records, repairs });
    expect(records).toEqual([
      { type: "checked", name: "resume", completion: "incomplete" },
      { type: "attempted", name: "resume" },
      { type: "checked", name: "resume", completion: "incomplete" },
      { type: "attempted", name: "resume" },
      { type: "checked", name: "later", completion: "complete" },
    ]);
    expect(attempts).toBe(2);
  });

  test("observations preserve postcondition failures and lock release", async () => {
    const harness = createHarness();
    const records: OnlineRepairRehearsalRecord[] = [];
    const repair = {
      name: "broken",
      introducedBy: "20260101000000_rehearsal_fixture",
      needsIndexes: [],
      readCompletion: async () =>
        ({ type: "incomplete", reason: "rows left" }) as const,
      repair: async () => ({ type: "complete" }) as const,
    } satisfies OnlineRepair;
    const failure = await rejectionOf(
      runOnlineMigrations(harness.pool, {
        repairs: [repair],
        observeRepair: (record) => {
          records.push(record);
        },
      }),
    );
    expect(String(failure)).toContain("Online repair broken is not complete");
    expect(records).toEqual([
      { type: "checked", name: "broken", completion: "incomplete" },
      { type: "attempted", name: "broken" },
    ]);
    expect(harness.released()).toBe(true);
  });

  test("a failed completion read cannot manufacture an attempted observation", async () => {
    const harness = createHarness();
    const records: OnlineRepairRehearsalRecord[] = [];
    const failure = new TypeError("read unavailable");
    const repair = {
      name: "unreadable",
      introducedBy: "20260101000000_rehearsal_fixture",
      needsIndexes: [],
      readCompletion: async () => {
        throw failure;
      },
      repair: async () => ({ type: "complete" }) as const,
    } satisfies OnlineRepair;
    const rejection = await rejectionOf(
      runOnlineMigrations(harness.pool, {
        repairs: [repair],
        observeRepair: (record) => {
          records.push(record);
        },
      }),
    );
    // The failure names the repair whose read failed and keeps its cause.
    expect(rejection).toBeInstanceOf(OnlineCompletionReadError);
    expect(rejection).toEqual(
      expect.objectContaining({
        repair: "unreadable",
        code: null,
        cause: failure,
      }),
    );
    expect(records).toEqual([]);
    expect(harness.released()).toBe(true);
  });
});
