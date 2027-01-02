import { panic, Result, TaggedError } from "better-result";

import { sleep } from "@stll/concurrency/sleep";
import { initialBatchState } from "@stll/db-load-gate/health";
import type { Signal } from "@stll/db-load-gate/health";

import {
  loadGateHealthConfig,
  readOnlineIndexConfig,
} from "../env-online-index";
import { tryShareCorpusSchemaLaneForMaintenance } from "../lib/db/aggregate-lock";
import type { RdsFreeStorageReading } from "../lib/db/ebs-balance-reader";
import {
  indexesOnlyColumns,
  isSameIndexDefinition,
} from "../lib/db/required-migration-index";
import type { RequiredMigrationIndex } from "../lib/db/required-migration-index";
import {
  getPgErrorCode,
  isPgError,
  isPgStatementTimeout,
  PG_ERROR,
} from "../lib/pg-error";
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
import { readOnlineGateAdmission } from "./online-index-gate";
import type { OnlineIndexGateOptions } from "./online-index-gate";
import { readMaintenanceReceipt } from "./online-maintenance-receipt";
import {
  neededRepairNames,
  ONLINE_DEFERRED_ATTEMPT,
} from "./online-migration-connection";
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
import {
  ONLINE_MIGRATION_ENTRIES,
  REQUIRED_REPAIRS,
} from "./online-migration-registry";
import type { OnlineRepairRehearsalRecord } from "./online-migration-rehearsal-guard";
import {
  isInOnlineScope,
  ONLINE_SCOPE,
  onlineStepLifecycle,
} from "./online-step-lifecycle";
import type { OnlineScope, OnlineStepKind } from "./online-step-lifecycle";
import { watchWalkedCheckpoints } from "./walked-checkpoints";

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
// Startup reads the catalog only, never a repair's rows, so a slower statement
// is waiting on a lock or a load spike; boot fails fast instead of queueing.
// The pending runner reads its catalog steps under the same budget.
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

/** The maintenance units an operator may select by name. */
export const ONLINE_MAINTENANCE_UNIT_NAMES: readonly string[] =
  ONLINE_MAINTENANCE_UNITS.map(({ name }) => name);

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

type OnlineRepairMode = {
  operation: "repair";
  inScope: OnlineStepFilter;
  indexGate: OnlineIndexGateOptions;
  reserveObserver: () => Promise<OnlineMigrationConnection>;
  timing: MigrationTiming;
  /** Whether the walk analyzes a table, by name; every table without it. */
  analyzes?: (tableName: string) => boolean;
};

/** Validation reads the catalog only; it never reads a repair's rows. */
type OnlineValidateMode = {
  operation: "validate";
  inScope: OnlineStepFilter;
  report: OnlineMigrationStartupReport;
};

type OnlineMigrationMode = OnlineRepairMode | OnlineValidateMode;

/** What the repair walk reports, one JSON line each. */
export type OnlineRepairLogRecord =
  | {
      event: "online_repair_pending";
      repair: string;
      completion: Extract<OnlineRepairCompletion, { type: "pending" }>;
    }
  | {
      /**
       * A repair's completion ran past the online gate's reading budget. Once
       * the gate admits work it is read once more, without one, and that read
       * decides.
       */
      event: "migrate.online_repair_probe_timed_out";
      repair: string;
      budgetMs: number;
    }
  | {
      /**
       * A finalized migration-owned repair that an earlier migrate run settled
       * reads incomplete from its rows: a writer broke its postcondition. The
       * walk repairs it.
       */
      event: "migrate.online_repair_regressed";
      severity: "ERROR";
      repairs: { name: string; introducedBy: string; reason: string }[];
    }
  | {
      /**
       * The record of settled repairs did not hold a list of names. The run
       * reads it as empty and its write replaces it; it only feeds the
       * regression report, so it never holds a deploy.
       */
      event: "migrate.online_repair_settled_record_unreadable";
      severity: "WARN";
    }
  | {
      /** An index was not built because the repair it waits for stopped. */
      event: "migrate.online_index_withheld";
      index: string;
      repair: string;
      /** Why the repair stopped, and who continues it. */
      reason: string;
    };

type OnlineMigrationOptions = {
  repairs: readonly OnlineRepair[];
  /** The repair each index waits for; the registry's own unless a test's. */
  requiredRepairs?: ReadonlyMap<string, OnlineRepair>;
  /** Actual migrator checks and calls; startup reads no repair. */
  observeRepair?: ((record: OnlineRepairRehearsalRecord) => void) | undefined;
  log?: (record: OnlineRepairLogRecord) => void;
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
  /**
   * Set by the migrator alone. The run reads the finalized repairs earlier
   * runs read complete, reports one of them that now reads incomplete as
   * regressed, and adds the finalized repairs it reads complete to that
   * record. The record names repairs, not migrations, so neither the order
   * migrations merge in nor an older bundle's run can vouch for a repair no
   * run read complete, and a restarted run still exempts this deploy's.
   */
  settlement?: "tracked" | undefined;
};

export const runOnlineMigrations = async (
  pool: OnlineMigrationPool,
  {
    scope = ONLINE_SCOPE.all,
    indexGate,
    reserveObserver,
    timing = DEFAULT_MIGRATION_TIMING,
    settlement,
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
    settlement,
  );

export type PendingOnlineMigrationStep = {
  kind: "index" | "cutover" | "replacement_drop" | "repair";
  name: string;
  introducedBy: OnlineStepIntroduction;
};

export type OnlineMigrationStartupReport = {
  newestAppliedMigration: string;
  pending: PendingOnlineMigrationStep[];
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
 *
 * It reads the catalog only: index shapes, cutovers and retirements, which
 * can differ between the booting release and the database. It takes no
 * repairs and reads no repair's rows. A repair's completion is a read of
 * shared rows that every running task already serves, so it never decides
 * boot, and its cost grows with the data, past any boot budget on a busy database.
 * The migrate run reads every repair it walks before walking it (its step
 * duration events name each one it found unfinished), and the pending
 * runner finds pending repairs under its own budget.
 */
export const reportOnlineMigrations = async (
  pool: OnlineMigrationPool,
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
        };
        await validateOnlineCatalog(connection, {
          operation: "validate",
          inScope: EVERY_STEP,
          report,
        });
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

/**
 * What the drain keeps an account of: a pending step, or the ANALYZE of a
 * table whose expression indexes have no statistics yet, by the table's name.
 */
export type PendingOnlineUnit =
  PendingOnlineMigrationStep | { kind: "statistics"; name: string };

/** A pending unit as the runner and the drain name it: `kind:name`. */
export const pendingOnlineUnitKey = ({
  kind,
  name,
}: Pick<PendingOnlineUnit, "kind" | "name">): string => `${kind}:${name}`;

/**
 * What a pending unit builds, as text that changes when its definition does.
 * A repair has no declared text, so its name and migration stand for it, and
 * the ANALYZE of a table is the same for every set of its indexes.
 */
export const pendingOnlineUnitDefinition = (
  unit: PendingOnlineUnit,
): string => {
  const { kind, name } = unit;
  switch (kind) {
    case "index":
      return JSON.stringify(
        ONLINE_MIGRATION_INDEXES.find((index) => index.name === name) ??
          panic(`Online index ${name} is not registered`),
      );
    case "cutover":
      return JSON.stringify(
        ONLINE_MIGRATION_INDEX_CUTOVERS.find(
          ({ final }) => final.name === name,
        ) ?? panic(`Online cutover ${name} is not registered`),
      );
    case "replacement_drop":
      return JSON.stringify(
        ONLINE_INDEX_REPLACEMENTS.find(
          ({ legacyName }) => legacyName === name,
        ) ?? panic(`Online replacement of ${name} is not registered`),
      );
    case "repair":
      return JSON.stringify({ name, introducedBy: unit.introducedBy });
    case "statistics":
      return JSON.stringify({ kind, name });
    default:
      kind satisfies never;
      return panic("Unknown pending online unit kind");
  }
};

/**
 * A pending repair its health verdict stopped at a durable checkpoint.
 * `heldBy` holds the verdict's signals that would not let it run, and is
 * absent when none did (it waits out the backoff of an earlier hold).
 */
export type PendingOnlineUnitHeld = {
  type: "held";
  reason: string;
  heldBy?: readonly Signal[];
};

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

/** The failure of `repair`'s completion read, naming the repair. */
const completionReadError = (
  repair: OnlineRepair,
  cause: unknown,
): OnlineCompletionReadError => {
  const code = getPgErrorCode(cause) ?? null;
  return new OnlineCompletionReadError({
    message: `Online repair ${repair.name}: its completion could not be read${code === null ? "" : ` (${code})`}`,
    repair: repair.name,
    code,
    cause,
  });
};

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
  throw completionReadError(repair, read.error);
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

const repairStepOf = ({ name, introducedBy }: OnlineRepair) =>
  ({ kind: "repair", name, introducedBy }) as const;

/**
 * The ANALYZE an index needs before the planner reads it well: only an index
 * with an expression has statistics of its own. Columns keep their table's.
 */
const statisticsOfIndex = ({
  definitionBody: body,
  tableName,
}: RequiredMigrationIndex): readonly PendingOnlineUnit[] =>
  indexesOnlyColumns(body) ? [] : [{ kind: "statistics", name: tableName }];

/**
 * The units that leave an index usable: the step that builds it and the
 * ANALYZE its expressions need. An index without such a step came with an
 * ordinary migration, which is applied before any unit runs, so nothing waits
 * for it.
 */
const unitsOfIndex = (name: string): readonly PendingOnlineUnit[] => {
  const index = ONLINE_MIGRATION_INDEXES.find(
    (candidate) => candidate.name === name,
  );
  if (index !== undefined) {
    return [
      { kind: "index", name, introducedBy: index.introducedBy },
      ...statisticsOfIndex(index),
    ];
  }
  const cutover = ONLINE_MIGRATION_INDEX_CUTOVERS.find(
    ({ final }) => final.name === name,
  );
  return cutover === undefined
    ? []
    : [
        { kind: "cutover", name, introducedBy: cutover.introducedBy },
        ...statisticsOfIndex(cutover.final),
      ];
};

const unitOfRepair = (
  name: string,
  repairs: readonly OnlineRepair[],
): PendingOnlineUnit =>
  repairStepOf(
    repairs.find((repair) => repair.name === name) ??
      ONLINE_MIGRATION_REPAIRS.find((repair) => repair.name === name) ??
      panic(`Online repair ${name} is not registered`),
  );

/**
 * Every unit `step` waits for, whatever its kind: an index for its required
 * repair, a repair for the repairs and indexes it needs, and the drop of a
 * replaced index for the indexes that replace it.
 */
const needsOf = (
  step: PendingOnlineMigrationStep,
  {
    requiredRepairs,
    repairs,
  }: {
    requiredRepairs: ReadonlyMap<string, OnlineRepair>;
    repairs: readonly OnlineRepair[];
  },
): readonly PendingOnlineUnit[] => {
  switch (step.kind) {
    case "index": {
      const required = requiredRepairs.get(step.name);
      return required === undefined ? [] : [repairStepOf(required)];
    }
    case "cutover":
      return [];
    case "replacement_drop":
      return ONLINE_INDEX_REPLACEMENTS.filter(
        ({ legacyName }) => legacyName === step.name,
      )
        .flatMap(({ replacementNames }) => replacementNames)
        .flatMap((name) =>
          unitsOfIndex(name).filter(({ kind }) => kind !== "statistics"),
        );
    case "repair":
      return repairs
        .filter(({ name }) => name === step.name)
        .flatMap(({ needsRepairs, needsIndexes }) => [
          ...neededRepairNames(needsRepairs).map((name) =>
            unitOfRepair(name, repairs),
          ),
          ...needsIndexes.flatMap(unitsOfIndex),
        ]);
    default:
      step.kind satisfies never;
      return panic("Unknown pending online step kind");
  }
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
  /**
   * No pending unit outside `skip` has work left. `proven` holds the keys of
   * the repairs this call read complete, which a caller may pass over from
   * then on rather than read them again.
   */
  | { type: "idle"; proven: readonly string[] }
  /**
   * The first pending repair's completion ran past its reading budget and the
   * disk balance held the read after it. Nothing was walked; a caller sets
   * the repair aside like a held one.
   */
  | {
      type: "unread";
      step: PendingOnlineMigrationStep;
      heldBack?: PendingOnlineMigrationStep | undefined;
      reason: string;
      proven: readonly string[];
    }
  /** Nothing ran: `step` waits for `needs`, which the caller skips. */
  | {
      type: "waiting";
      step: PendingOnlineMigrationStep;
      needs: PendingOnlineUnit;
      heldBack?: PendingOnlineMigrationStep | undefined;
      proven: readonly string[];
    }
  /**
   * The first pending unit, walked once. `deferred` resumes on a later call;
   * `held` is a repair stopped at a durable checkpoint by its health verdict;
   * `blocked` is a repair stopped until an operator corrects its rows;
   * `unread` is a pending repair whose completion could not be read.
   * `proven` holds the repairs before it that this call read complete.
   * `heldBack` is the index that waits for this repair.
   */
  | {
      type: "ran";
      step: PendingOnlineMigrationStep;
      heldBack?: PendingOnlineMigrationStep | undefined;
      outcome:
        | OnlineMigrationOutcome
        | PendingOnlineUnitHeld
        | PendingOnlineUnitBlocked
        | PendingOnlineUnitUnread;
      /** An unfinished walk left a durable cursor elsewhere than it found it. */
      checkpointMoved?: true;
      proven: readonly string[];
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

type PendingOnlineUnitOptions = Omit<
  OnlineRepairOptions,
  "scope" | "settlement"
> & {
  /**
   * Unfinished units to pass over this call (held, paused or set aside). A
   * unit that waits for one of them is answered as `waiting`, never passed
   * over.
   */
  skip?: ReadonlySet<string> | undefined;
  /**
   * Repairs an earlier call of this run already read complete. They are passed
   * over without re-reading, and any need on them counts as met.
   */
  proven?: ReadonlySet<string> | undefined;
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
 * locks, including after server cancellation. */
export const runSelectedOnlineMaintenance = async (
  name: string,
  pool: OnlineMigrationPool,
  {
    indexGate,
    reserveObserver,
    readFreeStorage,
  }: Pick<PendingOnlineUnitOptions, "indexGate" | "reserveObserver"> & {
    readFreeStorage: () => Promise<RdsFreeStorageReading>;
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
        if (unit.isComplete(await readMaintenanceReceipt(connection, name))) {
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
        if (!unit.isComplete(await readMaintenanceReceipt(connection, name))) {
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

type ChosenPendingUnit = {
  type: "walk";
  step: PendingOnlineMigrationStep;
  /** The completion read that chose a repair; none for a catalog step. */
  probe: Extract<RepairProbe, { type: "read" }> | undefined;
  repairs: readonly OnlineRepair[];
  heldBack: { heldBack?: PendingOnlineMigrationStep | undefined };
  proven: readonly string[];
};

/**
 * The unit a pending call walks: the catalog's first unfinished step, the
 * repair that step requires, or else the first registered repair that reads
 * incomplete. Any other answer is the call's own outcome.
 */
const chooseNextPendingUnit = async ({
  connection,
  catalogStep,
  inScope,
  gate,
  log,
  registered,
  requiredRepairs,
  skip,
  alreadyProven,
}: {
  connection: OnlineMigrationConnection;
  catalogStep: PendingOnlineMigrationStep | undefined;
  inScope: OnlineStepFilter;
  gate: OnlineIndexGateOptions;
  log: NonNullable<OnlineMigrationOptions["log"]>;
  registered: readonly OnlineRepair[];
  requiredRepairs: ReadonlyMap<string, OnlineRepair>;
  skip: ReadonlySet<string>;
  alreadyProven: ReadonlySet<string>;
}): Promise<ChosenPendingUnit | PendingOnlineUnitOutcome> => {
  const proven: string[] = [];
  // The repair an unbuilt index waits for is the unit to run until it reads
  // complete; without one, the registered repairs are candidates.
  const required =
    catalogStep?.kind === "index"
      ? requiredRepairs.get(catalogStep.name)
      : undefined;
  const repairs = required === undefined ? registered : [required];
  const knownRepairs =
    required === undefined ||
    registered.some(({ name }) => name === required.name)
      ? registered
      : [required, ...registered];
  const heldBack = required === undefined ? {} : { heldBack: catalogStep };
  const skippedNeedOf = (step: PendingOnlineMigrationStep) =>
    needsOf(step, { requiredRepairs, repairs: knownRepairs }).find((unit) =>
      skip.has(pendingOnlineUnitKey(unit)),
    );
  if (catalogStep !== undefined) {
    const needs = skippedNeedOf(catalogStep);
    if (needs !== undefined) {
      return { type: "waiting", step: catalogStep, needs, proven };
    }
    if (required === undefined) {
      return {
        type: "walk",
        step: catalogStep,
        probe: undefined,
        repairs,
        heldBack,
        proven,
      };
    }
  }
  const read = await Result.tryPromise({
    try: async () =>
      await readFirstPendingRepair({
        connection,
        repairs,
        registered,
        inScope: required === undefined ? inScope : EVERY_STEP,
        gate,
        log,
        proven,
        alreadyProven,
        skip,
        skippedNeedOf,
      }),
    catch: (cause: unknown) => cause,
  });
  if (read.isErr()) {
    // Only a pending repair, or one a pending index waits for, is read.
    const unread = read.error;
    if (!(unread instanceof OnlineCompletionReadError)) {
      throw unread;
    }
    const repair =
      repairs.find(({ name }) => name === unread.repair) ??
      panic(`Online repair ${unread.repair} is not registered`);
    return {
      type: "ran",
      step: repairStepOf(repair),
      ...heldBack,
      outcome: { type: "unread", reason: unread.message, code: unread.code },
      proven,
    };
  }
  const first = read.value;
  if (first === undefined) {
    // A required repair that reads complete leaves its index to build.
    return catalogStep === undefined
      ? { type: "idle", proven }
      : {
          type: "walk",
          step: catalogStep,
          probe: undefined,
          repairs,
          heldBack,
          proven,
        };
  }
  if (first.type === "waiting") {
    return { ...first, ...heldBack, proven };
  }
  const { step, probe } = first;
  return probe.type === "deferred"
    ? {
        type: "unread",
        step,
        ...heldBack,
        reason: probe.reason ?? "the completion read was held",
        proven,
      }
    : { type: "walk", step, probe, repairs, heldBack, proven };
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
 * An index that waits for a repair is preceded by it: the call walks that
 * repair, naming the index as `heldBack`, and a later one builds the index.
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
    proven: alreadyProven = new Set<string>(),
    requiredRepairs = REQUIRED_REPAIRS,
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
      };
      // Nothing past the first unfinished unit is read.
      const inScope: OnlineStepFilter = (kind, name) => {
        const key = pendingOnlineUnitKey({ kind, name });
        return (
          report.pending.length === 0 &&
          onlineStepLifecycle(kind, name) === ONLINE_LIFECYCLE.pending &&
          !skip.has(key) &&
          !alreadyProven.has(key)
        );
      };
      await validateOnlineCatalog(connection, {
        operation: "validate",
        inScope,
        report,
      });
      // A repair's completion reads its rows, which can take longer than the
      // catalog budget allows, so it runs under the walk's own budget.
      await connection.execute(ONLINE_MIGRATION_LOCK_TIMEOUT_SQL);
      await connection.execute(WALK_STATEMENT_TIMEOUT_SQL);
      const log = options.log ?? writeOnlineRepairLog;
      const chosen = await chooseNextPendingUnit({
        connection,
        catalogStep: report.pending.at(0),
        inScope,
        gate: indexGate,
        log,
        registered: options.repairs,
        requiredRepairs,
        skip,
        alreadyProven,
      });
      if (chosen.type !== "walk") {
        return chosen;
      }
      const { step, probe, repairs, heldBack, proven } = chosen;
      let held: PendingOnlineUnitHeld | undefined;
      const checkpoints = await watchWalkedCheckpoints(connection);
      const walked = await Result.tryPromise({
        try: async () =>
          await walkOnlineMigrations({
            connection: checkpoints.connection,
            mode: {
              operation: "repair",
              inScope: (kind, name) => kind === step.kind && name === step.name,
              indexGate,
              reserveObserver,
              timing,
              analyzes: (name) =>
                !skip.has(pendingOnlineUnitKey({ kind: "statistics", name })),
            },
            options: {
              ...options,
              repairs,
              // This call already read an index's repair complete.
              requiredRepairs: new Map(),
              log: (record) => {
                if (
                  record.event === "online_repair_pending" &&
                  record.repair === step.name
                ) {
                  held = {
                    type: "held",
                    reason: record.completion.reason,
                    ...(record.completion.heldBy === undefined
                      ? {}
                      : { heldBy: record.completion.heldBy }),
                  };
                }
                log(record);
              },
            },
            // The unit was chosen on this read, so the walk does not repeat it.
            read:
              probe === undefined
                ? undefined
                : { repair: step.name, completion: probe.completion },
            settled: undefined,
          }),
        catch: (cause: unknown) => cause,
      });
      if (walked.isErr()) {
        // Only a pending repair, or one a pending index waits for, is set
        // aside: no release needs the unit it leaves unfinished.
        const blocked =
          step.kind === "repair" ? pendingUnitBlockOf(walked.error) : undefined;
        if (blocked === undefined) {
          throw walked.error;
        }
        return { type: "ran", step, ...heldBack, outcome: blocked, proven };
      }
      const outcome =
        held !== undefined && walked.value.type === "complete"
          ? held
          : walked.value;
      return {
        type: "ran",
        step,
        ...(step.kind === "repair" ? heldBack : {}),
        outcome,
        ...(outcome.type !== "complete" && (await checkpoints.haveMoved())
          ? ({ checkpointMoved: true } as const)
          : {}),
        proven,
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

const processOnlineMigrations = async (
  pool: OnlineMigrationPool,
  mode: OnlineRepairMode,
  options: OnlineMigrationOptions,
  settlement: OnlineRepairOptions["settlement"],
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
    await connection.execute(WALK_STATEMENT_TIMEOUT_SQL);
    const settled =
      settlement === undefined
        ? undefined
        : {
            earlier: await readSettledRepairs(
              connection,
              options.log ?? writeOnlineRepairLog,
            ),
            now: new Set<string>(),
          };
    const outcome = await walkOnlineMigrations({
      connection,
      mode,
      options,
      read: undefined,
      settled,
    });
    // A deferred run still read these complete before it stopped.
    if (settled !== undefined && settled.now.size > 0) {
      await recordSettledRepairs(connection, settled.now);
    }
    return outcome;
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

/**
 * The finalized repairs a migrate run read complete, as a JSON list of their
 * names. It lives with the backfill checkpoints, so it outlasts the process,
 * and it only grows.
 */
export const SETTLED_REPAIRS_STATE = "online-repairs-settled";

/**
 * The record's one text form: the names of `merged` in byte order, as
 * Postgres prints a JSON array. Every write of the record goes through it.
 */
const SETTLED_REPAIRS_TEXT = `jsonb_agg(merged.name ORDER BY merged.name COLLATE "C")::text`;

const parseSettledRepairs = (cursor: unknown): string[] | undefined => {
  if (typeof cursor !== "string") {
    return undefined;
  }
  try {
    const names: unknown = JSON.parse(cursor);
    return Array.isArray(names) &&
      names.every((name) => typeof name === "string")
      ? names
      : undefined;
  } catch {
    return undefined;
  }
};

/** The recorded names; an unreadable record reads as empty, with a warning. */
const readSettledRepairs = async (
  connection: OnlineMigrationConnection,
  log: NonNullable<OnlineMigrationOptions["log"]>,
): Promise<ReadonlySet<string>> => {
  const row = (
    await connection.query(
      "SELECT cursor FROM public.database_backfill_states WHERE name = $1",
      [SETTLED_REPAIRS_STATE],
    )
  ).at(0);
  if (row === undefined) {
    return new Set();
  }
  const names = parseSettledRepairs(isRecord(row) ? row["cursor"] : undefined);
  if (names === undefined) {
    log({
      event: "migrate.online_repair_settled_record_unreadable",
      severity: "WARN",
    });
    return new Set();
  }
  return new Set(names);
};

/**
 * Adds `names` to the record. The union is taken under the row's lock, so a
 * run racing this one, an older bundle's included, never drops a name. A
 * stored value that is not a JSON list is replaced, and only string entries
 * carry over.
 *
 * Postgres writes the text on both paths, a first record included: were the
 * insert to keep the caller's encoding, a run that adds no name would rewrite
 * the same names in different text.
 */
const recordSettledRepairs = async (
  connection: OnlineMigrationConnection,
  names: ReadonlySet<string>,
): Promise<void> => {
  await connection.execute(
    `INSERT INTO public.database_backfill_states AS settled (name, cursor, batch)
     VALUES (
       $1,
       (SELECT ${SETTLED_REPAIRS_TEXT}
          FROM (SELECT DISTINCT jsonb_array_elements_text($2::text::jsonb) AS name) AS merged),
       $3::text::jsonb
     )
     ON CONFLICT (name) DO UPDATE
       SET cursor = CASE
             WHEN settled.cursor IS JSON ARRAY THEN (
               SELECT ${SETTLED_REPAIRS_TEXT}
                 FROM (
                   SELECT stored.value #>> '{}' AS name
                     FROM jsonb_array_elements(settled.cursor::jsonb) AS stored
                    WHERE jsonb_typeof(stored.value) = 'string'
                   UNION
                   SELECT jsonb_array_elements_text(excluded.cursor::jsonb)
                 ) AS merged
             )
             ELSE excluded.cursor
           END,
           updated_at = now()`,
    [
      SETTLED_REPAIRS_STATE,
      JSON.stringify([...names].toSorted()),
      JSON.stringify(initialBatchState(loadGateHealthConfig())),
    ],
  );
};

/** A repair's completion the caller already read under the online lock. */
type ReadRepairCompletion = {
  repair: string;
  completion: OnlineRepairCompletion;
};

/**
 * The migrator's record of settled repairs: those earlier runs read complete,
 * and those this run reads complete, to add to it. None outside the migrator.
 */
type SettledRepairs = {
  earlier: ReadonlySet<string>;
  now: Set<string>;
};

type WalkOnlineMigrationsOptions = {
  connection: OnlineMigrationConnection;
  mode: OnlineRepairMode;
  options: OnlineMigrationOptions;
  read: ReadRepairCompletion | undefined;
  settled: SettledRepairs | undefined;
};

/** Every online step in order, on a session that holds the online lock. */
const walkOnlineMigrations = async ({
  connection,
  mode,
  options,
  read,
  settled,
}: WalkOnlineMigrationsOptions): Promise<OnlineMigrationOutcome> => {
  const { requiredRepairs = REQUIRED_REPAIRS } = options;
  const walk = {
    connection,
    mode,
    observeRepair: options.observeRepair,
    log: options.log ?? writeOnlineRepairLog,
    read,
    settled,
  };
  // Repairs completed for an index are not read again in this walk.
  const completed = new Set<string>();
  const catalog = await walkOnlineCatalog({
    connection,
    mode,
    prepareIndex: async (index) => {
      const repair = requiredRepairs.get(index.name);
      return repair === undefined || completed.has(repair.name)
        ? COMPLETE
        : await completeRequiredRepair({ ...walk, index, repair, completed });
    },
  });
  if (catalog.type === "deferred") {
    return catalog;
  }
  return await processOnlineRepairAt({
    ...walk,
    repairs: options.repairs.filter(({ name }) => !completed.has(name)),
  });
};

// The walk's own statement budget: its batches set their own.
const WALK_STATEMENT_TIMEOUT_SQL = "SET statement_timeout = '0'";

/** What a repair's completion read before a walk settled. */
type RepairProbe =
  | { type: "read"; completion: OnlineRepairCompletion }
  | Extract<OnlineMigrationOutcome, { type: "deferred" }>;

/**
 * A repair's completion, read to decide whether to walk it. The read holds
 * the online lock and runs before the walk's online gate, so it first gets the
 * gate's own reading budget. A read past that budget is logged and settles
 * nothing; once the disk balance admits it, the completion is read once more
 * under the walk's budget, and that read decides. The busy window does not
 * hold that one read, only the walk after it; while the disk balance holds,
 * the repair defers like a held build.
 */
const finishTimedOutProbe = async ({
  connection,
  repair,
  gate,
  log,
  budgetMs,
}: {
  connection: OnlineMigrationConnection;
  repair: OnlineRepair;
  gate: OnlineIndexGateOptions;
  log: NonNullable<OnlineMigrationOptions["log"]>;
  budgetMs: number;
}): Promise<RepairProbe> => {
  log({
    event: "migrate.online_repair_probe_timed_out",
    repair: repair.name,
    budgetMs,
  });
  const admission = await readOnlineGateAdmission(gate);
  if (!admission.admitted) {
    return {
      type: "deferred",
      step: repair.name,
      attempt: ONLINE_DEFERRED_ATTEMPT.notStarted,
      retryAfterMs: admission.retryAfterMs,
      reason: "the disk balance holds a completion read past its budget",
    };
  }
  return {
    type: "read",
    completion: await readRepairCompletion(repair, connection),
  };
};

const probeRepair = async ({
  connection,
  repair,
  gate,
  log,
}: {
  connection: OnlineMigrationConnection;
  repair: OnlineRepair;
  gate: OnlineIndexGateOptions;
  log: NonNullable<OnlineMigrationOptions["log"]>;
}): Promise<RepairProbe> => {
  const budgetMs = loadGateHealthConfig().readTimeoutMs;
  const bounded = await readCompletionWithin(connection, repair, budgetMs);
  return bounded !== undefined
    ? { type: "read", completion: bounded }
    : await finishTimedOutProbe({ connection, repair, gate, log, budgetMs });
};

/**
 * A repair's completion under `budgetMs`, or undefined when the read runs
 * past it. The session goes back to the walk's budget either way. The walk's
 * session holds no transaction here: it runs outside one between steps, and a
 * read that opens one does so through `runRawTransaction`, which rolls it back
 * when the timeout throws. So a timed-out read leaves nothing to end.
 */
const readCompletionWithin = async (
  connection: OnlineMigrationConnection,
  repair: OnlineRepair,
  budgetMs: number,
): Promise<OnlineRepairCompletion | undefined> => {
  await connection.execute(`SET statement_timeout = '${String(budgetMs)}ms'`);
  try {
    const read = await Result.tryPromise({
      try: async () => await repair.readCompletion(connection),
      catch: (cause: unknown) => cause,
    });
    if (read.isOk()) {
      return read.value;
    }
    if (!isPgStatementTimeout(read.error)) {
      throw completionReadError(repair, read.error);
    }
    return undefined;
  } finally {
    await connection.execute(WALK_STATEMENT_TIMEOUT_SQL);
  }
};

/**
 * The regression a walk reads before repairing, if any: a finalized
 * migration-owned repair that an earlier migrate run read complete reads
 * incomplete from its rows. A durable `pending` checkpoint is a walk under
 * way, and a code-owned repair follows its source, which a deploy may widen.
 * Neither is a regression.
 */
const regressionOf = (
  repair: OnlineRepair,
  completion: OnlineRepairCompletion,
  settled: SettledRepairs | undefined,
): OnlineRepairLogRecord | undefined =>
  settled?.earlier.has(repair.name) !== true ||
  completion.type !== "incomplete" ||
  typeof repair.introducedBy !== "string" ||
  onlineStepLifecycle("repair", repair.name) !== ONLINE_LIFECYCLE.finalized
    ? undefined
    : {
        event: "migrate.online_repair_regressed",
        severity: "ERROR",
        repairs: [
          {
            name: repair.name,
            introducedBy: repair.introducedBy,
            reason: completion.reason,
          },
        ],
      };

/** Reports the catalog steps in order; validation never defers. */
const validateOnlineCatalog = async (
  connection: OnlineMigrationConnection,
  mode: OnlineValidateMode,
): Promise<void> => {
  const outcome = await walkOnlineCatalog({ connection, mode });
  if (outcome.type !== "complete") {
    panic("Online migration validation cannot defer");
  }
};

/**
 * The first repair in scope whose completion does not hold, with the probe
 * that read it, in the phase's order. A probe the online gate defers stops the
 * search there, and so does a repair that waits for a unit the caller skips:
 * it is answered as `waiting` unless one read within the gate's budget finds
 * it complete, because past that budget the read may need what is missing.
 * Each repair read complete on the way is added to `proven`.
 */
type PendingRepairReadResult =
  | { type: "walk"; step: PendingOnlineMigrationStep; probe: RepairProbe }
  | {
      type: "waiting";
      step: PendingOnlineMigrationStep;
      needs: PendingOnlineUnit;
    };

type FinalizedNeedResolution = {
  connection: OnlineMigrationConnection;
  needs: readonly OnlineRepair[];
  callerStep: PendingOnlineMigrationStep;
  registered: readonly OnlineRepair[];
  gate: OnlineIndexGateOptions;
  log: NonNullable<OnlineMigrationOptions["log"]>;
  proven: string[];
  alreadyProven: ReadonlySet<string>;
  skip: ReadonlySet<string>;
  skippedNeedOf: (
    step: PendingOnlineMigrationStep,
  ) => PendingOnlineUnit | undefined;
  visited: Set<string>;
  offset?: number;
};

const directFinalizedNeedsOf = (
  target: OnlineRepair,
  registered: readonly OnlineRepair[],
): readonly OnlineRepair[] =>
  neededRepairNames(target.needsRepairs).flatMap((name) => {
    if (onlineStepLifecycle("repair", name) !== ONLINE_LIFECYCLE.finalized) {
      return [];
    }
    const found =
      registered.find((candidate) => candidate.name === name) ??
      ONLINE_MIGRATION_REPAIRS.find((candidate) => candidate.name === name);
    return found === undefined ? [] : [found];
  });

/**
 * Checks finalized repairs that an unfinished pending repair needs, walking or
 * waiting on the earliest unfinished one first. An already-complete finalized
 * repair is recorded in `proven` and its own needs are not touched.
 */
const resolveFinalizedNeeds = async ({
  connection,
  needs,
  callerStep,
  registered,
  gate,
  log,
  proven,
  alreadyProven,
  skip,
  skippedNeedOf,
  visited,
  offset = 0,
}: FinalizedNeedResolution): Promise<PendingRepairReadResult | undefined> => {
  const need = needs.at(offset);
  if (need === undefined) {
    return undefined;
  }
  const rest = async () =>
    await resolveFinalizedNeeds({
      connection,
      needs,
      callerStep,
      registered,
      gate,
      log,
      proven,
      alreadyProven,
      skip,
      skippedNeedOf,
      visited,
      offset: offset + 1,
    });
  const needStep = repairStepOf(need);
  const needKey = pendingOnlineUnitKey(needStep);
  if (alreadyProven.has(needKey) || proven.includes(needKey)) {
    return await rest();
  }
  if (skip.has(needKey)) {
    return { type: "waiting", step: callerStep, needs: needStep };
  }
  if (visited.has(need.name)) {
    return await rest();
  }
  visited.add(need.name);
  const budgetMs = loadGateHealthConfig().readTimeoutMs;
  const bounded = await readCompletionWithin(connection, need, budgetMs);
  if (bounded?.type === "complete") {
    proven.push(needKey);
    return await rest();
  }
  const needSkipped = skippedNeedOf(needStep);
  if (needSkipped !== undefined) {
    return { type: "waiting", step: callerStep, needs: needSkipped };
  }
  const earlier = await resolveFinalizedNeeds({
    connection,
    needs: directFinalizedNeedsOf(need, registered),
    callerStep,
    registered,
    gate,
    log,
    proven,
    alreadyProven,
    skip,
    skippedNeedOf,
    visited,
  });
  if (earlier !== undefined) {
    return earlier;
  }
  const probe =
    bounded !== undefined
      ? ({ type: "read", completion: bounded } as const)
      : await finishTimedOutProbe({
          connection,
          repair: need,
          gate,
          log,
          budgetMs,
        });
  if (probe.type === "deferred" || probe.completion.type !== "complete") {
    return { type: "walk", step: needStep, probe };
  }
  proven.push(needKey);
  return await rest();
};

const readFirstPendingRepair = async ({
  connection,
  repairs,
  registered,
  inScope,
  gate,
  log,
  proven,
  alreadyProven,
  skip,
  skippedNeedOf,
  offset = 0,
}: {
  connection: OnlineMigrationConnection;
  repairs: readonly OnlineRepair[];
  registered: readonly OnlineRepair[];
  inScope: OnlineStepFilter;
  gate: OnlineIndexGateOptions;
  log: NonNullable<OnlineMigrationOptions["log"]>;
  proven: string[];
  alreadyProven: ReadonlySet<string>;
  skip: ReadonlySet<string>;
  skippedNeedOf: (
    step: PendingOnlineMigrationStep,
  ) => PendingOnlineUnit | undefined;
  offset?: number;
}): Promise<PendingRepairReadResult | undefined> => {
  const repair = repairs.at(offset);
  if (!repair) {
    return undefined;
  }
  if (inScope("repair", repair.name)) {
    const step = repairStepOf(repair);
    const needs = skippedNeedOf(step);
    const budgetMs = loadGateHealthConfig().readTimeoutMs;
    if (needs !== undefined) {
      const completion = await readCompletionWithin(
        connection,
        repair,
        budgetMs,
      );
      if (completion?.type !== "complete") {
        return { type: "waiting", step, needs };
      }
    } else if (
      neededRepairNames(repair.needsRepairs).some((name) => {
        const key = pendingOnlineUnitKey({ kind: "repair", name });
        return (
          onlineStepLifecycle("repair", name) === ONLINE_LIFECYCLE.finalized &&
          !alreadyProven.has(key) &&
          !proven.includes(key)
        );
      })
    ) {
      const bounded = await readCompletionWithin(connection, repair, budgetMs);
      if (bounded?.type !== "complete") {
        const finalized = await resolveFinalizedNeeds({
          connection,
          needs: directFinalizedNeedsOf(repair, registered),
          callerStep: step,
          registered,
          gate,
          log,
          proven,
          alreadyProven,
          skip,
          skippedNeedOf,
          visited: new Set([repair.name]),
        });
        if (finalized !== undefined) {
          return finalized;
        }
        const probe =
          bounded !== undefined
            ? ({ type: "read", completion: bounded } as const)
            : await finishTimedOutProbe({
                connection,
                repair,
                gate,
                log,
                budgetMs,
              });
        if (probe.type === "deferred" || probe.completion.type !== "complete") {
          return { type: "walk", step, probe };
        }
      }
    } else {
      const probe = await probeRepair({ connection, repair, gate, log });
      if (probe.type === "deferred" || probe.completion.type !== "complete") {
        return { type: "walk", step, probe };
      }
    }
    proven.push(pendingOnlineUnitKey({ kind: "repair", name: repair.name }));
  }
  return await readFirstPendingRepair({
    connection,
    repairs,
    registered,
    inScope,
    gate,
    log,
    proven,
    alreadyProven,
    skip,
    skippedNeedOf,
    offset: offset + 1,
  });
};

/** The index, cutover and retirement steps in order. */
const walkOnlineCatalog = async ({
  connection,
  mode,
  prepareIndex,
}: Omit<OnlineIndexWalkOptions, "offset">): Promise<OnlineMigrationOutcome> => {
  const indexes = await processOnlineIndexAt({
    connection,
    mode,
    prepareIndex,
  });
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
  return COMPLETE;
};

const writeOnlineRepairLog: NonNullable<OnlineMigrationOptions["log"]> = (
  record,
) => {
  process.stderr.write(`${JSON.stringify(record)}\n`);
};

type OnlineIndexWalkOptions = {
  connection: OnlineMigrationConnection;
  mode: OnlineMigrationMode;
  /** Completes what an index waits for; validation builds none. */
  prepareIndex?:
    ((index: OnlineIndex) => Promise<OnlineMigrationOutcome>) | undefined;
  offset?: number;
};

const processOnlineIndexAt = async ({
  connection,
  mode,
  prepareIndex,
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
      prepareIndex,
      offset: offset + 1,
    });
  }

  if (mode.operation === "repair") {
    const prepared = (await prepareIndex?.(index)) ?? COMPLETE;
    if (prepared.type === "deferred") {
      return prepared;
    }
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
          analyzes: mode.analyzes,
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
    prepareIndex,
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
          analyzes: mode.analyzes,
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
  mode: OnlineRepairMode;
  repairs: readonly OnlineRepair[];
  log: NonNullable<OnlineMigrationOptions["log"]>;
  observeRepair: OnlineMigrationOptions["observeRepair"];
  read: ReadRepairCompletion | undefined;
  settled: SettledRepairs | undefined;
  /** The repairs this walk left pending at their checkpoint. */
  held?: ReadonlySet<string>;
  offset?: number;
};

/**
 * Whether `repair` waits for a repair this walk left pending. A repair that
 * already reads complete within the gate's reading budget waits for nothing;
 * otherwise it names the held repair it waits for, so the walk logs it as
 * pending, adds it to `held`, and moves on to the repairs after it.
 */
const heldNeedOf = async ({
  connection,
  repair,
  held,
}: Pick<OnlineRepairWalkOptions, "connection"> & {
  repair: OnlineRepair;
  held: ReadonlySet<string>;
}): Promise<
  | { type: "none" }
  | { type: "complete" }
  | {
      type: "waiting";
      completion: Extract<OnlineRepairCompletion, { type: "pending" }>;
    }
> => {
  const needs = neededRepairNames(repair.needsRepairs).find((name) =>
    held.has(name),
  );
  if (needs === undefined) {
    return { type: "none" };
  }
  const completion = await readCompletionWithin(
    connection,
    repair,
    loadGateHealthConfig().readTimeoutMs,
  );
  if (completion?.type === "complete") {
    return { type: "complete" };
  }
  return {
    type: "waiting",
    completion: {
      type: "pending",
      reason: `it needs the repair ${needs}, which is held; a later run resumes both`,
      cursor: completion?.type === "pending" ? completion.cursor : null,
      holdUntil: completion?.type === "pending" ? completion.holdUntil : null,
      heldSince: completion?.type === "pending" ? completion.heldSince : null,
    },
  };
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
  read,
  settled,
  held = new Set(),
  offset = 0,
}: OnlineRepairWalkOptions): Promise<OnlineMigrationOutcome> => {
  const repair = repairs.at(offset);
  if (!repair) {
    return COMPLETE;
  }
  const next = async (nextHeld = held) =>
    await processOnlineRepairAt({
      connection,
      mode,
      repairs,
      log,
      observeRepair,
      read,
      settled,
      held: nextHeld,
      offset: offset + 1,
    });
  if (!mode.inScope("repair", repair.name)) {
    return await next();
  }
  const waits = await heldNeedOf({ connection, repair, held });
  if (waits.type === "waiting") {
    log({
      event: "online_repair_pending",
      repair: repair.name,
      completion: waits.completion,
    });
    return await next(new Set([...held, repair.name]));
  }

  const outcome = await processOnlineRepair({
    connection,
    mode,
    repair,
    log,
    observeRepair,
    read:
      waits.type === "complete"
        ? { repair: repair.name, completion: { type: "complete" } }
        : read,
    settled,
  });
  switch (outcome.type) {
    case "deferred":
      return outcome;
    case "pending":
      return await next(new Set([...held, repair.name]));
    case "complete":
      return await next();
    default:
      outcome satisfies never;
      return panic(`Online repair ${repair.name}: unexpected outcome`);
  }
};

type ProcessOnlineRepairOptions = Omit<
  OnlineRepairWalkOptions,
  "repairs" | "offset" | "held"
> & { repair: OnlineRepair };

/** Reads one repair's completion, and walks it when that does not hold. */
const processOnlineRepair = async ({
  connection,
  mode,
  repair,
  log,
  observeRepair,
  read,
  settled,
}: ProcessOnlineRepairOptions): Promise<
  | Exclude<OnlineRepairCompletion, { type: "incomplete" }>
  | Extract<OnlineMigrationOutcome, { type: "deferred" }>
> => {
  const probe =
    read?.repair === repair.name
      ? ({ type: "read", completion: read.completion } as const)
      : await probeRepair({ connection, repair, gate: mode.indexGate, log });
  if (probe.type === "deferred") {
    return probe;
  }
  const { completion } = probe;
  observeRepair?.({
    type: "checked",
    name: repair.name,
    completion: completion.type,
  });
  const regression = regressionOf(repair, completion, settled);
  if (regression !== undefined) {
    log(regression);
  }
  const result =
    completion.type === "complete"
      ? completion
      : await walkRepair({ connection, mode, repair, observeRepair });
  switch (result.type) {
    case "deferred":
      return result;
    case "pending":
      log({
        event: "online_repair_pending",
        repair: repair.name,
        completion: result,
      });
      break;
    case "complete":
      await repair.recordComplete?.(connection);
      // A pending repair is the drain's until a release finalizes it.
      if (
        onlineStepLifecycle("repair", repair.name) ===
        ONLINE_LIFECYCLE.finalized
      ) {
        settled?.now.add(repair.name);
      }
      break;
    default:
      result satisfies never;
      return panic(`Online repair ${repair.name}: unexpected completion`);
  }
  return result;
};

/** A repair an index waits for stopped until an operator resolves its rows. */
class RequiredRepairBlockedError extends TaggedError(
  "RequiredRepairBlockedError",
)<{ message: string; index: string; repair: string; cause: unknown }> {}

/**
 * Completes the repair an unbuilt index waits for, as the repair phase would.
 * A repair that stops short holds the index back: the phase defers there, and
 * the next run resumes the repair.
 */
const completeRequiredRepair = async ({
  index,
  repair,
  completed,
  ...walk
}: ProcessOnlineRepairOptions & {
  index: OnlineIndex;
  completed: Set<string>;
}): Promise<OnlineMigrationOutcome> => {
  const { connection, mode, log } = walk;
  const state = await readIndexState(connection, index);
  if (state.type === "present" && state.isValid && state.isReady) {
    return COMPLETE;
  }
  const withhold = (reason: string) => {
    log({
      event: "migrate.online_index_withheld",
      index: index.name,
      repair: repair.name,
      reason,
    });
  };
  const attempt = await Result.tryPromise({
    try: async () => await processOnlineRepair({ ...walk, repair }),
    catch: (cause: unknown) => cause,
  });
  if (attempt.isErr()) {
    withhold(
      "the repair failed; resolve what it reports, then run the migration again",
    );
    const blocked = pendingUnitBlockOf(attempt.error);
    if (blocked === undefined) {
      throw attempt.error;
    }
    // Thrown, not deferred: a run that resumes would meet the same rows.
    const row = blocked.blockingKey === null ? "" : `, ${blocked.blockingKey}`;
    throw new RequiredRepairBlockedError({
      message: `Online index ${index.name} is not built: the repair ${repair.name} it needs is blocked on ${blocked.tableName}${row}: ${blocked.reason}. Resolve that, then run the migration again`,
      index: index.name,
      repair: repair.name,
      cause: attempt.error,
    });
  }
  const result = attempt.value;
  switch (result.type) {
    case "complete":
      completed.add(repair.name);
      return COMPLETE;
    case "deferred":
      withhold("the repair is deferred; the migration resumes it");
      return result;
    case "pending":
      withhold(
        `the repair is held; the migration resumes it: ${result.reason}`,
      );
      return {
        type: "deferred",
        step: repair.name,
        attempt: ONLINE_DEFERRED_ATTEMPT.notStarted,
        retryAfterMs: (mode.indexGate.config ?? readOnlineIndexConfig())
          .retryMs,
        reason: result.reason,
      };
    default:
      result satisfies never;
      return panic(`Online repair ${repair.name}: unexpected completion`);
  }
};

/**
 * Walks a repair its completion read did not prove, and reads it again. A
 * walk the health verdict held, or whose lock wait ran out, resumes on a
 * later run when its rows are pending at a durable checkpoint, and needs no
 * resuming when they read complete; with neither, the stop is the failure.
 */
const walkRepair = async ({
  connection,
  mode,
  repair,
  observeRepair,
}: {
  connection: OnlineMigrationConnection;
  mode: OnlineRepairMode;
  repair: OnlineRepair;
  observeRepair: OnlineMigrationOptions["observeRepair"];
}): Promise<
  | Exclude<OnlineRepairCompletion, { type: "incomplete" }>
  | Extract<OnlineMigrationOutcome, { type: "deferred" }>
> => {
  const step = {
    event: "migrate.online_step_duration",
    kind: "repair",
    name: repair.name,
  } as const;
  // The postconditions run inside the timed work, so a repair they reject
  // is reported as failed, never as pending.
  return await timed({
    timing: mode.timing,
    work: async () => {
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
        // A held walk's pending rows name the signals that held it.
        if (
          after.type === "pending" &&
          attempt.error instanceof BackfillHeldError &&
          attempt.error.heldBy !== undefined
        ) {
          return { ...after, heldBy: attempt.error.heldBy };
        }
        if (after.type !== "incomplete") {
          return after;
        }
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
      // A deferred validation leaves its constraint NOT VALID, so the next
      // run reads the repair incomplete and calls it again.
      if (attempt.value.type === "deferred") {
        return attempt.value;
      }
      return assertRepairDeployable(
        repair,
        await readRepairCompletion(repair, connection),
      );
    },
    describe: ({ type }) => ({
      ...step,
      outcome: type === "complete" || type === "deferred" ? type : "pending",
    }),
    failure: { ...step, outcome: "failed" },
  });
};

const assertRepairDeployable = (
  { name }: OnlineRepair,
  completion: OnlineRepairCompletion,
): Exclude<OnlineRepairCompletion, { type: "incomplete" }> => {
  switch (completion.type) {
    case "complete":
    case "pending":
      return completion;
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
  repair: OnlineRepairMode,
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
  isSameIndexDefinition(index, {
    definitionBody: definitionBody(state.definition),
    isUnique: state.isUnique,
  });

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
  analyzes?: OnlineRepairMode["analyzes"];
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
    OnlineRepairMode,
    "indexGate" | "reserveObserver" | "timing" | "analyzes"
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
    if (
      analyzed.has(index.tableName) ||
      mode.analyzes?.(index.tableName) === false
    ) {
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
      return statisticsDeferralOf(outcome, index.tableName);
    }
  }
  return COMPLETE;
};

/** A stop that fell in a table's ANALYZE, charged to that ANALYZE alone. */
const statisticsDeferralOf = (
  deferral: Extract<OnlineMigrationOutcome, { type: "deferred" }>,
  tableName: string,
): OnlineMigrationOutcome =>
  deferral.attempt === ONLINE_DEFERRED_ATTEMPT.stopped
    ? {
        ...deferral,
        attempt: ONLINE_DEFERRED_ATTEMPT.statisticsStopped,
        tableName,
      }
    : deferral;

export const ensureOnlineIndexValid = async ({
  connection,
  index,
  gate,
  reserveObserver,
  analyzes = () => true,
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
  const build = { isDone: false };
  // An ANALYZE the caller set aside is not started again here; the index is
  // built without it, and whoever set it aside runs or names it.
  const finishBuild = async (session: GatedTableSession) => {
    build.isDone = true;
    if (analyzes(index.tableName)) {
      await analyzeExpressionIndexTable(session, index);
    }
  };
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
        await finishBuild(session);
        return;
      }
      if (!declaresOnlineBuild(index)) {
        panic(`Required migration index ${index.name} is missing`);
      }
      await session.run(createIndexConcurrently(index));
      await finishBuild(session);
    },
  });
  if (outcome.type === "complete") {
    await assertIndexReady(connection, index);
    return outcome;
  }
  // What was stopped after the build was its table's ANALYZE.
  return build.isDone
    ? statisticsDeferralOf(outcome, index.tableName)
    : outcome;
};

type CompleteIndexCutoverOptions = {
  connection: OnlineMigrationConnection;
  cutover: OnlineIndexCutover;
  gate: OnlineIndexGateOptions;
  reserveObserver: () => Promise<OnlineMigrationConnection>;
  analyzes?: OnlineRepairMode["analyzes"];
};

export const completeIndexCutover = async ({
  connection,
  cutover: { final, staged },
  gate: indexGate,
  reserveObserver,
  analyzes,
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
    analyzes,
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
