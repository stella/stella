import { SQL } from "bun";
import { describe, expect, expectTypeOf, test } from "bun:test";
import { getTableName } from "drizzle-orm";

import { defaultConfig, initialBatchState } from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";

import { PREVIOUS_FALLBACK_DECISION_INDEX } from "@/api/lib/case-law/fallback-decision-identity-constants";
import { PROVISION_STATE_BACKFILL_STEPS } from "@/api/lib/case-law/provision-state-backfill/backfill";

import { readOnlineIndexConfig } from "../env-online-index";
import { REWRITTEN_MIGRATION_INDEXES } from "../lib/db/migration-history";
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
import { IMPORT_PROVENANCE_CONSTRAINT_VALIDATIONS } from "./import-provenance-constraint-validation";
import {
  LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS,
  LIBRARY_USAGE_ORGANIZATION_KEYS,
} from "./library-usage-org-keys";
import type { MigrationTimingRecord } from "./migration-timing";
import type { OnlineIndexDeclaration, TenantKey } from "./online-ddl";
import {
  declaresOnlineBuild,
  OnlineConstraintViolatedError,
} from "./online-ddl";
import { createOnlineIndexHold } from "./online-index-gate";
import type { OnlineIndexGateOptions } from "./online-index-gate";
import type {
  OnlineMigrationConnection,
  OnlineRepair,
  OnlineRepairCompletion,
} from "./online-migration-connection";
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
  type RegressedOnlineRepair,
  reportOnlineMigrations as reportOnlineMigrationsWithOwnership,
  runNextPendingOnlineUnit,
  runOnlineMigrations as runOnlineMigrationsWithGate,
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
import { SANCTIONS_MONITORING_CONSTRAINT_VALIDATIONS } from "./sanctions-monitoring-constraint-validation";
import { caseLawPolarityRules } from "./schema/case-law";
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

/** A startup report; `regressed` is present only when something regressed. */
type StartupReport = Omit<OnlineMigrationStartupReport, "regressed"> & {
  regressed?: RegressedOnlineRepair[];
};

const reportOnlineMigrations = async (
  ...args: Parameters<typeof reportOnlineMigrationsWithOwnership>
): Promise<StartupReport> => {
  const outcome = await reportOnlineMigrationsWithOwnership(...args);
  switch (outcome.type) {
    case "validated": {
      // Most cases expect no regression; the ones that do assert it whole.
      const { regressed, ...report } = outcome.report;
      return regressed.length === 0 ? report : outcome.report;
    }
    case "migrator_active":
      throw new TypeError("Expected startup validation ownership");
    default:
      outcome satisfies never;
      throw new TypeError("Unknown validation ownership");
  }
};

/** The repairs a startup report says regressed, none when it says nothing. */
/** Every tenant key a registered repair installs. */
const TENANT_KEYS: readonly TenantKey[] = [
  INVOICE_TENANT_KEY,
  ...LIBRARY_USAGE_ORGANIZATION_KEYS,
];

const regressedOf = (report: StartupReport): readonly RegressedOnlineRepair[] =>
  report.regressed ?? [];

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
      expect(
        await reportOnlineMigrations(pendingNewest.pool, { repairs: [] }),
      ).toEqual({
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
        await rejectionOf(
          reportOnlineMigrations(pendingOlder.pool, { repairs: [] }),
        ),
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
        await rejectionOf(
          reportOnlineMigrations(harness.pool, { repairs: [] }),
        ),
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
      await rejectionOf(reportOnlineMigrations(harness.pool, { repairs: [] })),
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
          await rejectionOf(
            reportOnlineMigrations(newest.pool, { repairs: [] }),
          ),
        ).toMatchObject({
          message: expect.stringContaining("has a valid reindex artifact"),
        });
      } else {
        expect(
          (await reportOnlineMigrations(newest.pool, { repairs: [] })).pending,
        ).toEqual([
          {
            kind: "index",
            name: startupIndex.name,
            introducedBy: startupMigration,
          },
        ]);
      }
      const older = createHarness({ artifacts });
      expect(
        await rejectionOf(reportOnlineMigrations(older.pool, { repairs: [] })),
      ).toMatchObject({
        message: expect.stringContaining(
          isValid
            ? "has a valid reindex artifact"
            : `introduced by ${startupMigration} is not complete`,
        ),
      });
    },
  );

  test("boots beside an older repair's durable pending checkpoint", async () => {
    const introducedBy = startupMigration;
    const repair = {
      name: "older-pending-fixture",
      introducedBy,
      readCompletion: async () =>
        ({
          type: "pending",
          reason: "checkpoint remains",
          cursor: "0190",
          holdUntil: null,
          heldSince: null,
        }) as const,
      repair: async () => {
        throw new TypeError("Startup must never repair");
      },
    } satisfies OnlineRepair;
    const newer = createHarness();
    expect(
      await reportOnlineMigrations(newer.pool, { repairs: [repair] }),
    ).toEqual({
      newestAppliedMigration: "99999999999999_later_release",
      pending: [{ kind: "repair", name: repair.name, introducedBy }],
    });
    expect(newer.released()).toBe(true);
    const codeOwned = {
      ...repair,
      introducedBy: {
        type: "code",
        owner: "src/db/better-auth-oauth-resource-repair.ts",
      },
    } satisfies OnlineRepair;
    // A code-owned repair has no deploy window, so any checkpoint left at
    // boot is reported; the API still boots beside it.
    expect(
      regressedOf(
        await reportOnlineMigrations(createHarness().pool, {
          repairs: [codeOwned],
        }),
      ),
    ).toEqual([
      {
        name: codeOwned.name,
        introducedBy: codeOwned.introducedBy,
        reason: "checkpoint remains",
      },
    ]);
  });

  test.each(["pending", "incomplete"] as const)(
    "reports newest-set repair %s; an older one boots, an incomplete one as regressed",
    async (type) => {
      const introducedBy = startupMigration;
      const completion: OnlineRepairCompletion =
        type === "pending"
          ? {
              type,
              reason: "checkpoint remains",
              cursor: null,
              holdUntil: null,
              heldSince: null,
            }
          : { type, reason: "postcondition remains" };
      const repair = {
        name: "startup-fixture",
        introducedBy,
        readCompletion: async () => completion,
        repair: async () => {
          throw new TypeError("Startup must never repair");
        },
      } satisfies OnlineRepair;
      const newest = createHarness({ newestAppliedMigration: introducedBy });
      expect(
        (await reportOnlineMigrations(newest.pool, { repairs: [repair] }))
          .pending,
      ).toEqual([{ kind: "repair", name: repair.name, introducedBy }]);
      if (type === "pending") {
        expect(
          (
            await reportOnlineMigrations(createHarness().pool, {
              repairs: [repair],
            })
          ).pending,
        ).toEqual([{ kind: "repair", name: repair.name, introducedBy }]);
        return;
      }
      // A newer migration's migrate run asserted this repair complete, so
      // live writes broke it (or that run stopped mid-walk). Tasks already
      // running serve the same rows: refusing this one would only remove
      // capacity, so it boots and reports the regression.
      expect(
        await reportOnlineMigrations(createHarness().pool, {
          repairs: [repair],
        }),
      ).toEqual({
        newestAppliedMigration: "99999999999999_later_release",
        pending: [{ kind: "repair", name: repair.name, introducedBy }],
        regressed: [
          {
            name: repair.name,
            introducedBy,
            reason: "postcondition remains",
          },
        ],
      });
    },
  );

  test("code-owned repair completion is reported independently of the newest migration", async () => {
    const introducedBy = {
      type: "code",
      owner: "src/db/better-auth-oauth-resource-repair.ts",
    } as const;
    const repair = {
      name: "code-owned-fixture",
      introducedBy,
      readCompletion: async () => ({ type: "complete" }) as const,
      repair: async () => {
        throw new TypeError("Startup must never repair");
      },
    } satisfies OnlineRepair;
    const complete = createHarness();
    expect(
      (await reportOnlineMigrations(complete.pool, { repairs: [repair] }))
        .pending,
    ).toEqual([]);
    const incomplete = {
      ...repair,
      readCompletion: async () =>
        ({ type: "incomplete", reason: "live postcondition remains" }) as const,
    } satisfies OnlineRepair;
    expect(
      regressedOf(
        await reportOnlineMigrations(createHarness().pool, {
          repairs: [incomplete],
        }),
      ),
    ).toEqual([
      {
        name: incomplete.name,
        introducedBy,
        reason: "live postcondition remains",
      },
    ]);
    // The same postcondition owned by a migration instead boots and reports.
    const migrationOwned = {
      ...incomplete,
      introducedBy: "missing-migration",
    } satisfies OnlineRepair;
    expect(
      regressedOf(
        await reportOnlineMigrations(createHarness().pool, {
          repairs: [migrationOwned],
        }),
      ),
    ).toEqual([
      {
        name: migrationOwned.name,
        introducedBy: "missing-migration",
        reason: "live postcondition remains",
      },
    ]);
  });

  /**
   * The class guard. A repair's completion is a live read of shared rows that
   * tasks already running keep serving, so no registered repair, in any state
   * short of complete, may refuse boot: that only takes capacity away, and a
   * Spot replacement then cannot come back. A new repair, or a new startup
   * panic over repair state, fails here instead of in production.
   */
  test.each(ONLINE_MIGRATION_REPAIRS.map((repair) => [repair.name, repair]))(
    "registered repair %s never refuses boot, in any state",
    async (_name, registered) => {
      const states: readonly Exclude<
        OnlineRepairCompletion,
        { type: "complete" }
      >[] = [
        {
          type: "pending",
          reason: "fixture checkpoint",
          cursor: null,
          holdUntil: null,
          heldSince: null,
        },
        { type: "incomplete", reason: "fixture postcondition" },
      ];
      for (const completion of states) {
        const repair = {
          ...registered,
          readCompletion: async () => completion,
          repair: async () => {
            throw new TypeError("Startup must never repair");
          },
        } satisfies OnlineRepair;
        // The default harness has a newer migration applied than any repair's
        // own: the state that refused boot before this rule.
        const report = await reportOnlineMigrations(createHarness().pool, {
          repairs: [repair],
        });
        expect(report.pending).toContainEqual(
          expect.objectContaining({ kind: "repair", name: registered.name }),
        );
        if (
          completion.type === "incomplete" ||
          typeof registered.introducedBy !== "string"
        ) {
          expect(regressedOf(report).map(({ name }) => name)).toEqual([
            registered.name,
          ]);
        }
      }
    },
  );

  test("walks only the repairs it is passed, never the registry", async () => {
    const { name } = ACCOUNT_AUDIT_CONSTRAINT_VALIDATION;
    expect(ONLINE_MIGRATION_REPAIRS).toContain(
      ACCOUNT_AUDIT_CONSTRAINT_VALIDATION,
    );
    // An older newest revision: any incomplete repair walked here reports
    // as regressed.
    const harness = createHarness({
      newestAppliedMigration: startupMigration,
      unvalidatedConstraints: [name],
    });
    expect(await reportOnlineMigrations(harness.pool, { repairs: [] })).toEqual(
      {
        newestAppliedMigration: startupMigration,
        pending: [],
      },
    );
    expect(await runOnlineMigrations(harness.pool, { repairs: [] })).toEqual({
      type: "complete",
    });
    expect(
      indexOfStatement(harness.statements, `VALIDATE CONSTRAINT "${name}"`),
    ).toBe(-1);
    const unregistered = {
      name: "unregistered-fixture",
      introducedBy: "20260101000000_unregistered_fixture",
      readCompletion: async () =>
        ({ type: "incomplete", reason: "fixture postcondition" }) as const,
      repair: async () => {
        throw new TypeError("Startup must never repair");
      },
    } satisfies OnlineRepair;
    expect(ONLINE_MIGRATION_REPAIRS.map((repair) => repair.name)).not.toContain(
      unregistered.name,
    );
    expect(
      regressedOf(
        await reportOnlineMigrations(harness.pool, { repairs: [unregistered] }),
      ),
    ).toEqual([
      {
        name: unregistered.name,
        introducedBy: unregistered.introducedBy,
        reason: "fixture postcondition",
      },
    ]);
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
    expect(
      (await reportOnlineMigrations(newest.pool, { repairs: [] })).pending,
    ).toEqual([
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
          { repairs: [] },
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

    expect(await reportOnlineMigrations(harness.pool, { repairs: [] })).toEqual(
      {
        newestAppliedMigration: cutover.introducedBy,
        pending: [
          {
            kind: "cutover",
            name: cutover.final.name,
            introducedBy: cutover.introducedBy,
          },
        ],
      },
    );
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
      await rejectionOf(reportOnlineMigrations(harness.pool, { repairs: [] })),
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

    expect(await reportOnlineMigrations(harness.pool, { repairs: [] })).toEqual(
      {
        newestAppliedMigration: cutover.introducedBy,
        pending: [],
      },
    );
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

    expect(await reportOnlineMigrations(harness.pool, { repairs: [] })).toEqual(
      {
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
      },
    );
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
    expect(
      (await reportOnlineMigrations(newest.pool, { repairs: [] })).pending,
    ).toEqual([
      {
        kind: "replacement_drop",
        name: replacement.legacyName,
        introducedBy: replacement.introducedBy,
      },
    ]);
    expect(
      await rejectionOf(
        reportOnlineMigrations(createHarness({ indexStates: states }).pool, {
          repairs: [],
        }),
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

  test("startup validation never waits on the online lock and bounds its own statements", async () => {
    const harness = createHarness();
    expect(await reportOnlineMigrations(harness.pool, { repairs: [] })).toEqual(
      {
        newestAppliedMigration: "99999999999999_later_release",
        pending: [],
      },
    );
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
    expect(
      await reportOnlineMigrationsWithOwnership(harness.pool, { repairs: [] }),
    ).toEqual({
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
    "validates registered constraint $name once and reports incomplete startup",
    async (validation) => {
      const { name } = validation;
      const harness = createHarness({ unvalidatedConstraints: [name] });
      const reported = await reportOnlineMigrations(harness.pool, {
        repairs: [validation],
      });
      // Not validated yet still enforces new writes: startup boots and reports.
      expect(regressedOf(reported).map(({ reason }) => reason)).toEqual([
        `constraint ${name} is not validated`,
      ]);
      const beforeRepair = harness.statements.length;
      await runOnlineMigrations(harness.pool, { repairs: [validation] });
      await reportOnlineMigrations(harness.pool, { repairs: [validation] });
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
    ...LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS.map((repair, offset) => ({
      repair,
      key: LIBRARY_USAGE_ORGANIZATION_KEYS[offset],
    })),
  ])(
    "installs tenant key $key.foreignKey.name once from its catalog state and reports startup incomplete until then",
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
      const reported = await reportOnlineMigrations(harness.pool, {
        repairs: [repair],
      });
      expect(regressedOf(reported).map((regressed) => regressed.name)).toEqual([
        repair.name,
      ]);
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
      expect(
        regressedOf(
          await reportOnlineMigrations(harness.pool, { repairs: [repair] }),
        ),
      ).toEqual([]);
      expect(harness.released()).toBe(true);
    },
  );

  test("validates the account audit event check once and reports incomplete startup", async () => {
    const { name } = ACCOUNT_AUDIT_CONSTRAINT_VALIDATION;
    const harness = createHarness({ unvalidatedConstraints: [name] });
    const reported = await reportOnlineMigrations(harness.pool, {
      repairs: [ACCOUNT_AUDIT_CONSTRAINT_VALIDATION],
    });
    // Not validated yet still enforces new writes: startup boots and reports.
    expect(regressedOf(reported).map(({ reason }) => reason)).toEqual([
      `constraint ${name} is not validated`,
    ]);
    const beforeRepair = harness.statements.length;
    await runOnlineMigrations(harness.pool, {
      repairs: [ACCOUNT_AUDIT_CONSTRAINT_VALIDATION],
    });
    await reportOnlineMigrations(harness.pool, {
      repairs: [ACCOUNT_AUDIT_CONSTRAINT_VALIDATION],
    });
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
    await reportOnlineMigrations(harness.pool, {
      repairs: ONLINE_MIGRATION_REPAIRS,
    });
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
    expect(await reportOnlineMigrations(harness.pool, { repairs: [] })).toEqual(
      {
        newestAppliedMigration,
        pending: [
          {
            kind: "index",
            name: pendingIndex.name,
            introducedBy: pendingIndex.introducedBy,
          },
        ],
      },
    );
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
          { repairs: [] },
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

    test("is idle once every pending unit is complete", async () => {
      const harness = createHarness();
      expect(await runPending(harness.pool)).toEqual({ type: "idle" });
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
      const completions: OnlineRepairCompletion[] = [
        incomplete,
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
      });
      expect(completions).toEqual([]);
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

    test("names a repair whose completion read fails at boot, typed, and sets it aside", async () => {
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
      expect(await runPending(harness.pool)).toEqual({ type: "idle" });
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

      await runOnlineMigrations(harness.pool, { repairs: [] });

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
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toMatchObject({
      message: `Required migration index ${CREDENTIAL_INDEX} has an unexpected definition`,
    });
  });

  test("startup validation rejects an invalid required index", async () => {
    const harness = createHarness({
      indexStates: { [CREDENTIAL_INDEX]: [false] },
    });

    const rejection: unknown = await reportOnlineMigrations(harness.pool, {
      repairs: [],
    }).then(
      () => null,
      (error: unknown) => error,
    );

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
      await rejectionOf(reportOnlineMigrations(harness.pool, { repairs: [] })),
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
    }).then(
      () => null,
      (error: unknown) => error,
    );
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
    }).then(
      () => null,
      (error: unknown) => error,
    );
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
    }).then(
      () => null,
      (error: unknown) => error,
    );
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
      // Startup boots beside the NOT VALID check, which already enforces new
      // writes, and reports it as regressed.
      expect(
        regressedOf(
          await reportOnlineMigrations(harness.pool, { repairs: [validation] }),
        ).map((repair) => repair.name),
      ).toEqual([name]);

      expect(
        await runOnlineMigrations(harness.pool, { repairs: [validation] }),
      ).toEqual({
        type: "complete",
      });
      await reportOnlineMigrations(harness.pool, { repairs: [validation] });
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
    }).then(
      () => null,
      (error: unknown) => error,
    );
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
    const startup = await reportOnlineMigrations(harness.pool, {
      repairs: [DECISION_DATE_CEILING_REPAIR],
      log: (record) => {
        pending.push(record);
      },
    });
    expect(startup.pending).toEqual([
      {
        kind: "repair",
        name: DECISION_DATE_CEILING_REPAIR.name,
        introducedBy: DECISION_DATE_CEILING_REPAIR.introducedBy,
      },
    ]);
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
    await reportOnlineMigrations(harness.pool, {
      repairs: [CORPUS_PROJECTION_CLEANUP_STALL_REPAIR],
    });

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

  test("startup validation reports an unvalidated cleanup-stall check without repairing", async () => {
    const [constraint] = CLEANUP_STALL_CONSTRAINTS;
    const harness = createHarness({ unvalidatedConstraints: [constraint] });

    const reported = await reportOnlineMigrations(harness.pool, {
      repairs: [CORPUS_PROJECTION_CLEANUP_STALL_REPAIR],
    });

    // Not validated yet still enforces new writes: startup boots and reports.
    expect(regressedOf(reported).map(({ reason }) => reason)).toEqual([
      `constraint ${constraint} is not validated`,
    ]);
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
    const startup = await reportOnlineMigrations(harness.pool, {
      repairs: [CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR],
      log: (record) => {
        pending.push(record);
      },
    });
    expect(startup.pending).toEqual([
      {
        kind: "repair",
        name: CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR.name,
        introducedBy: CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR.introducedBy,
      },
    ]);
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
    const startup = await reportOnlineMigrations(harness.pool, {
      repairs: [repair],
      log: (record) => {
        pending.push(record);
      },
    });
    expect(startup.pending).toEqual([
      {
        kind: "repair",
        name: DECISION_DATE_CEILING_REPAIR.name,
        introducedBy: DECISION_DATE_CEILING_REPAIR.introducedBy,
      },
    ]);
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
    }).then(
      () => null,
      (error: unknown) => error,
    );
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
          readCompletion: async () => ({
            type: "incomplete",
            reason: "not attempted",
          }),
          repair: async () => {
            throw new TypeError("repair write failed");
          },
        },
      ],
    }).then(
      () => null,
      (error: unknown) => error,
    );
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

  test("startup validation reports an unvalidated delete-receipt constraint without repairing", async () => {
    const harness = createHarness({
      unvalidatedConstraints: [DELETE_RECEIPT_CONSTRAINT],
    });

    const reported = await reportOnlineMigrations(harness.pool, {
      repairs: [CORPUS_PROJECTION_DELETE_RECEIPT_REPAIR],
    });

    // Not validated yet still enforces new writes: startup boots and reports.
    expect(regressedOf(reported).map(({ reason }) => reason)).toEqual([
      `constraint ${DELETE_RECEIPT_CONSTRAINT} is not validated`,
    ]);
    expect(
      indexOfStatement(harness.statements, VALIDATE_DELETE_RECEIPT_FRAGMENT),
    ).toBe(-1);
    expect(harness.released()).toBe(true);
  });

  test("startup validation reports an unvalidated decision-date constraint without repairing", async () => {
    const harness = createHarness({
      unvalidatedConstraints: [DECISION_DATE_CONSTRAINT],
    });

    const reported = await reportOnlineMigrations(harness.pool, {
      repairs: [DECISION_DATE_CEILING_REPAIR],
    });

    // Not validated yet still enforces new writes: startup boots and reports.
    expect(regressedOf(reported).map(({ reason }) => reason)).toEqual([
      `constraint ${DECISION_DATE_CONSTRAINT} is not validated`,
    ]);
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
  /** Another session (a migrate run) holds the online lock. */
  onlineLockHeld?: boolean;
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
      return [{ hasExpressions: false }];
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
          // Maintenance admission: the population owner is not installed.
          if (
            query.includes("to_regclass('public.case_law_population_deltas')")
          ) {
            return [{ installed: false }];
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
          if (query.includes("database_backfill_states")) {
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
          // This harness starts with invoice clients already backfilled.
          if (
            query.includes("FROM public.invoices i JOIN public.workspaces w")
          ) {
            return [];
          }
          // ...and with its invoices' sent markers and settling payments.
          if (
            query.includes("i.sent_at IS NULL") ||
            query.includes("FROM public.invoice_payments p")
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
      readCompletion: async (): Promise<OnlineRepairCompletion> =>
        attempts >= 2
          ? { type: "complete" }
          : { type: "incomplete", reason: "upgrade" },
      repair: async () => {
        attempts += 1;
        return attempts === 1
          ? ({ type: "deferred", step: "resume", retryAfterMs: 1 } as const)
          : ({ type: "complete" } as const);
      },
    } satisfies OnlineRepair;
    const later = {
      name: "later",
      introducedBy: "20260101000000_rehearsal_fixture",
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

  test("startup validation never supplies repair execution observations", async () => {
    const records: OnlineRepairRehearsalRecord[] = [];
    let calls = 0;
    const repair = {
      name: "historical",
      introducedBy: "20260101000000_rehearsal_fixture",
      readCompletion: async () => ({ type: "complete" }) as const,
      repair: async () => {
        calls += 1;
        return { type: "complete" } as const;
      },
    } satisfies OnlineRepair;
    await reportOnlineMigrations(createHarness().pool, {
      repairs: [repair],
      observeRepair: (record: OnlineRepairRehearsalRecord) => {
        records.push(record);
      },
    });
    expect(records).toEqual([]);
    expect(calls).toBe(0);
  });

  test("observations preserve postcondition failures and lock release", async () => {
    const harness = createHarness();
    const records: OnlineRepairRehearsalRecord[] = [];
    const repair = {
      name: "broken",
      introducedBy: "20260101000000_rehearsal_fixture",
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
    expect(rejection).toMatchObject({
      repair: "unreadable",
      code: null,
      cause: failure,
    });
    expect(records).toEqual([]);
    expect(harness.released()).toBe(true);
  });
});
