import { panic, Result, TaggedError } from "better-result";

import { sleep } from "@stll/concurrency/sleep";

import { tryShareCorpusSchemaLaneForMaintenance } from "../lib/db/aggregate-lock";
import type { RdsFreeStorageReading } from "../lib/db/ebs-balance-reader";
import type { RequiredMigrationIndex } from "../lib/db/required-migration-index";
import { getPgErrorCode, isPgError, PG_ERROR } from "../lib/pg-error";
import { isRecord } from "../lib/type-guards";
import { BackfillHeldError } from "./backfill-runtime";
import { DEFAULT_MIGRATION_TIMING, timed } from "./migration-timing";
import type { MigrationTiming } from "./migration-timing";
import {
  analyzeTable,
  createIndexConcurrently,
  createOnlineTableGate,
  declaresOnlineBuild,
  dropIndexConcurrently,
  OnlineConstraintViolatedError,
  reindexIndexConcurrently,
  renameIndex,
  runGatedTableWork,
  TenantKeyBlockedError,
} from "./online-ddl";
import type {
  GatedTableSession,
  OnlineConstraintValidation,
  OnlineIndexDeclaration,
  OnlineTableGate,
} from "./online-ddl";
import type { OnlineIndexGateOptions } from "./online-index-gate";
import {
  createMaintenanceWriterWindow,
  type ReportWriterWindowDiagnostic,
} from "./online-maintenance-writer-window";
import type {
  OnlineMaintenanceUnit,
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
  OnlineMigrationPool,
  OnlineRepair,
  OnlineRepairCompletion,
  OnlineStepIntroduction,
} from "./online-migration-connection";
import type {
  OnlineIndex,
  OnlineIndexCutover,
  OnlineIndexReplacement,
} from "./online-migration-entry";
import { ONLINE_LIFECYCLE } from "./online-migration-entry";
import { ONLINE_MIGRATION_ENTRIES } from "./online-migration-registry";
import type { OnlineRepairRehearsalRecord } from "./online-migration-rehearsal-guard";
import {
  isInOnlineScope,
  ONLINE_SCOPE,
  onlineStepLifecycle,
} from "./online-step-lifecycle";
import type { OnlineScope, OnlineStepKind } from "./online-step-lifecycle";

// Catalog work keeps a short lock budget; every statement that locks a table
// runs through the gate in `online-ddl.ts`, which lifts it and watches the
// wait instead.
const ONLINE_MIGRATION_LOCK_TIMEOUT_SQL = "SET lock_timeout = '1s'";
// Only ever tried, never awaited in the database: a statement waiting on this
// lock runs into the statement timeout long before an index build releases it.
const ONLINE_MIGRATIONS_LOCK_SQL =
  "SELECT pg_try_advisory_lock(hashtext('stella-online-migrations')) AS acquired";
const ONLINE_MIGRATIONS_UNLOCK_SQL =
  "SELECT pg_advisory_unlock(hashtext('stella-online-migrations'))";
/** How often a migrate run waiting for the online lock tries it again. */
export const ONLINE_MIGRATIONS_LOCK_RETRY_MS = 1000;
// Startup reads the catalog and checkpoint rows only, so a slower statement is
// waiting on a lock or a load spike; boot fails fast instead of queueing.
const STARTUP_VALIDATION_TIMEOUT_SQL = "SET statement_timeout = '5s'";
// The session is pooled: it goes back with the timeout it came with, which
// need not be the role default a RESET would give it.
const READ_STATEMENT_TIMEOUT_SQL =
  "SELECT current_setting('statement_timeout') AS timeout";
const RESTORE_STATEMENT_TIMEOUT_SQL =
  "SELECT set_config('statement_timeout', $1, false)";

const readStatementTimeout = async (
  connection: OnlineMigrationConnection,
): Promise<string> => {
  const row = (await connection.query(READ_STATEMENT_TIMEOUT_SQL)).at(0);
  if (!isRecord(row) || typeof row["timeout"] !== "string") {
    return panic("Session statement timeout is unreadable");
  }
  return row["timeout"];
};

const tryAcquireOnlineMigrationLock = async (
  connection: OnlineMigrationConnection,
): Promise<boolean> => {
  const row = (await connection.query(ONLINE_MIGRATIONS_LOCK_SQL)).at(0);
  if (!isRecord(row) || typeof row["acquired"] !== "boolean") {
    return panic("Online migration try-lock returned no verdict");
  }
  return row["acquired"];
};

/** Waits for another migrate run to finish, one try per second. */
export const acquireOnlineMigrationLock = async (
  connection: OnlineMigrationConnection,
): Promise<void> => {
  if (await tryAcquireOnlineMigrationLock(connection)) {
    return;
  }
  await sleep(ONLINE_MIGRATIONS_LOCK_RETRY_MS);
  await acquireOnlineMigrationLock(connection);
};

export const releaseOnlineMigrationLock = async (
  connection: OnlineMigrationConnection,
): Promise<void> => {
  await connection.execute(ONLINE_MIGRATIONS_UNLOCK_SQL);
};
const READ_INDEX_STATE_SQL = `
  SELECT
    index_state.indisready AS "isReady",
    index_state.indisunique AS "isUnique",
    index_state.indisvalid AS "isValid",
    pg_get_indexdef(index_relation.oid) AS "definition",
    index_relation.relname AS "name"
  FROM pg_catalog.pg_class index_relation
  JOIN pg_catalog.pg_namespace index_namespace
    ON index_namespace.oid = index_relation.relnamespace
  JOIN pg_catalog.pg_index index_state
    ON index_state.indexrelid = index_relation.oid
  JOIN pg_catalog.pg_class table_relation
    ON table_relation.oid = index_state.indrelid
  WHERE index_namespace.nspname = $1
    AND index_relation.relname = $2
    AND table_relation.relname = $3
`;
const READ_REINDEX_ARTIFACTS_SQL = `
  SELECT
    index_state.indisready AS "isReady",
    index_state.indisunique AS "isUnique",
    index_state.indisvalid AS "isValid",
    pg_get_indexdef(index_relation.oid) AS "definition",
    index_relation.relname AS "name"
  FROM pg_catalog.pg_class index_relation
  JOIN pg_catalog.pg_namespace index_namespace
    ON index_namespace.oid = index_relation.relnamespace
  JOIN pg_catalog.pg_index index_state
    ON index_state.indexrelid = index_relation.oid
  JOIN pg_catalog.pg_class table_relation
    ON table_relation.oid = index_state.indrelid
  WHERE index_namespace.nspname = $1
    AND table_relation.relname = $2
    AND (
      starts_with(index_relation.relname, $3)
      OR starts_with(index_relation.relname, $4)
    )
`;

export const ONLINE_MIGRATION_INDEXES: readonly OnlineIndex[] =
  ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
    entry.type === "indexes" ? entry.values : [],
  );

export const ONLINE_MIGRATION_INDEX_CUTOVERS: readonly OnlineIndexCutover[] =
  ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
    entry.type === "cutovers" ? entry.values : [],
  );

export const ONLINE_INDEX_REPLACEMENTS: readonly OnlineIndexReplacement[] =
  ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
    entry.type === "replacements" ? entry.values : [],
  );

/**
 * Index names a concurrent `IF NOT EXISTS` build may rely on, because this
 * phase reconciles them on every boot.
 *
 * Retired legacy names count: a replacement is proven ready before the legacy
 * index is dropped, and the drop reconciles an `INVALID` leftover from an
 * interrupted historical build as surely as a rebuild would. A name with
 * neither a registry entry, a cutover, nor a retirement still has no
 * postcondition and is still rejected.
 */
export const ONLINE_VALIDATED_INDEX_NAMES: ReadonlySet<string> = new Set([
  ...ONLINE_MIGRATION_INDEXES.map(({ name }) => name),
  ...ONLINE_MIGRATION_INDEX_CUTOVERS.flatMap(({ final, staged }) => [
    final.name,
    staged.name,
  ]),
  ...ONLINE_INDEX_REPLACEMENTS.map(({ legacyName }) => legacyName),
]);

/**
 * Data repairs a schema migration left to this phase, run after the index
 * steps so an index a repair walks is one that already exists. Each is
 * self-checkpointing (see `OnlineRepair`); the phase only sequences them,
 * skips the ones already complete, and validates their completion.
 */
export const ONLINE_MIGRATION_REPAIRS: readonly OnlineRepair[] =
  ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
    entry.type === "repairs" ? entry.values : [],
  );

const ONLINE_MAINTENANCE_UNITS: readonly OnlineMaintenanceUnit[] =
  ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
    entry.type === "maintenance" ? entry.values : [],
  );

/**
 * Every constraint a registered repair validates through the table gate. The
 * entity feature gate's checks are validated on each relation of a graph the
 * database holds, so `ENTITY_FEATURE_GATE_CONSTRAINT_NAMES` names those.
 */
export const ONLINE_CONSTRAINT_VALIDATIONS: readonly OnlineConstraintValidation[] =
  ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
    entry.type === "constraints" ? entry.values : [],
  );

type PresentIndexState = {
  definition: string;
  isReady: boolean;
  isUnique: boolean;
  isValid: boolean;
  name: string;
  type: "present";
};

type OnlineIndexState = { type: "missing" } | PresentIndexState;

/** Only repair builds indexes, so only repair carries the index gate. */
/** Whether a walk visits a step; the rest are left to their owner. */
type OnlineStepFilter = (kind: OnlineStepKind, name: string) => boolean;

const EVERY_STEP: OnlineStepFilter = () => true;

type OnlineMigrationMode =
  | {
      operation: "repair";
      inScope: OnlineStepFilter;
      indexGate: OnlineIndexGateOptions;
      reserveObserver: () => Promise<OnlineMigrationConnection>;
      timing: MigrationTiming;
    }
  | {
      operation: "validate";
      inScope: OnlineStepFilter;
      report: OnlineMigrationStartupReport;
    };

type OnlineMigrationOptions = {
  repairs: readonly OnlineRepair[];
  /** Actual migrator checks and calls; startup validation contributes no proof. */
  observeRepair?: ((record: OnlineRepairRehearsalRecord) => void) | undefined;
  log?: (record: {
    event: "online_repair_pending";
    repair: string;
    completion: Extract<OnlineRepairCompletion, { type: "pending" }>;
  }) => void;
};

const COMPLETE = { type: "complete" } as const satisfies OnlineMigrationOutcome;

export type OnlineRepairOptions = OnlineMigrationOptions & {
  indexGate: OnlineIndexGateOptions;
  /** Opens a separate session in the database `pool` reserves from. */
  reserveObserver: () => Promise<OnlineMigrationConnection>;
  /** Where each step's duration goes; JSON lines on stdout otherwise. */
  timing?: MigrationTiming;
  /** Which entries to build; every entry unless a deploy opts out. */
  scope?: OnlineScope | undefined;
};

export const runOnlineMigrations = async (
  pool: OnlineMigrationPool,
  {
    scope = ONLINE_SCOPE.all,
    indexGate,
    reserveObserver,
    timing = DEFAULT_MIGRATION_TIMING,
    ...options
  }: OnlineRepairOptions,
): Promise<OnlineMigrationOutcome> =>
  await processOnlineMigrations(
    pool,
    {
      operation: "repair",
      inScope: (kind, name) => isInOnlineScope(scope, kind, name),
      indexGate,
      reserveObserver,
      timing,
    },
    options,
  );

type PendingOnlineMigrationStep = {
  kind: "index" | "cutover" | "replacement_drop" | "repair";
  name: string;
  introducedBy: OnlineStepIntroduction;
};

/**
 * A repair startup found not complete outside its deploy window: a
 * migration-owned one once a newer migration exists, or a code-owned one.
 */
export type RegressedOnlineRepair = {
  name: string;
  introducedBy: OnlineStepIntroduction;
  reason: string;
};

export type OnlineMigrationStartupReport = {
  newestAppliedMigration: string;
  pending: PendingOnlineMigrationStep[];
  /** Also listed in `pending`; startup reports these as errors. */
  regressed: RegressedOnlineRepair[];
};

const readNewestAppliedMigration = async (
  connection: OnlineMigrationConnection,
): Promise<string> => {
  const row = (
    await connection.query(
      "SELECT name FROM drizzle.__drizzle_migrations WHERE name IS NOT NULL ORDER BY name DESC LIMIT 1",
    )
  ).at(0);
  if (!isRecord(row) || typeof row["name"] !== "string") {
    return panic("Online migration startup requires a named applied migration");
  }
  return row["name"];
};

/**
 * Startup validation. It never waits on the migrator: a migrate run holds the
 * online lock for a whole index build, longer than any statement timeout, so
 * a waiting boot would fail on the timeout instead. While the migrator holds
 * the lock it owns these objects and may be mid-cutover, so startup leaves
 * them to it rather than read a state between two of its statements.
 */
export const reportOnlineMigrations = async (
  pool: OnlineMigrationPool,
  options: OnlineMigrationOptions,
): Promise<
  | { type: "validated"; report: OnlineMigrationStartupReport }
  | { type: "migrator_active" }
> => {
  const connection = await pool.reserve();
  try {
    const sessionTimeout = await readStatementTimeout(connection);
    await connection.execute(STARTUP_VALIDATION_TIMEOUT_SQL);
    try {
      if (!(await tryAcquireOnlineMigrationLock(connection))) {
        return { type: "migrator_active" };
      }
      try {
        const report: OnlineMigrationStartupReport = {
          newestAppliedMigration: await readNewestAppliedMigration(connection),
          pending: [],
          regressed: [],
        };
        const outcome = await walkOnlineMigrations({
          connection,
          mode: { operation: "validate", inScope: EVERY_STEP, report },
          options,
        });
        if (outcome.type !== "complete") {
          panic("Online migration validation cannot defer");
        }
        return { type: "validated", report };
      } finally {
        await releaseOnlineMigrationLock(connection);
      }
    } finally {
      await connection.query(RESTORE_STATEMENT_TIMEOUT_SQL, [sessionTimeout]);
    }
  } finally {
    await connection.release();
  }
};

/** A pending unit as the runner and the drain name it: `kind:name`. */
export const pendingOnlineUnitKey = ({
  kind,
  name,
}: Pick<PendingOnlineMigrationStep, "kind" | "name">): string =>
  `${kind}:${name}`;

/**
 * A pending repair stopped by rows or a catalog state only an operator
 * resolves: a key it cannot install, or existing rows that break the
 * constraint it validates. Nothing changed; the constraint, if installed,
 * stays NOT VALID and checks new writes.
 */
export type PendingOnlineUnitBlocked = {
  type: "blocked";
  reason: string;
  tableName: string;
  constraintName: string;
  /** The first breaking row's key, as PostgreSQL reported it. */
  blockingKey: string | null;
};

/**
 * A repair whose completion could not be read: whether it owes rows is
 * unknown, so it is neither run nor passed over as complete.
 */
export class OnlineCompletionReadError extends TaggedError(
  "OnlineCompletionReadError",
)<{
  message: string;
  repair: string;
  /** The PostgreSQL error code, when the read failed in the database. */
  code: string | null;
  cause: unknown;
}> {}

/** A repair's completion, or a failure to read it that names the repair. */
const readRepairCompletion = async (
  repair: OnlineRepair,
  connection: OnlineMigrationConnection,
): Promise<OnlineRepairCompletion> => {
  const read = await Result.tryPromise({
    try: async () => await repair.readCompletion(connection),
    catch: (cause: unknown) => cause,
  });
  if (read.isOk()) {
    return read.value;
  }
  const code = getPgErrorCode(read.error) ?? null;
  throw new OnlineCompletionReadError({
    message: `Online repair ${repair.name}: its completion could not be read${code === null ? "" : ` (${code})`}`,
    repair: repair.name,
    code,
    cause: read.error,
  });
};

/**
 * A pending repair whose completion could not be read; the drain sets it
 * aside for the rest of the run and names it when it fails.
 */
export type PendingOnlineUnitUnread = {
  type: "unread";
  reason: string;
  code: string | null;
};

/** The operator-resolved stop `error` is, if it is one. */
const pendingUnitBlockOf = (
  error: unknown,
): PendingOnlineUnitBlocked | undefined => {
  if (error instanceof TenantKeyBlockedError) {
    return {
      type: "blocked",
      reason: error.message,
      tableName: error.tableName,
      constraintName: error.constraintName,
      blockingKey: null,
    };
  }
  if (error instanceof OnlineConstraintViolatedError) {
    return {
      type: "blocked",
      reason: error.message,
      tableName: error.tableName,
      constraintName: error.constraintName,
      blockingKey: error.blockingKey,
    };
  }
  return undefined;
};

/** What one call of the pending runner did. */
export type PendingOnlineUnitOutcome =
  /** A migrate run or another runner holds the online lock; try later. */
  | { type: "busy" }
  /** No pending unit outside `skip` has work left. */
  | { type: "idle" }
  /**
   * The first pending unit, walked once. `deferred` resumes on a later call;
   * `held` is a repair stopped at a durable checkpoint by its health verdict;
   * `blocked` is a repair stopped until an operator corrects its rows;
   * `unread` is a pending repair whose completion could not be read.
   */
  | {
      type: "ran";
      step: PendingOnlineMigrationStep;
      outcome:
        | OnlineMigrationOutcome
        | { type: "held"; reason: string }
        | PendingOnlineUnitBlocked
        | PendingOnlineUnitUnread;
    };

const READ_LOCK_TIMEOUT_SQL =
  "SELECT current_setting('lock_timeout') AS timeout";
const RESTORE_LOCK_TIMEOUT_SQL = "SELECT set_config('lock_timeout', $1, false)";

const readLockTimeout = async (
  connection: OnlineMigrationConnection,
): Promise<string> => {
  const row = (await connection.query(READ_LOCK_TIMEOUT_SQL)).at(0);
  if (!isRecord(row) || typeof row["timeout"] !== "string") {
    return panic("Session lock timeout is unreadable");
  }
  return row["timeout"];
};

type PendingOnlineUnitOptions = Omit<OnlineRepairOptions, "scope"> & {
  /** Units to pass over this call, such as repairs the drain set aside. */
  skip?: ReadonlySet<string> | undefined;
};

export type OnlineMaintenanceTerminal =
  | { type: "done"; step: string }
  | {
      type: "deferred-busy";
      step: string;
      reason: string;
      retryAfterMs?: number;
      /** Steps whose work committed in this run before it deferred. */
      completed: readonly string[];
    }
  | { type: "failed-step"; step: string; cause: unknown };

/**
 * The maintenance run's process exit codes. A deferral is not a success: the
 * unit is unfinished, and it is safe to dispatch again, so it exits with the
 * conventional temporary-failure code rather than 0.
 */
export const ONLINE_MAINTENANCE_EXIT_CODE = {
  done: 0,
  "failed-step": 1,
  "deferred-busy": 75,
} as const satisfies Record<OnlineMaintenanceTerminal["type"], number>;

export const onlineMaintenanceExitCode = (
  terminal: OnlineMaintenanceTerminal,
): (typeof ONLINE_MAINTENANCE_EXIT_CODE)[OnlineMaintenanceTerminal["type"]] =>
  ONLINE_MAINTENANCE_EXIT_CODE[terminal.type];

/**
 * One line for a deferred maintenance run: the steps it completed, or that
 * nothing was changed, then where and why it deferred.
 */
export const describeMaintenanceDeferral = ({
  step,
  reason,
  completed,
  retryAfterMs,
}: {
  step: string;
  reason: string;
  completed: readonly string[];
  retryAfterMs?: number | undefined;
}): string => {
  const wait = retryAfterMs === undefined ? "" : ` after ${retryAfterMs} ms`;
  const deferred = `deferred at ${step}: ${reason}`;
  return completed.length === 0
    ? `${deferred}; nothing was changed; safe to dispatch again${wait}`
    : `completed: ${completed.join(", ")}; ${deferred}; safe to dispatch again${wait}`;
};

const deferredBusy = (step: string): OnlineMaintenanceTerminal => ({
  type: "deferred-busy",
  step,
  reason: "lane-busy",
  completed: [],
});

/** A selected unit owns a physical session. Closing it releases both lane
 * locks and the projection fence, including after server cancellation. */
export const runSelectedOnlineMaintenance = async (
  name: string,
  pool: OnlineMigrationPool,
  {
    indexGate,
    reserveObserver,
    readFreeStorage,
    reportWriterWindowDiagnostic,
  }: Pick<PendingOnlineUnitOptions, "indexGate" | "reserveObserver"> & {
    readFreeStorage: () => Promise<RdsFreeStorageReading>;
    reportWriterWindowDiagnostic?: ReportWriterWindowDiagnostic;
  },
): Promise<OnlineMaintenanceTerminal> => {
  let step = "connect";
  const markStep = (next: string) => {
    step = next;
  };
  const completed: string[] = [];
  const markCompleted = (next: string) => {
    completed.push(next);
  };
  const result = await Result.tryPromise({
    try: async (): Promise<OnlineMaintenanceTerminal> => {
      const connection = await pool.reserve();
      try {
        markStep("schema-lane");
        if (!(await tryShareCorpusSchemaLaneForMaintenance(connection))) {
          return deferredBusy(step);
        }
        markStep("online-lane");
        if (!(await tryAcquireOnlineMigrationLock(connection))) {
          return deferredBusy(step);
        }
        markStep("receipt");
        await connection.execute(STARTUP_VALIDATION_TIMEOUT_SQL);
        const unit =
          ONLINE_MAINTENANCE_UNITS.find((entry) => entry.name === name) ??
          panic(`Unknown online maintenance unit: ${name}`);
        if ((await unit.readCompletion(connection)).type === "complete") {
          return { type: "done", step };
        }
        const tables = createOnlineTableGate({
          connection,
          gate: indexGate,
          reserveObserver,
        });
        const outcome = await unit.repair(connection, {
          markStep,
          markCompleted,
          writerWindow: createMaintenanceWriterWindow(
            connection,
            reserveObserver,
            reportWriterWindowDiagnostic,
          ),
          readFreeStorage,
          reindex: async (index, rebuild) =>
            await runOnlineMaintenanceReindex({
              connection,
              tables,
              index,
              rebuild,
            }),
          hasIndexArtifacts: async (index) =>
            (await readReindexArtifacts(connection, index)).length > 0,
        });
        if (outcome.type === "deferred") {
          return {
            type: "deferred-busy",
            step: outcome.step,
            reason: outcome.reason ?? "index-gate-deferred",
            retryAfterMs: outcome.retryAfterMs,
            completed: [...completed],
          };
        }
        markStep("receipt");
        if ((await unit.readCompletion(connection)).type !== "complete") {
          return panic(
            `Online maintenance ${name} returned without a completion receipt`,
          );
        }
        return { type: "done", step };
      } finally {
        await connection.release();
      }
    },
    catch: (cause: unknown) => ({ type: "failed-step", step, cause }) as const,
  });
  return result.isOk() ? result.value : result.error;
};

/**
 * Builds the first unfinished unit of a pending entry, after a rollout that
 * left pending entries to be built later (`migrate --online=finalized`).
 *
 * It never waits for the online lock: a migrate run holding it owns every
 * step, so the runner reports `busy` and a later call retries. It walks one
 * unit per call and then releases the lock; the caller pauses between calls
 * so a migrate run polling for the lock takes it. Validation stops at the
 * first unfinished unit, and units come in the phase's order (indexes,
 * cutovers, retirements, repairs), so an index a repair walks is built first.
 *
 * The gate leaves index-build settings on the session, so the pool should
 * hand out a session of its own per call, as the drain does.
 */
export const runNextPendingOnlineUnit = async (
  pool: OnlineMigrationPool,
  {
    indexGate,
    reserveObserver,
    timing = DEFAULT_MIGRATION_TIMING,
    skip = new Set<string>(),
    ...options
  }: PendingOnlineUnitOptions,
): Promise<PendingOnlineUnitOutcome> => {
  const connection = await pool.reserve();
  let sessionStatus: "active" | "terminated" = "active";
  const sessionIsActive = () => sessionStatus === "active";
  const terminate = connection.terminate;
  if (terminate) {
    connection.terminate = async () => {
      sessionStatus = "terminated";
      await terminate();
    };
  }
  try {
    if (!(await tryAcquireOnlineMigrationLock(connection))) {
      return { type: "busy" };
    }
    let timeouts: { statement: string; lock: string } | undefined;
    try {
      timeouts = {
        statement: await readStatementTimeout(connection),
        lock: await readLockTimeout(connection),
      };
      await connection.execute(STARTUP_VALIDATION_TIMEOUT_SQL);
      const report: OnlineMigrationStartupReport = {
        newestAppliedMigration: await readNewestAppliedMigration(connection),
        pending: [],
        regressed: [],
      };
      const read = await Result.tryPromise({
        try: async () =>
          await walkOnlineMigrations({
            connection,
            mode: {
              operation: "validate",
              // Nothing past the first unfinished unit is read.
              inScope: (kind, name) =>
                report.pending.length === 0 &&
                onlineStepLifecycle(kind, name) === ONLINE_LIFECYCLE.pending &&
                !skip.has(pendingOnlineUnitKey({ kind, name })),
              report,
            },
            options,
          }),
        catch: (cause: unknown) => cause,
      });
      if (read.isErr()) {
        // Only a repair in scope is read, and only a pending one is in scope.
        const unread = read.error;
        if (!(unread instanceof OnlineCompletionReadError)) {
          throw unread;
        }
        const repair =
          options.repairs.find(({ name }) => name === unread.repair) ??
          panic(`Online repair ${unread.repair} is not registered`);
        return {
          type: "ran",
          step: {
            kind: "repair",
            name: repair.name,
            introducedBy: repair.introducedBy,
          },
          outcome: {
            type: "unread",
            reason: unread.message,
            code: unread.code,
          },
        };
      }
      const validated = read.value;
      if (validated.type !== "complete") {
        return panic("Online migration validation cannot defer");
      }
      const step = report.pending.at(0);
      if (!step) {
        return { type: "idle" };
      }
      await connection.execute(ONLINE_MIGRATION_LOCK_TIMEOUT_SQL);
      await connection.execute("SET statement_timeout = '0'");
      let held: string | undefined;
      const log = options.log ?? writeOnlineRepairLog;
      const walked = await Result.tryPromise({
        try: async () =>
          await walkOnlineMigrations({
            connection,
            mode: {
              operation: "repair",
              inScope: (kind, name) => kind === step.kind && name === step.name,
              indexGate,
              reserveObserver,
              timing,
            },
            options: {
              ...options,
              log: (record) => {
                if (record.repair === step.name) {
                  held = record.completion.reason;
                }
                log(record);
              },
            },
          }),
        catch: (cause: unknown) => cause,
      });
      if (walked.isErr()) {
        // Only a pending repair is set aside: no release reads it yet.
        const blocked =
          step.kind === "repair" ? pendingUnitBlockOf(walked.error) : undefined;
        if (blocked === undefined) {
          throw walked.error;
        }
        return { type: "ran", step, outcome: blocked };
      }
      const outcome = walked.value;
      return {
        type: "ran",
        step,
        outcome:
          held === undefined || outcome.type !== "complete"
            ? outcome
            : { type: "held", reason: held },
      };
    } finally {
      if (sessionIsActive()) {
        try {
          if (timeouts !== undefined) {
            await connection.query(RESTORE_STATEMENT_TIMEOUT_SQL, [
              timeouts.statement,
            ]);
            await connection.query(RESTORE_LOCK_TIMEOUT_SQL, [timeouts.lock]);
          }
        } finally {
          await releaseOnlineMigrationLock(connection);
        }
      }
    }
  } finally {
    await connection.release();
  }
};

type ReportPendingStepOptions = {
  report: OnlineMigrationStartupReport;
  step: PendingOnlineMigrationStep;
  reason: string;
};

const recordPendingStep = (
  report: OnlineMigrationStartupReport,
  step: PendingOnlineMigrationStep,
): void => {
  if (
    !report.pending.some(
      ({ kind, name }) => kind === step.kind && name === step.name,
    )
  ) {
    report.pending.push(step);
  }
};

const reportPendingStep = ({
  report,
  step,
  reason,
}: ReportPendingStepOptions): void => {
  // A pending entry is built after rollout, so no release reads it yet.
  if (onlineStepLifecycle(step.kind, step.name) === ONLINE_LIFECYCLE.pending) {
    recordPendingStep(report, step);
    return;
  }
  if (typeof step.introducedBy !== "string") {
    panic(
      `Online ${step.kind} ${step.name} owned by ${step.introducedBy.owner} is not complete: ${reason}`,
    );
  }
  if (step.introducedBy !== report.newestAppliedMigration) {
    panic(
      `Online ${step.kind} ${step.name} introduced by ${step.introducedBy} is not complete: ${reason}`,
    );
  }
  recordPendingStep(report, step);
};

/**
 * An online repair never refuses boot. Its completion is a live read
 * of shared data, and every task already running serves that same data, so
 * refusing a new task protects no reader: it only removes capacity, and a
 * replaced task (a Spot interruption, a scale-out, an out-of-memory restart)
 * then cannot come back. Refusing would stop every task, of every version,
 * until something else finished the walk.
 *
 * - `pending` (a durable checkpoint) is resumed by the migrate run or the
 *   repair's scheduled owner, under any release.
 * - `incomplete` for the newest applied migration is the deploy window.
 * - `incomplete` once a newer migration exists is an error for an operator:
 *   either live writes broke the postcondition after a migrate run asserted it
 *   (a defect in a writer), or a migrate run applied the newer migration and
 *   stopped before its repair walk finished (that release never finished
 *   deploying, and the older one already served this state in its deploy
 *   window). The next migrate run repairs both; neither is a reason to stop
 *   serving.
 *
 * - A code-owned repair (a live requirement its source owns, with no deploy
 *   window) that is not complete is reported the same way. Its own readers
 *   fail closed per request; the rest of the API keeps serving.
 *
 * This is the one rule for repairs: startup refuses only what differs between
 * the booting release and the database (its schema migrations, index shapes),
 * never the state of shared rows. `online-migrations.test.ts` holds every
 * registered repair to it.
 */
type ReportPendingRepairOptions = Omit<ReportPendingStepOptions, "reason"> & {
  completion: Exclude<OnlineRepairCompletion, { type: "complete" }>;
};

const reportPendingRepair = ({
  report,
  step,
  completion,
}: ReportPendingRepairOptions): void => {
  switch (completion.type) {
    case "pending":
      if (typeof step.introducedBy !== "string") {
        report.regressed.push({
          name: step.name,
          introducedBy: step.introducedBy,
          reason: completion.reason,
        });
      }
      recordPendingStep(report, step);
      return;
    case "incomplete":
      if (
        typeof step.introducedBy !== "string" ||
        step.introducedBy !== report.newestAppliedMigration
      ) {
        report.regressed.push({
          name: step.name,
          introducedBy: step.introducedBy,
          reason: completion.reason,
        });
      }
      recordPendingStep(report, step);
      return;
    default:
      completion satisfies never;
      return panic(`Online repair ${step.name}: unexpected completion state`);
  }
};

const processOnlineMigrations = async (
  pool: OnlineMigrationPool,
  mode: Extract<OnlineMigrationMode, { operation: "repair" }>,
  options: OnlineMigrationOptions,
): Promise<OnlineMigrationOutcome> => {
  const connection = await pool.reserve();
  let sessionStatus: "active" | "terminated" = "active";
  const sessionIsActive = () => sessionStatus === "active";
  const terminate = connection.terminate;
  if (terminate) {
    connection.terminate = async () => {
      sessionStatus = "terminated";
      await terminate();
    };
  }
  let lockAcquired = false;

  try {
    await acquireOnlineMigrationLock(connection);
    lockAcquired = true;
    await connection.execute(ONLINE_MIGRATION_LOCK_TIMEOUT_SQL);
    await connection.execute("SET statement_timeout = '0'");
    return await walkOnlineMigrations({ connection, mode, options });
  } finally {
    try {
      if (lockAcquired && sessionIsActive()) {
        await releaseOnlineMigrationLock(connection);
      }
    } finally {
      await connection.release();
    }
  }
};

type WalkOnlineMigrationsOptions = {
  connection: OnlineMigrationConnection;
  mode: OnlineMigrationMode;
  options: OnlineMigrationOptions;
};

/** Every online step in order, on a session that holds the online lock. */
const walkOnlineMigrations = async ({
  connection,
  mode,
  options,
}: WalkOnlineMigrationsOptions): Promise<OnlineMigrationOutcome> => {
  const indexes = await processOnlineIndexAt({ connection, mode });
  if (indexes.type === "deferred") {
    return indexes;
  }
  const cutovers = await processOnlineIndexCutoverAt({ connection, mode });
  if (cutovers.type === "deferred") {
    return cutovers;
  }
  if (mode.operation === "repair") {
    const retirements = await retireReplacedIndexAt(connection, mode);
    if (retirements.type === "deferred") {
      return retirements;
    }
    const statistics = await analyzeExpressionIndexesWithoutStatistics({
      connection,
      mode,
    });
    if (statistics.type === "deferred") {
      return statistics;
    }
  } else {
    await reportOnlineReplacements({
      connection,
      report: mode.report,
      inScope: mode.inScope,
    });
  }
  return await processOnlineRepairAt({
    connection,
    mode,
    repairs: options.repairs,
    observeRepair: options.observeRepair,
    log: options.log ?? writeOnlineRepairLog,
  });
};

const writeOnlineRepairLog: NonNullable<OnlineMigrationOptions["log"]> = (
  record,
) => {
  process.stderr.write(`${JSON.stringify(record)}\n`);
};

type OnlineIndexWalkOptions = {
  connection: OnlineMigrationConnection;
  mode: OnlineMigrationMode;
  offset?: number;
};

const processOnlineIndexAt = async ({
  connection,
  mode,
  offset = 0,
}: OnlineIndexWalkOptions): Promise<OnlineMigrationOutcome> => {
  const index = ONLINE_MIGRATION_INDEXES.at(offset);
  if (!index) {
    return COMPLETE;
  }
  if (!mode.inScope("index", index.name)) {
    return await processOnlineIndexAt({
      connection,
      mode,
      offset: offset + 1,
    });
  }

  if (mode.operation === "repair") {
    const step = {
      event: "migrate.online_step_duration",
      kind: "index",
      name: index.name,
    } as const;
    const outcome = await timed({
      timing: mode.timing,
      work: async () =>
        await ensureOnlineIndexValid({
          connection,
          index,
          gate: mode.indexGate,
          reserveObserver: mode.reserveObserver,
        }),
      describe: ({ type }) => ({ ...step, outcome: type }),
      failure: { ...step, outcome: "failed" },
    });
    if (outcome.type === "deferred") {
      return outcome;
    }
  } else {
    await reportIndexReadiness({
      connection,
      index,
      report: mode.report,
      kind: "index",
    });
  }
  return await processOnlineIndexAt({
    connection,
    mode,
    offset: offset + 1,
  });
};

const processOnlineIndexCutoverAt = async ({
  connection,
  mode,
  offset = 0,
}: OnlineIndexWalkOptions): Promise<OnlineMigrationOutcome> => {
  const cutover = ONLINE_MIGRATION_INDEX_CUTOVERS.at(offset);
  if (!cutover) {
    return COMPLETE;
  }
  if (!mode.inScope("cutover", cutover.final.name)) {
    return await processOnlineIndexCutoverAt({
      connection,
      mode,
      offset: offset + 1,
    });
  }

  if (mode.operation === "repair") {
    const step = {
      event: "migrate.online_step_duration",
      kind: "cutover",
      name: cutover.final.name,
    } as const;
    const outcome = await timed({
      timing: mode.timing,
      work: async () =>
        await completeIndexCutover({
          connection,
          cutover,
          gate: mode.indexGate,
          reserveObserver: mode.reserveObserver,
        }),
      describe: ({ type }) => ({ ...step, outcome: type }),
      failure: { ...step, outcome: "failed" },
    });
    if (outcome.type === "deferred") {
      return outcome;
    }
  } else {
    await reportIndexCutoverReadiness({
      connection,
      cutover,
      report: mode.report,
    });
    const stagedState = await readIndexState(connection, cutover.staged);
    const stagedArtifacts = await readReindexArtifacts(
      connection,
      cutover.staged,
    );
    for (const artifact of stagedArtifacts) {
      assertIndexDefinition(cutover.staged, artifact);
      if (artifact.isValid) {
        panic(
          `Required migration index ${cutover.staged.name} introduced by ${cutover.introducedBy} has a valid reindex artifact`,
        );
      }
    }
    if (stagedArtifacts.length > 0) {
      reportPendingStep({
        report: mode.report,
        step: {
          kind: "cutover",
          name: cutover.final.name,
          introducedBy: cutover.introducedBy,
        },
        reason: "staged reindex artifacts remain",
      });
    }
    if (stagedState.type === "present") {
      assertIndexDefinition(cutover.staged, stagedState);
      reportPendingStep({
        report: mode.report,
        step: {
          kind: "cutover",
          name: cutover.final.name,
          introducedBy: cutover.introducedBy,
        },
        reason: "staged index remains",
      });
    }
  }
  return await processOnlineIndexCutoverAt({
    connection,
    mode,
    offset: offset + 1,
  });
};

type OnlineRepairWalkOptions = {
  connection: OnlineMigrationConnection;
  mode: OnlineMigrationMode;
  repairs: readonly OnlineRepair[];
  log: NonNullable<OnlineMigrationOptions["log"]>;
  observeRepair: OnlineMigrationOptions["observeRepair"];
  offset?: number;
};

/** How a repair attempt that threw stopped. */
const REPAIR_STOP = {
  /** The health verdict held the walk at a durable checkpoint. */
  held: "held",
  /**
   * A statement gave up on its `lock_timeout`. Its transaction rolled back,
   * so a walk with a durable checkpoint resumes there like a hold; a writer
   * holding row locks longer than a batch may wait must not fail the deploy.
   */
  lockWaitLost: "lock_wait_lost",
  failed: "failed",
} as const;

const classifyRepairStop = (error: unknown) => {
  if (error instanceof BackfillHeldError) {
    return REPAIR_STOP.held;
  }
  if (isPgError(error, PG_ERROR.LOCK_NOT_AVAILABLE)) {
    return REPAIR_STOP.lockWaitLost;
  }
  return REPAIR_STOP.failed;
};

const processOnlineRepairAt = async ({
  connection,
  mode,
  repairs,
  log,
  observeRepair,
  offset = 0,
}: OnlineRepairWalkOptions): Promise<OnlineMigrationOutcome> => {
  const repair = repairs.at(offset);
  if (!repair) {
    return COMPLETE;
  }
  if (!mode.inScope("repair", repair.name)) {
    return await processOnlineRepairAt({
      connection,
      mode,
      repairs,
      log,
      observeRepair,
      offset: offset + 1,
    });
  }

  const completion = await readRepairCompletion(repair, connection);
  if (mode.operation === "validate") {
    if (completion.type !== "complete") {
      reportPendingRepair({
        report: mode.report,
        step: {
          kind: "repair",
          name: repair.name,
          introducedBy: repair.introducedBy,
        },
        completion,
      });
    }
    return await processOnlineRepairAt({
      connection,
      mode,
      repairs,
      observeRepair,
      log,
      offset: offset + 1,
    });
  }
  observeRepair?.({
    type: "checked",
    name: repair.name,
    completion: completion.type,
  });
  if (completion.type !== "complete") {
    const step = {
      event: "migrate.online_step_duration",
      kind: "repair",
      name: repair.name,
    } as const;
    // The postconditions run inside the timed work, so a repair they reject
    // is reported as failed, never as pending.
    const settled = await timed({
      timing: mode.timing,
      work: async (): Promise<
        | OnlineRepairCompletion
        | Extract<OnlineMigrationOutcome, { type: "deferred" }>
      > => {
        const attempt = await Result.tryPromise({
          try: async () => {
            const tables = createOnlineTableGate({
              connection,
              gate: mode.indexGate,
              reserveObserver: mode.reserveObserver,
            });
            observeRepair?.({ type: "attempted", name: repair.name });
            return await repair.repair(connection, tables);
          },
          catch: (cause: unknown) => cause,
        });
        await connection.execute(ONLINE_MIGRATION_LOCK_TIMEOUT_SQL);
        if (Result.isError(attempt)) {
          const stop = classifyRepairStop(attempt.error);
          if (stop === REPAIR_STOP.failed) {
            throw attempt.error;
          }
          const after = await readRepairCompletion(repair, connection);
          if (after.type !== "pending") {
            switch (stop) {
              case REPAIR_STOP.held:
                return panic(
                  `Online repair ${repair.name}: hold has no durable pending checkpoint`,
                );
              // Nothing durable to resume yet, so the lost wait is the failure.
              case REPAIR_STOP.lockWaitLost:
                throw attempt.error;
              default:
                stop satisfies never;
                return panic(`Online repair ${repair.name}: unexpected stop`);
            }
          }
          return after;
        }
        // A deferred validation leaves its constraint NOT VALID, so the next
        // run reads the repair incomplete and calls it again.
        if (attempt.value.type === "deferred") {
          return attempt.value;
        }
        const after = await readRepairCompletion(repair, connection);
        assertRepairDeployable(repair, after);
        return after;
      },
      describe: ({ type }) => ({
        ...step,
        outcome: type === "complete" || type === "deferred" ? type : "pending",
      }),
      failure: { ...step, outcome: "failed" },
    });
    if (settled.type === "deferred") {
      return settled;
    }
    if (settled.type === "pending") {
      log({
        event: "online_repair_pending",
        repair: repair.name,
        completion: settled,
      });
    }
  } else {
    assertRepairDeployable(repair, completion);
    await repair.recordComplete?.(connection);
  }
  return await processOnlineRepairAt({
    connection,
    mode,
    repairs,
    log,
    observeRepair,
    offset: offset + 1,
  });
};

const assertRepairDeployable = (
  { name }: OnlineRepair,
  completion: OnlineRepairCompletion,
): void => {
  switch (completion.type) {
    case "complete":
    case "pending":
      return;
    case "incomplete":
      return panic(
        `Online repair ${name} is not complete: ${completion.reason}`,
        completion.cause,
      );
    default:
      completion satisfies never;
      return panic(`Online repair ${name}: unexpected completion state`);
  }
};

const retireReplacedIndexAt = async (
  connection: OnlineMigrationConnection,
  repair: Extract<OnlineMigrationMode, { operation: "repair" }>,
  offset = 0,
): Promise<OnlineMigrationOutcome> => {
  const replacement = ONLINE_INDEX_REPLACEMENTS.at(offset);
  if (!replacement) {
    return COMPLETE;
  }
  if (!repair.inScope("replacement_drop", replacement.legacyName)) {
    return await retireReplacedIndexAt(connection, repair, offset + 1);
  }

  const step = {
    event: "migrate.online_step_duration",
    kind: "replacement_drop",
    name: replacement.legacyName,
  } as const;
  const outcome = await timed({
    timing: repair.timing,
    work: async () => {
      await assertReplacementIndexAt(connection, replacement);
      return await retireOnlineIndex({
        connection,
        index: {
          name: replacement.legacyName,
          tableName: replacementTableName(replacement),
        },
        gate: repair.indexGate,
        reserveObserver: repair.reserveObserver,
      });
    },
    describe: ({ type }) => ({ ...step, outcome: type }),
    failure: { ...step, outcome: "failed" },
  });
  if (outcome.type === "deferred") {
    return outcome;
  }
  return await retireReplacedIndexAt(connection, repair, offset + 1);
};

/**
 * A replaced index lives on the table its replacements cover; one retired
 * without a replacement names its table.
 */
export const replacementTableName = (
  replacement: OnlineIndexReplacement,
): string => {
  if (replacement.tableName !== undefined) {
    return replacement.tableName;
  }
  const { legacyName, replacementNames } = replacement;
  if (replacementNames.length === 0) {
    return panic(
      `Replaced index ${legacyName} names no replacement and no table`,
    );
  }
  const tableNames = new Set(
    replacementNames.map(
      (replacementName) =>
        ONLINE_MIGRATION_INDEXES.find(({ name }) => name === replacementName)
          ?.tableName ??
        panic(
          `Replacement index ${replacementName} is not registered for online validation`,
        ),
    ),
  );
  const [tableName, ...others] = tableNames;
  if (tableName === undefined || others.length > 0) {
    return panic(
      `Replaced index ${legacyName} needs replacements on exactly one table`,
    );
  }
  return tableName;
};

type RetireOnlineIndexOptions = {
  connection: OnlineMigrationConnection;
  index: Pick<RequiredMigrationIndex, "name" | "tableName">;
  gate: OnlineIndexGateOptions;
  reserveObserver: () => Promise<OnlineMigrationConnection>;
};

/**
 * Drops a replaced index. The drop waits for every transaction on the table,
 * so it runs through the index gate like a build: a drop the gate holds or
 * cancels defers the phase, and keeping the index meanwhile only costs
 * writes. A drop cancelled after PostgreSQL marked the index invalid leaves
 * it `INVALID`; the next run finds it present and drops it the same way.
 */
export const retireOnlineIndex = async ({
  connection,
  index,
  gate,
  reserveObserver,
}: RetireOnlineIndexOptions): Promise<OnlineMigrationOutcome> => {
  // Once retired, the step reads the catalog and nothing else, so a held gate
  // never defers a phase over an index that is already gone.
  if ((await readIndexState(connection, index)).type === "missing") {
    return COMPLETE;
  }
  return await runGatedTableWork({
    connection,
    gate,
    reserveObserver,
    target: index,
    kind: "index_repair",
    work: async (session) => {
      await session.run(dropIndexConcurrently(index, { ifExists: true }));
    },
  });
};

type ReportOnlineReplacementsOptions = {
  connection: OnlineMigrationConnection;
  report: OnlineMigrationStartupReport;
  inScope: OnlineStepFilter;
  offset?: number;
};

const reportOnlineReplacements = async ({
  connection,
  report,
  inScope,
  offset = 0,
}: ReportOnlineReplacementsOptions): Promise<void> => {
  const replacement = ONLINE_INDEX_REPLACEMENTS.at(offset);
  if (!replacement) {
    return;
  }
  if (!inScope("replacement_drop", replacement.legacyName)) {
    await reportOnlineReplacements({
      connection,
      report,
      inScope,
      offset: offset + 1,
    });
    return;
  }
  const legacy = {
    name: replacement.legacyName,
    tableName: replacementTableName(replacement),
  };
  const state = await readIndexState(connection, legacy);
  const artifacts = await readReindexArtifacts(connection, legacy);
  if (artifacts.some(({ isValid }) => isValid)) {
    panic(
      `Required migration index ${legacy.name} ${typeof replacement.introducedBy === "string" ? `introduced by ${replacement.introducedBy}` : `owned by ${replacement.introducedBy.owner}`} has a valid reindex artifact`,
    );
  }
  if (state.type === "present" || artifacts.length > 0) {
    reportPendingStep({
      report,
      step: {
        kind: "replacement_drop",
        name: legacy.name,
        introducedBy: replacement.introducedBy,
      },
      reason: "retired index remains",
    });
  }
  await reportOnlineReplacements({
    connection,
    report,
    inScope,
    offset: offset + 1,
  });
};

const assertReplacementIndexAt = async (
  connection: OnlineMigrationConnection,
  replacement: OnlineIndexReplacement,
  offset = 0,
): Promise<void> => {
  const replacementName = replacement.replacementNames.at(offset);
  if (!replacementName) {
    return;
  }
  const index = ONLINE_MIGRATION_INDEXES.find(
    ({ name }) => name === replacementName,
  );
  if (!index) {
    panic(
      `Replacement index ${replacementName} is not registered for online validation`,
    );
  }

  await assertIndexReady(connection, index);
  await assertReplacementIndexAt(connection, replacement, offset + 1);
};

const parsePresentIndexState = (row: unknown): PresentIndexState => {
  if (
    typeof row !== "object" ||
    row === null ||
    !("definition" in row) ||
    typeof row.definition !== "string" ||
    !("isReady" in row) ||
    typeof row.isReady !== "boolean" ||
    !("isUnique" in row) ||
    typeof row.isUnique !== "boolean" ||
    !("isValid" in row) ||
    typeof row.isValid !== "boolean" ||
    !("name" in row) ||
    typeof row.name !== "string"
  ) {
    panic("Online migration index state has an invalid shape");
  }

  return {
    definition: row.definition,
    isReady: row.isReady,
    isUnique: row.isUnique,
    isValid: row.isValid,
    name: row.name,
    type: "present",
  };
};

const readIndexState = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  { name, tableName }: Pick<RequiredMigrationIndex, "name" | "tableName">,
): Promise<OnlineIndexState> => {
  const row = (
    await connection.query(READ_INDEX_STATE_SQL, ["public", name, tableName])
  ).at(0);
  return row === undefined ? { type: "missing" } : parsePresentIndexState(row);
};

const POSTGRES_IDENTIFIER_MAX_LENGTH = 63;

const reindexArtifactPrefix = (name: string, suffix: "_ccnew" | "_ccold") =>
  `${name.slice(0, POSTGRES_IDENTIFIER_MAX_LENGTH - suffix.length)}${suffix}`;

const readReindexArtifacts = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  { name, tableName }: Pick<RequiredMigrationIndex, "name" | "tableName">,
): Promise<PresentIndexState[]> =>
  (
    await connection.query(READ_REINDEX_ARTIFACTS_SQL, [
      "public",
      tableName,
      reindexArtifactPrefix(name, "_ccnew"),
      reindexArtifactPrefix(name, "_ccold"),
    ])
  ).map(parsePresentIndexState);

const definitionBody = (definition: string): string => {
  const bodyStart = definition.indexOf(" ON ");
  if (bodyStart === -1) {
    panic("Online migration index definition has an invalid shape");
  }
  return definition.slice(bodyStart + 1);
};

const assertIndexDefinition = (
  index: RequiredMigrationIndex,
  state: PresentIndexState,
): void => {
  if (!hasExpectedIndexDefinition(index, state)) {
    panic(
      `Required migration index ${index.name} has an unexpected definition`,
    );
  }
};

const hasExpectedIndexDefinition = (
  index: RequiredMigrationIndex,
  state: PresentIndexState,
): boolean =>
  state.isUnique === index.isUnique &&
  definitionBody(state.definition) === index.definitionBody;

const assertNoReindexArtifacts = async (
  connection: OnlineMigrationConnection,
  index: RequiredMigrationIndex,
): Promise<void> => {
  const artifacts = await readReindexArtifacts(connection, index);
  if (artifacts.length > 0) {
    panic(`Required migration index ${index.name} has reindex artifacts`);
  }
};

/** Runs only inside gated index work: each artifact drop waits for the table. */
const cleanupFailedReindexArtifacts = async (
  session: GatedTableSession,
  index: RequiredMigrationIndex,
): Promise<void> => {
  const artifacts = await readReindexArtifacts(session, index);
  await cleanupReindexArtifactAt(session, index, artifacts);
};

/** Recover or rebuild a declared constraint index while retaining its enforcement. */
const runOnlineMaintenanceReindex = async ({
  connection,
  tables,
  index,
  rebuild,
}: {
  connection: OnlineMigrationConnection;
  tables: OnlineTableGate;
  index: RequiredMigrationIndex;
  rebuild: boolean;
}): Promise<OnlineMigrationOutcome> => {
  const run = async (work: (session: GatedTableSession) => Promise<void>) => {
    const statementTimeout = await readStatementTimeout(connection);
    const lockTimeout = await readLockTimeout(connection);
    try {
      return await tables.run({
        target: index,
        kind: "index_repair",
        boundedMaintenance: true,
        work: async (session) => {
          const state = await readIndexState(session, index);
          if (state.type !== "present" || !state.isValid || !state.isReady) {
            panic(
              `Maintenance requires a usable canonical index ${index.name}`,
            );
          }
          assertIndexDefinition(index, state);
          await work(session);
        },
      });
    } finally {
      await connection.query(RESTORE_STATEMENT_TIMEOUT_SQL, [statementTimeout]);
      await connection.query(RESTORE_LOCK_TIMEOUT_SQL, [lockTimeout]);
    }
  };
  const artifacts = await readReindexArtifacts(connection, index);
  for (const artifact of artifacts) {
    const recognized = (["_ccnew", "_ccold"] as const).some((suffix) => {
      const prefix = reindexArtifactPrefix(index.name, suffix);
      return (
        artifact.name.startsWith(prefix) &&
        /^\d*$/u.test(artifact.name.slice(prefix.length))
      );
    });
    if (!recognized) {
      return panic(`Unrecognized artifact for ${index.name}`);
    }
    const outcome = await run(async (session) => {
      const constraints = await session.query(
        "SELECT 1 FROM pg_catalog.pg_constraint WHERE conindid = to_regclass('public.' || $1)",
        [artifact.name],
      );
      if (constraints.length > 0) {
        panic(`Reindex artifact ${artifact.name} owns a constraint`);
      }
      await cleanupReindexArtifactAt(session, index, [artifact]);
    });
    if (outcome.type === "deferred") {
      return outcome;
    }
  }
  return rebuild
    ? await run(
        async (session) => await session.run(reindexIndexConcurrently(index)),
      )
    : COMPLETE;
};

const cleanupReindexArtifactAt = async (
  session: GatedTableSession,
  index: RequiredMigrationIndex,
  artifacts: readonly PresentIndexState[],
  offset = 0,
): Promise<void> => {
  const artifact = artifacts.at(offset);
  if (!artifact) {
    return;
  }

  assertIndexDefinition(index, artifact);
  if (artifact.isValid) {
    panic(
      `Required migration index ${index.name} has a valid reindex artifact`,
    );
  }
  await session.run(
    dropIndexConcurrently(
      { name: artifact.name, tableName: index.tableName },
      { ifExists: false },
    ),
  );
  await cleanupReindexArtifactAt(session, index, artifacts, offset + 1);
};

type ReportIndexReadinessOptions = {
  connection: OnlineMigrationConnection;
  index: RequiredMigrationIndex & { introducedBy: OnlineStepIntroduction };
  report: OnlineMigrationStartupReport;
  kind: "index" | "cutover";
};

const reportIndexReadiness = async ({
  connection,
  index,
  report,
  kind,
}: ReportIndexReadinessOptions): Promise<void> => {
  const state = await readIndexState(connection, index);
  if (state.type === "present") {
    assertIndexDefinition(index, state);
  }
  const artifacts = await readReindexArtifacts(connection, index);
  for (const artifact of artifacts) {
    assertIndexDefinition(index, artifact);
    if (artifact.isValid) {
      panic(
        `Required migration index ${index.name} ${typeof index.introducedBy === "string" ? `introduced by ${index.introducedBy}` : `owned by ${index.introducedBy.owner}`} has a valid reindex artifact`,
      );
    }
  }
  if (
    state.type === "missing" ||
    !state.isReady ||
    !state.isValid ||
    artifacts.length > 0
  ) {
    reportPendingStep({
      report,
      step: { kind, name: index.name, introducedBy: index.introducedBy },
      reason:
        state.type === "missing"
          ? "index is missing"
          : "index is not ready or has reindex artifacts",
    });
  }
};

type ReportIndexCutoverReadinessOptions = {
  connection: OnlineMigrationConnection;
  cutover: OnlineIndexCutover;
  report: OnlineMigrationStartupReport;
};

const reportIndexCutoverReadiness = async ({
  connection,
  cutover: { final, introducedBy, legacy },
  report,
}: ReportIndexCutoverReadinessOptions): Promise<void> => {
  const state = await readIndexState(connection, final);
  const finalHasExpectedDefinition =
    state.type === "present" && hasExpectedIndexDefinition(final, state);
  const finalHasLegacyDefinition =
    state.type === "present" && hasExpectedIndexDefinition(legacy, state);
  if (
    state.type === "present" &&
    !finalHasExpectedDefinition &&
    !finalHasLegacyDefinition
  ) {
    assertIndexDefinition(final, state);
  }

  const artifacts = await readReindexArtifacts(connection, final);
  for (const artifact of artifacts) {
    assertIndexDefinition(final, artifact);
    if (artifact.isValid) {
      panic(
        `Required migration index ${final.name} introduced by ${introducedBy} has a valid reindex artifact`,
      );
    }
  }
  if (
    state.type === "missing" ||
    finalHasLegacyDefinition ||
    !state.isReady ||
    !state.isValid ||
    artifacts.length > 0
  ) {
    let reason = "index is not ready or has reindex artifacts";
    if (state.type === "missing") {
      reason = "index is missing";
    } else if (finalHasLegacyDefinition) {
      reason = "final index still has its legacy definition";
    }
    reportPendingStep({
      report,
      step: { kind: "cutover", name: final.name, introducedBy },
      reason,
    });
  }
};

const assertIndexReady = async (
  connection: OnlineMigrationConnection,
  index: RequiredMigrationIndex,
): Promise<void> => {
  const state = await readIndexState(connection, index);
  if (state.type === "missing") {
    panic(`Required migration index ${index.name} is missing`);
  }
  assertIndexDefinition(index, state);
  if (!state.isValid || !state.isReady) {
    panic(`Required migration index ${index.name} is not ready`);
  }
  await assertNoReindexArtifacts(connection, index);
};

type EnsureOnlineIndexOptions = {
  connection: OnlineMigrationConnection;
  index: OnlineIndexDeclaration;
  gate: OnlineIndexGateOptions;
  reserveObserver: () => Promise<OnlineMigrationConnection>;
};

const READ_INDEX_HAS_EXPRESSIONS_SQL = `
  SELECT
    index_state.indexprs IS NOT NULL AS "hasExpressions",
    pg_catalog.pg_relation_size(table_relation.oid) > 0 AS "hasPages"
  FROM pg_catalog.pg_class index_relation
  JOIN pg_catalog.pg_namespace index_namespace
    ON index_namespace.oid = index_relation.relnamespace
  JOIN pg_catalog.pg_index index_state
    ON index_state.indexrelid = index_relation.oid
  JOIN pg_catalog.pg_class table_relation
    ON table_relation.oid = index_state.indrelid
  WHERE index_namespace.nspname = $1
    AND index_relation.relname = $2
    AND table_relation.relname = $3
`;

/**
 * PostgreSQL keeps statistics for an index expression only after its table
 * is analyzed, and autovacuum can leave a large table unanalyzed for days.
 * Until then the planner guesses the expression's selectivity and may scan
 * the whole table instead of reading the new index, so a build analyzes it.
 */
const analyzeExpressionIndexTable = async (
  session: GatedTableSession,
  { name, tableName }: Pick<RequiredMigrationIndex, "name" | "tableName">,
): Promise<void> => {
  const row = (
    await session.query(READ_INDEX_HAS_EXPRESSIONS_SQL, [
      "public",
      name,
      tableName,
    ])
  ).at(0);
  // An empty table teaches the planner nothing, and analyzing it would record
  // it as empty until autovacuum next looks; its rows get analyzed later.
  if (
    isRecord(row) &&
    row["hasExpressions"] === true &&
    row["hasPages"] === true
  ) {
    await session.run(analyzeTable(tableName));
  }
};

/**
 * Smaller indexes are left to autovacuum: a scan of their table is cheap, and
 * an empty table never gains statistics, so it would be analyzed every run.
 */
export const EXPRESSION_STATISTICS_MIN_INDEX_BYTES = 16 * 1024 * 1024;

const READ_EXPRESSION_INDEXES_WITHOUT_STATISTICS_SQL = `
  SELECT
    index_relation.relname AS "name",
    table_relation.relname AS "tableName"
  FROM pg_catalog.pg_index index_state
  JOIN pg_catalog.pg_class index_relation
    ON index_relation.oid = index_state.indexrelid
  JOIN pg_catalog.pg_class table_relation
    ON table_relation.oid = index_state.indrelid
  JOIN pg_catalog.pg_namespace table_namespace
    ON table_namespace.oid = table_relation.relnamespace
  WHERE table_namespace.nspname = 'public'
    AND ($2::text IS NULL OR table_relation.relname = $2::text)
    AND index_state.indexprs IS NOT NULL
    AND index_state.indisvalid
    AND index_state.indisready
    AND pg_catalog.pg_relation_size(index_relation.oid) >= $1
    AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_stats expression_statistics
      WHERE expression_statistics.schemaname = 'public'
        AND expression_statistics.tablename = index_relation.relname
    )
  ORDER BY table_relation.relname, index_relation.relname
`;

type ExpressionIndexWithoutStatistics = { name: string; tableName: string };

const parseExpressionIndexWithoutStatistics = (
  row: unknown,
): ExpressionIndexWithoutStatistics => {
  if (
    !isRecord(row) ||
    typeof row["name"] !== "string" ||
    typeof row["tableName"] !== "string"
  ) {
    return panic("Expression index statistics census has an invalid shape");
  }
  return { name: row["name"], tableName: row["tableName"] };
};

/**
 * A query on an index expression plans from statistics PostgreSQL gathers
 * only when the table is analyzed. An index built by any path (a schema
 * migration, an earlier runner, a manual repair) may still lack them, and a
 * release that first queries the expression would then scan the table. Each
 * release's online phase analyzes those tables before its code serves.
 */
export const analyzeExpressionIndexesWithoutStatistics = async ({
  connection,
  mode,
  minIndexBytes = EXPRESSION_STATISTICS_MIN_INDEX_BYTES,
  tableName = null,
}: {
  connection: OnlineMigrationConnection;
  mode: Pick<
    Extract<OnlineMigrationMode, { operation: "repair" }>,
    "indexGate" | "reserveObserver" | "timing"
  >;
  /** Tests lower the size floor and name their own table. */
  minIndexBytes?: number;
  tableName?: string | null;
}): Promise<OnlineMigrationOutcome> => {
  const missing = (
    await connection.query(READ_EXPRESSION_INDEXES_WITHOUT_STATISTICS_SQL, [
      minIndexBytes,
      tableName,
    ])
  ).map(parseExpressionIndexWithoutStatistics);
  const analyzed = new Set<string>();
  for (const index of missing) {
    // One ANALYZE gathers every expression index on its table.
    if (analyzed.has(index.tableName)) {
      continue;
    }
    analyzed.add(index.tableName);
    const step = {
      event: "migrate.online_step_duration",
      kind: "index",
      name: index.name,
    } as const;
    const outcome = await timed({
      timing: mode.timing,
      work: async () =>
        await runGatedTableWork({
          connection,
          gate: mode.indexGate,
          reserveObserver: mode.reserveObserver,
          target: index,
          kind: "index_repair",
          work: async (session) => {
            await session.run(analyzeTable(index.tableName));
          },
        }),
      describe: ({ type }) => ({ ...step, outcome: type }),
      failure: { ...step, outcome: "failed" },
    });
    if (outcome.type === "deferred") {
      return outcome;
    }
  }
  return COMPLETE;
};

export const ensureOnlineIndexValid = async ({
  connection,
  index,
  gate,
  reserveObserver,
}: EnsureOnlineIndexOptions): Promise<OnlineMigrationOutcome> => {
  const initialState = await readIndexState(connection, index);
  if (initialState.type === "present") {
    assertIndexDefinition(index, initialState);
    if (
      initialState.isValid &&
      initialState.isReady &&
      (await readReindexArtifacts(connection, index)).length === 0
    ) {
      return COMPLETE;
    }
  } else if (!declaresOnlineBuild(index)) {
    panic(`Required migration index ${index.name} is missing`);
  }
  const outcome = await runGatedTableWork({
    connection,
    gate,
    reserveObserver,
    target: index,
    kind: initialState.type === "present" ? "index_repair" : "index_build",
    work: async (session) => {
      await cleanupFailedReindexArtifacts(session, index);
      const state = await readIndexState(session, index);
      if (state.type === "present") {
        assertIndexDefinition(index, state);
        if (state.isValid && state.isReady) {
          return;
        }
        // An interrupted concurrent build can leave the index ready but
        // invalid: PostgreSQL still maintains it, and a unique one still
        // rejects duplicates. REINDEX builds the copy beside it and swaps
        // only once the copy is valid, so enforcement never lapses; a
        // DROP before CREATE would let a duplicate commit in between.
        await session.run(reindexIndexConcurrently(index));
        await analyzeExpressionIndexTable(session, index);
        return;
      }
      if (!declaresOnlineBuild(index)) {
        panic(`Required migration index ${index.name} is missing`);
      }
      await session.run(createIndexConcurrently(index));
      await analyzeExpressionIndexTable(session, index);
    },
  });
  if (outcome.type === "complete") {
    await assertIndexReady(connection, index);
  }
  return outcome;
};

type CompleteIndexCutoverOptions = {
  connection: OnlineMigrationConnection;
  cutover: OnlineIndexCutover;
  gate: OnlineIndexGateOptions;
  reserveObserver: () => Promise<OnlineMigrationConnection>;
};

export const completeIndexCutover = async ({
  connection,
  cutover: { final, staged },
  gate: indexGate,
  reserveObserver,
}: CompleteIndexCutoverOptions): Promise<OnlineMigrationOutcome> => {
  const finalState = await readIndexState(connection, final);

  if (finalState.type === "present") {
    const finalIsReady =
      hasExpectedIndexDefinition(final, finalState) &&
      finalState.isValid &&
      finalState.isReady;

    if (finalIsReady) {
      const stagedState = await readIndexState(connection, staged);
      if (stagedState.type === "present") {
        assertIndexDefinition(staged, stagedState);
      }
      const artifacts = await readReindexArtifacts(connection, final);
      if (stagedState.type === "present" || artifacts.length > 0) {
        const cleanup = await runGatedTableWork({
          connection,
          gate: indexGate,
          reserveObserver,
          target: final,
          kind: "index_repair",
          work: async (session) => {
            await cleanupFailedReindexArtifacts(session, final);
            if (stagedState.type === "present") {
              await session.run(
                dropIndexConcurrently(staged, { ifExists: false }),
              );
            }
          },
        });
        if (cleanup.type === "deferred") {
          return cleanup;
        }
      }
      await assertIndexReady(connection, final);
      return COMPLETE;
    }
  }

  const stagedOutcome = await ensureOnlineIndexValid({
    connection,
    index: staged,
    gate: indexGate,
    reserveObserver,
  });
  if (stagedOutcome.type === "deferred") {
    return stagedOutcome;
  }

  // The drop of a stale final index and the rename run as one gated unit, so
  // readers lose the final name only between two statements of one session.
  // A drop cancelled into INVALID leaves the final index present and not
  // ready, and a deferred rename leaves the staged index in place, so the
  // next run takes this path again either way.
  const renamed = await runGatedTableWork({
    connection,
    gate: indexGate,
    reserveObserver,
    target: final,
    kind: "index_repair",
    work: async (session) => {
      if (finalState.type === "present") {
        await session.run(dropIndexConcurrently(final, { ifExists: false }));
      }
      await session.run(renameIndex({ from: staged, to: final }));
    },
  });
  if (renamed.type === "deferred") {
    return renamed;
  }
  await assertIndexReady(connection, final);
  return COMPLETE;
};
