import { panic, Result } from "better-result";
import { sql, type SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import {
  type BatchState,
  type HealthConfig,
  initialBatchState,
  nextBatch,
  type Verdict,
} from "@stll/db-load-gate/health";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { sleepUnlessStopped } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { CASE_LAW_INGESTION_BATCH_LIMITS } from "@/api/handlers/case-law/ingestion/pipeline/batch-types";
import {
  createRdsFreeStorageReader,
  type RdsFreeStorageReading,
} from "@/api/lib/db/ebs-balance-reader";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  DatabaseLoginPostureError,
  databaseLoginPostureResult,
} from "@/api/lib/db/rls-role-posture";
import { logger } from "@/api/lib/observability/logger";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";

export const GIBIBYTE_BYTES = 1024 * 1024 * 1024;

/** Maximum age of a cached free-storage reading and minimum read spacing. */
export const FREE_STORAGE_CACHE_MAX_AGE_MS = 60_000;

const CACHED_FREE_STORAGE_FLOOR = Symbol("cachedCaseLawFreeStorageFloor");

const loginPostureRowSchema = v.object({
  loginName: v.string(),
  bypassesRls: v.boolean(),
  isSuperuser: v.boolean(),
  ownedPolicyTables: v.number(),
  hasRdsSuperuser: v.boolean(),
  hasElevatedRoleAttribute: v.boolean(),
  runtimePrivilegesOk: v.boolean(),
});

export type CaseLawLoadDatabaseLoginPosture = v.InferOutput<
  typeof loginPostureRowSchema
>;

type LoginPostureDatabase = {
  execute: (query: SQLWrapper | string) => PromiseLike<unknown>;
};

/**
 * Inspect the authenticated login's direct and inherited role attributes,
 * ownership, and privileges independently of transaction-local role changes.
 */
export const readCaseLawLoadDatabaseLoginPosture = async (
  database: LoginPostureDatabase,
): Promise<CaseLawLoadDatabaseLoginPosture | undefined> => {
  const rawRows = executedRows(
    await database.execute(sql`
      SELECT login.rolname AS "loginName",
        login.rolbypassrls AS "bypassesRls",
        login.rolsuper AS "isSuperuser",
        (SELECT count(*)::int FROM pg_catalog.pg_class relation
          WHERE pg_catalog.pg_has_role(login.oid, relation.relowner, 'MEMBER')
            AND relation.relkind IN ('r', 'p')
            AND relation.relrowsecurity) AS "ownedPolicyTables",
        EXISTS (
          SELECT 1 FROM pg_catalog.pg_roles candidate
          WHERE pg_catalog.pg_has_role(login.oid, candidate.oid, 'MEMBER')
            AND candidate.rolname = 'rds_superuser'
        ) AS "hasRdsSuperuser",
        EXISTS (
          SELECT 1 FROM pg_catalog.pg_roles candidate
          WHERE pg_catalog.pg_has_role(login.oid, candidate.oid, 'MEMBER')
            AND (
              candidate.rolsuper
              OR candidate.rolbypassrls
              OR candidate.rolcreaterole
              OR candidate.rolcreatedb
              OR candidate.rolreplication
            )
        ) AS "hasElevatedRoleAttribute",
        (
          NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_database db
            WHERE db.datname = current_database()
              AND pg_catalog.pg_has_role(login.oid, db.datdba, 'MEMBER')
          )
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_namespace ns
            WHERE pg_catalog.pg_has_role(login.oid, ns.nspowner, 'MEMBER')
          )
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_roles candidate
            WHERE pg_catalog.pg_has_role(login.oid, candidate.oid, 'MEMBER')
              AND (
                candidate.rolname = 'rds_superuser'
                OR candidate.rolsuper
                OR candidate.rolbypassrls
                OR candidate.rolcreaterole
                OR candidate.rolcreatedb
                OR candidate.rolreplication
                OR pg_catalog.has_database_privilege(candidate.oid, current_database(), 'CREATE')
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_roles candidate
            CROSS JOIN pg_catalog.pg_namespace ns
            WHERE pg_catalog.pg_has_role(login.oid, candidate.oid, 'MEMBER')
              AND pg_catalog.has_schema_privilege(candidate.oid, ns.oid, 'CREATE')
          )
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_class relation
            WHERE pg_catalog.pg_has_role(login.oid, relation.relowner, 'MEMBER')
          )
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE pg_catalog.pg_has_role(login.oid, routine.proowner, 'MEMBER')
          )
        ) AS "runtimePrivilegesOk"
      FROM pg_catalog.pg_roles login
      WHERE login.rolname = SESSION_USER
    `),
  );
  const first = rawRows.at(0);
  if (first === undefined) {
    return undefined;
  }
  const parsed = v.safeParse(loginPostureRowSchema, first);
  return parsed.success ? parsed.output : undefined;
};

/**
 * Validate a database login for a guarded case-law load run. Always requires
 * an explicit expected login and refuses superuser, rds_superuser, CREATEROLE,
 * CREATEDB, BYPASSRLS, policy-table ownership, and elevated runtime privileges
 * directly or through role membership.
 */
export const assertCaseLawLoadLoginPosture = (
  posture: CaseLawLoadDatabaseLoginPosture | undefined,
  expectedLogin: string | undefined,
): Result<void, DatabaseLoginPostureError> => {
  const trimmedExpected = expectedLogin?.trim() ?? "";
  if (trimmedExpected === "") {
    return Result.err(
      new DatabaseLoginPostureError({
        reason: "runtime_login_mismatch",
        message:
          "Load mode requires DATABASE_RUNTIME_LOGIN to name the expected non-owner database login.",
      }),
    );
  }
  const baseVerdict = databaseLoginPostureResult({
    posture,
    expectedLogin: trimmedExpected,
    runtimeMode: { mode: RUNTIME_MODE.strict },
    unsafeLocalDevOptIn: undefined,
  });
  if (baseVerdict.isErr()) {
    return baseVerdict;
  }
  if (posture === undefined) {
    return Result.err(
      new DatabaseLoginPostureError({
        reason: "role_attributes_unavailable",
        message:
          "Database login role attributes must be available before startup.",
      }),
    );
  }
  if (posture.ownedPolicyTables > 0) {
    return Result.err(
      new DatabaseLoginPostureError({
        reason: "runtime_login_privileges",
        message:
          "Database login must not own row-level-security policy tables directly or by membership.",
      }),
    );
  }
  if (posture.hasRdsSuperuser || posture.hasElevatedRoleAttribute) {
    return Result.err(
      new DatabaseLoginPostureError({
        reason: "runtime_login_privileges",
        message:
          "Database login must not hold elevated role attributes or privileged role memberships.",
      }),
    );
  }
  return Result.ok(undefined);
};

/** Read and verify the authenticated database login posture for a guarded load. */
export const verifyCaseLawLoadDatabaseLoginPosture = async (
  database: LoginPostureDatabase,
  expectedLogin: string | undefined,
): Promise<Result<void, DatabaseLoginPostureError>> =>
  assertCaseLawLoadLoginPosture(
    await readCaseLawLoadDatabaseLoginPosture(database),
    expectedLogin,
  );

export type CaseLawFreeStorageReading =
  | RdsFreeStorageReading
  | { type: "unavailable"; reason: "unconfigured" }
  | { type: "unavailable"; reason: "threw"; detail?: string };

export type CaseLawFreeStorageFloor = {
  /** Minimum free database storage in bytes required to continue. */
  readonly minFreeBytes: number;
  readonly readFreeStorage: () => Promise<CaseLawFreeStorageReading>;
  readonly [CACHED_FREE_STORAGE_FLOOR]?: true;
};

export type CaseLawFreeStorageCheck =
  | { type: "ok"; freeBytes: number }
  | { type: "below-floor"; freeBytes: number; minFreeBytes: number }
  | {
      type: "unreadable";
      reason:
        | "request-failed"
        | "invalid-sample"
        | "stale-sample"
        | "unconfigured"
        | "threw";
      detail?: string;
    };

/**
 * Wrap a free-storage floor so the underlying reader runs at most once per
 * minute and no cached reading older than a minute is ever served. Failed or
 * unreadable reads never fall back to an earlier available reading.
 */
export const createCachedCaseLawFreeStorageFloor = ({
  minFreeBytes,
  readFreeStorage,
  clock = () => Temporal.Now.instant().epochMilliseconds,
}: {
  minFreeBytes: number;
  readFreeStorage: () => Promise<CaseLawFreeStorageReading>;
  clock?: () => number;
}): CaseLawFreeStorageFloor => {
  let cachedAt: number | null = null;
  let cached: CaseLawFreeStorageReading | undefined;

  const readCached = async (): Promise<CaseLawFreeStorageReading> => {
    const now = clock();
    if (
      cached !== undefined &&
      cachedAt !== null &&
      now >= cachedAt &&
      now - cachedAt < FREE_STORAGE_CACHE_MAX_AGE_MS
    ) {
      return cached;
    }
    // Anchor the cache window at read start so two reads are always spaced at
    // least one minute apart and no served reading is ever older than a minute.
    const startedAt = now;
    const attempt = await Result.tryPromise({
      try: async () => await readFreeStorage(),
      catch: (error) => error,
    });
    const reading: CaseLawFreeStorageReading = Result.isError(attempt)
      ? {
          type: "unavailable",
          reason: "threw",
          detail:
            attempt.error instanceof Error
              ? attempt.error.message
              : String(attempt.error),
        }
      : attempt.value;
    cachedAt = startedAt;
    cached = reading;
    return reading;
  };

  return {
    minFreeBytes,
    readFreeStorage: readCached,
    [CACHED_FREE_STORAGE_FLOOR]: true,
  };
};

/** Ensure a free-storage floor enforces the one-minute cache without double-wrapping. */
export const ensureCachedCaseLawFreeStorageFloor = (
  floor: CaseLawFreeStorageFloor,
): CaseLawFreeStorageFloor =>
  floor[CACHED_FREE_STORAGE_FLOOR] === true
    ? floor
    : createCachedCaseLawFreeStorageFloor({
        minFreeBytes: floor.minFreeBytes,
        readFreeStorage: floor.readFreeStorage,
      });

/**
 * Fail-closed check of database free storage against a configured floor.
 * Stops if free bytes fall below the floor OR if storage cannot be read.
 */
export const checkCaseLawFreeStorageFloor = async (
  floor: CaseLawFreeStorageFloor,
): Promise<CaseLawFreeStorageCheck> => {
  if (!Number.isFinite(floor.minFreeBytes) || floor.minFreeBytes <= 0) {
    return { type: "unreadable", reason: "invalid-sample" };
  }
  const attempt = await Result.tryPromise({
    try: async () => await floor.readFreeStorage(),
    catch: (cause) => cause,
  });
  if (Result.isError(attempt)) {
    return {
      type: "unreadable",
      reason: "threw",
      detail:
        attempt.error instanceof Error
          ? attempt.error.message
          : String(attempt.error),
    };
  }
  const reading = attempt.value;
  switch (reading.type) {
    case "unavailable":
      return {
        type: "unreadable",
        reason: reading.reason,
        ...("detail" in reading && reading.detail !== undefined
          ? { detail: reading.detail }
          : {}),
      };
    case "available":
      if (!Number.isFinite(reading.freeBytes) || reading.freeBytes < 0) {
        return { type: "unreadable", reason: "invalid-sample" };
      }
      if (reading.freeBytes < floor.minFreeBytes) {
        return {
          type: "below-floor",
          freeBytes: reading.freeBytes,
          minFreeBytes: floor.minFreeBytes,
        };
      }
      return { type: "ok", freeBytes: reading.freeBytes };
    default:
      reading satisfies never;
      return panic("Unhandled free storage reading");
  }
};

const formatGib = (bytes: number): string =>
  (bytes / GIBIBYTE_BYTES).toFixed(2);

/** Human-readable halt message for a refused free-storage floor check. */
export const freeStorageFloorHaltMessage = (
  check: Exclude<CaseLawFreeStorageCheck, { type: "ok" }>,
): string => {
  switch (check.type) {
    case "below-floor":
      return `Database free storage (${formatGib(check.freeBytes)} GiB) fell below floor (${formatGib(check.minFreeBytes)} GiB); stopping load`;
    case "unreadable":
      return `Database free storage floor unreadable (${check.reason}${check.detail === undefined ? "" : `: ${check.detail}`}); stopping load`;
    default:
      check satisfies never;
      return panic("Unhandled free storage check");
  }
};

/**
 * Build a fail-closed, one-minute-cached free-storage floor from configured
 * GiB and RDS instance identifier. If no instance identifier is configured,
 * every check returns `unavailable: "unconfigured"` rather than bypassing it.
 */
export const createCaseLawFreeStorageFloorFromEnv = ({
  minFreeGib,
  instanceIdentifier,
  clock,
}: {
  minFreeGib: number;
  instanceIdentifier: string | undefined;
  clock?: () => number;
}): CaseLawFreeStorageFloor => {
  const minFreeBytes = Math.ceil(minFreeGib * GIBIBYTE_BYTES);
  const trimmed = instanceIdentifier?.trim() ?? "";
  if (trimmed === "") {
    return createCachedCaseLawFreeStorageFloor({
      minFreeBytes,
      ...(clock === undefined ? {} : { clock }),
      readFreeStorage: async () =>
        await Promise.resolve({
          type: "unavailable",
          reason: "unconfigured",
        }),
    });
  }
  const read = createRdsFreeStorageReader(trimmed, undefined, clock);
  return createCachedCaseLawFreeStorageFloor({
    minFreeBytes,
    ...(clock === undefined ? {} : { clock }),
    readFreeStorage: async () => await read(),
  });
};

const GOVERNOR_MIN_BATCH_SIZE = 10;
const GOVERNOR_INITIAL_BATCH_SIZE = 100;

export type CaseLawLoadGovernorStep =
  | { type: "run"; batchSize: number; sleepMs: number; verdict: Verdict }
  | { type: "hold"; verdict: Verdict }
  | { type: "aborted" };

export type CaseLawLoadGovernor = {
  readonly admitStep: (
    signal?: AbortSignal,
  ) => Promise<Result<CaseLawLoadGovernorStep, string>>;
  readonly recordBatchDuration: (durationMs: number) => void;
};

/**
 * Shared load governor for guarded manual case-law loads: holds on stop or
 * unknown verdicts, and shrinks batches while growing inter-step sleeps when
 * database health is degraded.
 */
export const createCaseLawLoadGovernor = ({
  readVerdict,
  config,
  clock = () => Temporal.Now.instant().epochMilliseconds,
  sleep = async (ms) => {
    await Bun.sleep(ms);
  },
}: {
  readVerdict: () => Promise<Verdict>;
  config: HealthConfig;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): CaseLawLoadGovernor => {
  const maxSize = CASE_LAW_INGESTION_BATCH_LIMITS.records;
  const minSize = Math.min(GOVERNOR_MIN_BATCH_SIZE, maxSize);
  const governedConfig: HealthConfig = {
    ...config,
    minSize,
    maxSize,
  };
  let state: BatchState = {
    ...initialBatchState(governedConfig),
    size: Math.min(GOVERNOR_INITIAL_BATCH_SIZE, maxSize),
  };
  let lastDurationMs: number | null = null;
  let stepsAdmitted = 0;

  return {
    admitStep: async (
      signal?: AbortSignal,
    ): Promise<Result<CaseLawLoadGovernorStep, string>> => {
      if (signal?.aborted) {
        return Result.ok({ type: "aborted" });
      }
      const verdictAttempt = await Result.tryPromise({
        try: async () => await readVerdict(),
        catch: (error) => error,
      });
      if (Result.isError(verdictAttempt)) {
        if (signal?.aborted) {
          return Result.ok({ type: "aborted" });
        }
        return Result.err(
          verdictAttempt.error instanceof Error
            ? verdictAttempt.error.message
            : String(verdictAttempt.error),
        );
      }
      const verdict = verdictAttempt.value;
      if (signal?.aborted) {
        return Result.ok({ type: "aborted" });
      }
      const measuredDurationMs = lastDurationMs;
      lastDurationMs = null;
      const decision = nextBatch({
        state,
        verdict,
        lastDurationMs: measuredDurationMs,
        config: governedConfig,
        clock,
      });
      state = decision.state;
      if (decision.action === "hold") {
        return Result.ok({ type: "hold", verdict });
      }
      const sleepMs =
        verdict.kind === "degraded" || stepsAdmitted > 0 ? decision.sleepMs : 0;
      stepsAdmitted += 1;
      if (sleepMs > 0) {
        const waited = await Result.tryPromise({
          try: async () => await sleepUnlessStopped(sleep, sleepMs, signal),
          catch: (error) => error,
        });
        if (Result.isError(waited)) {
          if (signal?.aborted) {
            return Result.ok({ type: "aborted" });
          }
          return Result.err(
            waited.error instanceof Error
              ? waited.error.message
              : String(waited.error),
          );
        }
      }
      return Result.ok({
        type: "run",
        batchSize: decision.size,
        sleepMs,
        verdict,
      });
    },
    recordBatchDuration: (durationMs: number) => {
      if (Number.isFinite(durationMs) && durationMs > 0) {
        lastDurationMs = durationMs;
      }
    },
  };
};

/** Build the manual-mode load governor against `case_law_decisions` indicators. */
export const createCaseLawLoadGovernorFromDb = (
  scopedDb: IngestionScopedDb,
): CaseLawLoadGovernor => {
  const config = schedulerBackfillConfig();
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: scopedDb },
    tableName: "case_law_decisions",
    config,
    clock,
    warn: logger.warn,
  });
  return createCaseLawLoadGovernor({
    readVerdict: async () => await readVerdict(),
    config,
    clock,
  });
};
