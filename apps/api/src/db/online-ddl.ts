/**
 * The online phase's table-locking statements and the one way to run them.
 *
 * The phase's session keeps a one-second `lock_timeout` for its fast catalog
 * work. A statement that waits for a table lock, or for every transaction on
 * a table (each `CONCURRENTLY` form), can wait longer than that on a busy
 * table, and failing it fails the migrate run. Every such statement is built
 * here as an opaque `LockTakingStatement`, which no raw `execute` accepts, and
 * runs only inside `runGatedTableWork`: under the index gate, with watched
 * waits beside writers or bounded lock requests for writer-blocking work.
 * A busy table defers the phase instead of failing it. The `confine-online-ddl`
 * lint rule keeps the SQL text of these statements out of every other database module. A database function
 * whose body runs such DDL is declared in `online-ddl-functions.ts` and called
 * only through `callDeclaredFunction`.
 */

import { panic, Result, TaggedError } from "better-result";

import { declareFingerprintFields } from "@stll/errors";

import { readOnlineIndexConfig } from "../env-online-index";
import type { RequiredMigrationIndex } from "../lib/db/required-migration-index";
import { isPgConstraintError, isPgError, PG_ERROR } from "../lib/pg-error";
import { isRecord } from "../lib/type-guards";
import {
  DEFAULT_LOCK_RETRY_CONFIG,
  DEFAULT_LOCK_RETRY_RUNTIME,
  runLockRetryLadder,
} from "./lock-retry-ladder";
import type { LockRetryConfig, LockRetryRuntime } from "./lock-retry-ladder";
import {
  createMigrationLockTelemetry,
  observeMigrationLockAttempt,
} from "./migration-lock-observation";
import {
  readConstraintPresence,
  readConstraintValidated,
} from "./online-constraint-completion";
import { readDdlFunctionDeclaration } from "./online-ddl-functions";
import type { OnlineDdlFunctionName } from "./online-ddl-functions";
import { createOnlineIndexGate } from "./online-index-gate";
import type { OnlineIndexGateOptions } from "./online-index-gate";
import { ONLINE_DEFERRED_ATTEMPT } from "./online-migration-connection";
import type {
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
  OnlineRepair,
  OnlineRepairNeeds,
} from "./online-migration-connection";

/** Module-private, so a statement is constructible and readable only here. */
const LOCK_TAKING: unique symbol = Symbol("stella.lockTakingStatement");

/**
 * A statement that takes a lock on `tableName` (or waits for every
 * transaction on it). It is not a string: `OnlineMigrationConnection.execute`
 * rejects it at compile time, and only a gated session's `run` executes it.
 */
export type LockTakingStatement = {
  readonly [LOCK_TAKING]: string;
  readonly tableName: string;
  /**
   * `beside_writers` takes SHARE UPDATE EXCLUSIVE or weaker and uses the
   * gate's watched wait. `blocks_writers` takes SHARE, SHARE ROW EXCLUSIVE,
   * EXCLUSIVE or ACCESS EXCLUSIVE and uses bounded lock requests with retries,
   * each attempt cancelled once it has run as long as the gate lets another
   * session hold a table it starts on (`longHolderMs`).
   * Keep this discriminator stable: execution budgets depend on this class.
   */
  readonly lockQueue: "beside_writers" | "blocks_writers";
  /**
   * `catalog_only` changes the catalog and reads no row, so one that runs out
   * of its lock budget loses no work. `may_read_rows` can lose a lock wait
   * after it began to read, and nothing PostgreSQL reports tells that apart.
   */
  readonly reach: "catalog_only" | "may_read_rows";
};

const POSTGRES_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const quoteIdentifier = (identifier: string): string => {
  if (!POSTGRES_IDENTIFIER.test(identifier)) {
    panic(`Invalid internal PostgreSQL identifier: ${identifier}`);
  }
  return `"${identifier}"`;
};

const quoteLiteral = (value: string): string =>
  `'${value.replaceAll("'", "''")}'`;

type LockTakingOptions = {
  tableName: string;
  text: string;
  lockQueue: LockTakingStatement["lockQueue"];
  reach?: LockTakingStatement["reach"] | undefined;
};

type DedicatedTimeout = "lock_timeout" | "statement_timeout";

const setDedicatedTimeout = async (
  connection: Pick<OnlineMigrationConnection, "execute">,
  setting: DedicatedTimeout,
  timeoutMs: number,
): Promise<void> => {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    panic(`${setting} must be a safe non-negative integer`);
  }
  await connection.execute(
    timeoutMs === 0
      ? `SET ${setting} = '0'`
      : `SET ${setting} = '${timeoutMs}ms'`,
  );
};

const lockTaking = ({
  tableName,
  text,
  lockQueue,
  reach = "may_read_rows",
}: LockTakingOptions): LockTakingStatement => ({
  [LOCK_TAKING]: text,
  tableName,
  lockQueue,
  reach,
});

/** An index declared for the online phase, with its own build statement. */
export type OnlineIndexDeclaration = RequiredMigrationIndex & {
  /**
   * The declared build, read only by `createIndexConcurrently`. An index
   * without one belongs to a schema migration rather than the online phase.
   */
  createSql?: string;
};

type OnlineBuildDeclaration = OnlineIndexDeclaration & { createSql: string };

type IndexTarget = Pick<RequiredMigrationIndex, "name" | "tableName">;

/**
 * Whether the online phase may build the index. One without a declared build
 * belongs to a schema migration, so its absence is a broken deploy.
 */
export const declaresOnlineBuild = (
  index: OnlineIndexDeclaration,
): index is OnlineBuildDeclaration => index.createSql !== undefined;

const createSqlTarget =
  /^CREATE (?:UNIQUE )?INDEX CONCURRENTLY "?([A-Za-z_][A-Za-z0-9_]*)"? ON public\."?([A-Za-z_][A-Za-z0-9_]*)"? /u;

export const createIndexConcurrently = ({
  createSql,
  name,
  tableName,
}: OnlineBuildDeclaration): LockTakingStatement => {
  // The gate watches the declared table, so the build must be on it.
  const match = createSqlTarget.exec(createSql);
  const builtName = match?.at(1);
  const builtTable = match?.at(2);
  if (builtName !== name || builtTable !== tableName) {
    panic(
      `Online index ${name}: its create SQL must build it concurrently on public.${tableName}`,
    );
  }
  return lockTaking({
    tableName,
    text: spliced(createSql),
    lockQueue: "beside_writers",
  });
};

export const dropIndexConcurrently = (
  { name, tableName }: IndexTarget,
  { ifExists }: { ifExists: boolean },
): LockTakingStatement =>
  lockTaking({
    tableName,
    text: `DROP INDEX CONCURRENTLY ${ifExists ? "IF EXISTS " : ""}public.${quoteIdentifier(name)}`,
    lockQueue: "beside_writers",
  });

export const reindexIndexConcurrently = ({
  name,
  tableName,
}: IndexTarget): LockTakingStatement =>
  lockTaking({
    tableName,
    text: `REINDEX INDEX CONCURRENTLY public.${quoteIdentifier(name)}`,
    lockQueue: "beside_writers",
  });

/**
 * Takes SHARE UPDATE EXCLUSIVE on the index: no writer waits on it, but
 * another statement holding the index does, so it is gated like the rest.
 */
export const renameIndex = ({
  from,
  to,
}: {
  from: IndexTarget;
  to: IndexTarget;
}): LockTakingStatement => {
  if (from.tableName !== to.tableName) {
    panic(`Index ${from.name} cannot be renamed onto another table`);
  }
  return lockTaking({
    tableName: from.tableName,
    text: `ALTER INDEX public.${quoteIdentifier(from.name)} RENAME TO ${quoteIdentifier(to.name)}`,
    lockQueue: "beside_writers",
  });
};

/** A NOT VALID CHECK or foreign key the online phase validates. */
export type OnlineConstraintValidation = {
  tableName: string;
  constraintName: string;
};

/** Takes SHARE UPDATE EXCLUSIVE, the same lock as a validation. */
export const analyzeTable = (tableName: string): LockTakingStatement =>
  lockTaking({
    tableName,
    text: `ANALYZE public.${quoteIdentifier(tableName)}`,
    lockQueue: "beside_writers",
  });

const BLOCK_TAG = "$online_ddl$";

/** SQL text spliced into a block: one expression or statement, nothing more. */
const spliced = (text: string): string => {
  if (text.includes(";") || text.includes(BLOCK_TAG)) {
    panic(`Online DDL text must be a single statement or expression: ${text}`);
  }
  return text;
};

/**
 * One transaction per attempt, so a statement list is atomic: a cancelled
 * or timed-out block leaves the table as it was.
 */
const accessExclusive = (
  tableName: string,
  statements: readonly string[],
  reach?: LockTakingStatement["reach"],
): LockTakingStatement =>
  lockTaking({
    tableName,
    reach,
    text: `DO ${BLOCK_TAG} BEGIN ${statements
      .map((statement) => `${spliced(statement)};`)
      .join(" ")} END ${BLOCK_TAG}`,
    lockQueue: "blocks_writers",
  });

/**
 * The tables of a foreign key whose forced row security would hide rows from
 * its validation: forced on the session user, who owns them and does not
 * bypass row security. Empty for a CHECK, which scans the heap directly.
 */
const READ_FORCED_ROW_SECURITY_SQL = `
  SELECT
    COALESCE(string_agg(DISTINCT forced.relname, ',' ORDER BY forced.relname), '') AS "forcedTables",
    COALESCE(bool_and(forced_namespace.nspname = 'public'), true) AS "public"
  FROM pg_catalog.pg_constraint constraint_state
  JOIN pg_catalog.pg_class table_relation
    ON table_relation.oid = constraint_state.conrelid
  JOIN pg_catalog.pg_namespace table_namespace
    ON table_namespace.oid = table_relation.relnamespace
  LEFT JOIN pg_catalog.pg_class forced
    ON constraint_state.contype = 'f'
    AND forced.oid IN (constraint_state.conrelid, constraint_state.confrelid)
    AND forced.relrowsecurity
    AND forced.relforcerowsecurity
    AND pg_catalog.pg_has_role(forced.relowner, 'USAGE')
    AND NOT (SELECT role.rolsuper OR role.rolbypassrls FROM pg_catalog.pg_roles role WHERE role.rolname = current_user)
  LEFT JOIN pg_catalog.pg_namespace forced_namespace
    ON forced_namespace.oid = forced.relnamespace
  WHERE table_namespace.nspname = 'public'
    AND table_relation.relname = $1
    AND constraint_state.conname = $2
  GROUP BY constraint_state.oid
`;

const readForcedRowSecurityTables = async (
  reader: Pick<OnlineMigrationConnection, "query">,
  { tableName, constraintName }: OnlineConstraintValidation,
): Promise<readonly string[]> => {
  const row = (
    await reader.query(READ_FORCED_ROW_SECURITY_SQL, [
      tableName,
      constraintName,
    ])
  ).at(0);
  if (row === undefined) {
    return panic(`Online validation: constraint ${constraintName} is missing`);
  }
  if (
    !isRecord(row) ||
    typeof row["forcedTables"] !== "string" ||
    typeof row["public"] !== "boolean"
  ) {
    return panic("Online validation: row security state has an invalid shape");
  }
  if (!row["public"]) {
    return panic(
      `Online validation: ${constraintName} reaches a forced table outside public`,
    );
  }
  return row["forcedTables"] === "" ? [] : row["forcedTables"].split(",");
};

/**
 * Validates a NOT VALID CHECK or foreign key; a no-op on one already valid.
 *
 * A CHECK, or a foreign key between tables without forced row security,
 * takes SHARE UPDATE EXCLUSIVE, so writers keep going while it scans, but it
 * queues behind an autovacuum or another maintenance statement on the table.
 *
 * PostgreSQL checks a foreign key whose tables the session user owns with one
 * join query run as that user, and FORCE ROW LEVEL SECURITY applies the
 * owner's policies to it: referencing rows the session cannot see go
 * unchecked, and referenced rows it cannot see read as missing. Such a
 * validation lifts FORCE on the forced table and restores it in the same
 * transaction, so the check reads every row while no other session ever
 * observes the lifted state, and no role gains a privilege or a policy. The
 * lift takes ACCESS EXCLUSIVE on that table for the scan, so the statement is
 * writer-blocking work gated on the forced table: a scan that outlasts the
 * writer-blocking hold budget is cancelled, its transaction rolls back with
 * FORCE in place, and the step defers.
 */
export const validateConstraint = async (
  reader: Pick<OnlineMigrationConnection, "query">,
  constraint: OnlineConstraintValidation,
): Promise<LockTakingStatement> => {
  const [forcedTable, ...otherForcedTables] = await readForcedRowSecurityTables(
    reader,
    constraint,
  );
  if (forcedTable === undefined) {
    return lockTaking({
      tableName: constraint.tableName,
      text: `ALTER TABLE public.${quoteIdentifier(constraint.tableName)} VALIDATE CONSTRAINT ${quoteIdentifier(constraint.constraintName)}`,
      lockQueue: "beside_writers",
    });
  }
  if (otherForcedTables.length > 0) {
    return panic(
      `Online validation of ${constraint.constraintName} would lift forced row security on two tables; the gate holds one`,
    );
  }
  return accessExclusive(forcedTable, [
    `ALTER TABLE public.${quoteIdentifier(forcedTable)} NO FORCE ROW LEVEL SECURITY`,
    `ALTER TABLE public.${quoteIdentifier(constraint.tableName)} VALIDATE CONSTRAINT ${quoteIdentifier(constraint.constraintName)}`,
    `ALTER TABLE public.${quoteIdentifier(forcedTable)} FORCE ROW LEVEL SECURITY`,
  ]);
};

/**
 * Adds a CHECK NOT VALID: new writes are held to it at once, stored rows
 * only when it is validated. The lock census reads this body.
 */
const addCheckNotValidText = ({
  tableName,
  constraintName,
  expression,
}: OnlineCheckConstraint): string =>
  `ALTER TABLE public.${quoteIdentifier(tableName)} ADD CONSTRAINT ${quoteIdentifier(constraintName)} CHECK (${spliced(expression)}) NOT VALID`;

/** A row-level security policy, with its expressions as rendered SQL. */
export type PolicyDefinition = {
  tableName: string;
  name: string;
  as: "permissive" | "restrictive";
  for: "all" | "select" | "insert" | "update" | "delete";
  role: string;
  using?: string;
  withCheck?: string;
};

const policyTarget = ({ tableName, name }: PolicyDefinition): string =>
  `${quoteIdentifier(name)} ON "public".${quoteIdentifier(tableName)}`;

const policyExpressions = ({ using, withCheck }: PolicyDefinition): string =>
  [
    using === undefined ? "" : ` USING (${spliced(using)})`,
    withCheck === undefined ? "" : ` WITH CHECK (${spliced(withCheck)})`,
  ].join("");

const createPolicyText = (policy: PolicyDefinition): string =>
  `CREATE POLICY ${policyTarget(policy)} AS ${policy.as.toUpperCase()} FOR ${policy.for.toUpperCase()} TO ${quoteIdentifier(policy.role)}${policyExpressions(policy)}`;

const dropPolicyText = (
  { tableName, name }: Pick<PolicyDefinition, "tableName" | "name">,
  { ifExists }: { ifExists: boolean },
): string =>
  `DROP POLICY ${ifExists ? "IF EXISTS " : ""}${quoteIdentifier(name)} ON "public".${quoteIdentifier(tableName)}`;

/** Policy DDL takes ACCESS EXCLUSIVE on its table. */
export const createPolicy = (policy: PolicyDefinition): LockTakingStatement =>
  accessExclusive(policy.tableName, [createPolicyText(policy)], "catalog_only");

/** Changes the expressions of an existing policy; its role stays. */
export const alterPolicy = (policy: PolicyDefinition): LockTakingStatement => {
  if (policy.using === undefined && policy.withCheck === undefined) {
    panic(`Policy ${policy.name} alteration changes no expression`);
  }
  return accessExclusive(
    policy.tableName,
    [`ALTER POLICY ${policyTarget(policy)}${policyExpressions(policy)}`],
    "catalog_only",
  );
};

export const dropPolicy = (
  policy: Pick<PolicyDefinition, "tableName" | "name">,
  options: { ifExists: boolean },
): LockTakingStatement =>
  accessExclusive(
    policy.tableName,
    [dropPolicyText(policy, options)],
    "catalog_only",
  );

/**
 * Drops the policy of that name, if any, and creates `policy`, in one
 * transaction: the table keeps its old policy or gets the new one, never
 * neither, whichever way the statement ends.
 */
export const replacePolicy = (policy: PolicyDefinition): LockTakingStatement =>
  accessExclusive(
    policy.tableName,
    [dropPolicyText(policy, { ifExists: true }), createPolicyText(policy)],
    "catalog_only",
  );

/** ENABLE or FORCE ROW LEVEL SECURITY, each an ACCESS EXCLUSIVE ALTER TABLE. */
export const setRowLevelSecurity = (
  tableName: string,
  mode: "enable" | "force",
): LockTakingStatement =>
  accessExclusive(
    tableName,
    [
      `ALTER TABLE "public".${quoteIdentifier(tableName)} ${mode.toUpperCase()} ROW LEVEL SECURITY`,
    ],
    "catalog_only",
  );

/**
 * A call to a function declared `online` in `DDL_FUNCTIONS`, gated on the
 * table it locks, under the same retry ladder as the policy statements: its
 * body's DDL is ACCESS EXCLUSIVE work the type cannot see.
 */
export const callDeclaredFunction = ({
  name,
  tableName,
}: {
  name: OnlineDdlFunctionName;
  tableName: string;
}): LockTakingStatement => {
  const declaration = readDdlFunctionDeclaration(name);
  if (!declaration.online) {
    return panic(
      `Function ${String(name)} is not callable from the online phase`,
    );
  }
  const { locks } = declaration;
  switch (locks.type) {
    case "table":
      if (locks.tableName !== tableName) {
        return panic(
          `Function ${String(name)} locks ${locks.tableName}, not ${tableName}`,
        );
      }
      return accessExclusive(tableName, [
        `PERFORM "public".${quoteIdentifier(name)}()`,
      ]);
    case "table-argument":
      quoteIdentifier(tableName);
      return accessExclusive(tableName, [
        `PERFORM "public".${quoteIdentifier(name)}(${quoteLiteral(tableName)})`,
      ]);
    default:
      locks satisfies never;
      return panic(`Function ${String(name)}: unexpected lock declaration`);
  }
};

/**
 * What gated work sees of its session: catalog and data reads, and the
 * statements it was gated for. No raw `execute`.
 */
export type GatedTableSession = {
  query: OnlineMigrationConnection["query"];
  run: (statement: LockTakingStatement) => Promise<void>;
};

/** Where gated work runs, and what the gate reports a deferral as. */
type GatedTableTarget = {
  tableName: string;
  /** The index or constraint a deferral names. */
  name: string;
  /**
   * The other tables the work locks (a referenced table, for a foreign key),
   * whose lock holders the gate waits out as it does the table's own.
   */
  alsoLocks?: readonly string[] | undefined;
};

type GatedTableWorkRequest = {
  target: GatedTableTarget;
  kind: "index_build" | "index_repair";
  work: (session: GatedTableSession) => Promise<void>;
};

type GatedTableWorkOptions = GatedTableWorkRequest & {
  connection: OnlineMigrationConnection;
  gate: OnlineIndexGateOptions;
  reserveObserver: () => Promise<OnlineMigrationConnection>;
  lockRetry?: { config: LockRetryConfig; runtime: LockRetryRuntime };
};

class OnlineLockRetryDeferred extends TaggedError("OnlineLockRetryDeferred")<{
  message: string;
  reason: "exhausted" | "budget_spent" | "hold_budget_spent";
  attempts: number;
  lockTimeoutMs: number;
  cause: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

type GatedTableSessionOptions = {
  connection: Pick<OnlineMigrationConnection, "execute" | "query">;
  target: GatedTableTarget;
  lockRetry: GatedTableWorkOptions["lockRetry"];
  /** How long one writer-blocking attempt may run, its lock wait included. */
  holdBudgetMs: number;
  onRetry: () => void;
  /** The ladder ran out of lock waits before any statement began its work. */
  onLockLostUnbegun: () => void;
};

const sessionOn = ({
  connection,
  target: { tableName },
  lockRetry,
  holdBudgetMs,
  onRetry,
  onLockLostUnbegun,
}: GatedTableSessionOptions): GatedTableSession => {
  let completed = 0;
  const run: GatedTableSession["run"] = async (statement) => {
    // The gate read the health of this table only.
    if (statement.tableName !== tableName) {
      panic(
        `Gated work on ${tableName} cannot lock ${statement.tableName}; gate each table on its own`,
      );
    }
    switch (statement.lockQueue) {
      case "beside_writers":
        await connection.execute(statement[LOCK_TAKING]);
        completed += 1;
        return undefined;
      case "blocks_writers": {
        const now = lockRetry?.runtime.now ?? DEFAULT_LOCK_RETRY_RUNTIME.now;
        // The ladder bounds the wait for the lock, not the work done while
        // holding it. statement_timeout restarts with every statement, so it
        // bounds each attempt, and a cancelled attempt rolls back whole.
        await setDedicatedTimeout(
          connection,
          "statement_timeout",
          holdBudgetMs,
        );
        const outcome = await (async () => {
          try {
            return await runLockRetryLadder({
              config: lockRetry?.config ?? DEFAULT_LOCK_RETRY_CONFIG,
              now,
              sleep:
                lockRetry?.runtime.sleep ?? DEFAULT_LOCK_RETRY_RUNTIME.sleep,
              random:
                lockRetry?.runtime.random ?? DEFAULT_LOCK_RETRY_RUNTIME.random,
              attempt: async (lockTimeoutMs, attempt) => {
                if (attempt > 1) {
                  onRetry();
                }
                await setDedicatedTimeout(
                  connection,
                  "lock_timeout",
                  lockTimeoutMs,
                );
                const startedAt = now();
                const executed = await Result.tryPromise({
                  try: async () => {
                    try {
                      await connection.execute(statement[LOCK_TAKING]);
                    } finally {
                      await setDedicatedTimeout(connection, "lock_timeout", 0);
                    }
                  },
                  catch: (cause) => cause,
                });
                if (executed.isOk()) {
                  return;
                }
                // A cancellation before the budget ran out came from
                // elsewhere (the gate's watchdog), whose owner reports it.
                if (
                  isPgError(executed.error, PG_ERROR.QUERY_CANCELED) &&
                  now() - startedAt >= holdBudgetMs
                ) {
                  throw new OnlineLockRetryDeferred({
                    message:
                      "Online writer-blocking statement ran past its hold budget",
                    reason: "hold_budget_spent",
                    attempts: attempt,
                    lockTimeoutMs,
                    cause: executed.error,
                  });
                }
                throw executed.error;
              },
            });
          } finally {
            await setDedicatedTimeout(connection, "statement_timeout", 0);
          }
        })();
        if (outcome.type === "stop") {
          if (statement.reach === "catalog_only" && completed === 0) {
            onLockLostUnbegun();
          }
          throw new OnlineLockRetryDeferred({
            message: "Online statement lock retry budget exhausted",
            reason: outcome.reason,
            attempts: outcome.attempts,
            lockTimeoutMs: outcome.lockTimeoutMs,
            cause: outcome.cause,
          });
        }
        completed += 1;
        return undefined;
      }
      default:
        statement.lockQueue satisfies never;
        return panic("Unexpected online DDL lock queue class");
    }
  };
  return {
    query: async (query, params) => await connection.query(query, params),
    run,
  };
};

const IN_BUSY_WINDOW = { inBusyWindow: true } as const;

/**
 * The one way the online phase runs a `LockTakingStatement`. A gate that
 * holds the work, or cancels it on its watchdog or on health, defers the
 * phase at `target`; work cancelled into an INVALID index is repaired, with
 * repair priority, by the next run.
 */
export const runGatedTableWork = async ({
  connection,
  gate,
  reserveObserver,
  target,
  kind,
  work,
  lockRetry,
}: GatedTableWorkOptions): Promise<OnlineMigrationOutcome> => {
  const observer = await reserveObserver();
  let statementRetries = 0;
  const onRetry = () => {
    statementRetries += 1;
  };
  let isLockLostUnbegun = false;
  try {
    const runtime = createOnlineIndexGate({
      ...gate,
      connection,
      observer,
      tableName: target.tableName,
      alsoLocks: target.alsoLocks,
      name: target.name,
      kind,
    });
    try {
      const backend = (
        await connection.query("SELECT pg_backend_pid() AS pid")
      ).at(0);
      const pid = isRecord(backend) ? backend["pid"] : null;
      if (typeof pid !== "number") {
        panic("Invalid migration backend pid response");
      }
      const outcome = await observeMigrationLockAttempt({
        observer,
        pid,
        phase: "online",
        step: target.name,
        table: target.tableName,
        telemetry: gate.lockTelemetry ?? createMigrationLockTelemetry(),
        cancelWork: connection.terminate,
        additionalRetries: () => statementRetries,
        work: async () => {
          const attempt = await Result.tryPromise({
            try: async () =>
              await runtime.attempt(async (guardedConnection) => {
                await work(
                  sessionOn({
                    connection: guardedConnection,
                    target,
                    lockRetry,
                    holdBudgetMs: runtime.writerHoldBudgetMs,
                    onRetry,
                    onLockLostUnbegun: () => {
                      isLockLostUnbegun = true;
                    },
                  }),
                );
              }),
            catch: (cause) => cause,
          });
          if (attempt.isOk()) {
            // The gate reports any lost lock wait as work to retry.
            return attempt.value === "retry" && isLockLostUnbegun
              ? "wait"
              : attempt.value;
          }
          if (attempt.error instanceof OnlineLockRetryDeferred) {
            return "retry";
          }
          throw attempt.error;
        },
        outcome: (result) => (result === "done" ? "done" : "deferred"),
      });

      switch (outcome) {
        case "done":
          return { type: "complete" };
        // Waiting here would hold the migrate run for as long as the database
        // stays unhealthy; the next run re-reads the ledger first.
        case "retry":
          return {
            type: "deferred",
            step: target.name,
            attempt: ONLINE_DEFERRED_ATTEMPT.stopped,
            retryAfterMs: runtime.retryAfterMs,
          };
        case "wait":
        case "busy_window":
          return {
            type: "deferred",
            step: target.name,
            attempt: ONLINE_DEFERRED_ATTEMPT.notStarted,
            retryAfterMs: runtime.retryAfterMs,
            ...(outcome === "busy_window" ? IN_BUSY_WINDOW : {}),
          };
        default:
          outcome satisfies never;
          return panic(`Online step ${target.name}: unexpected gate outcome`);
      }
    } finally {
      await runtime.close();
    }
  } finally {
    await observer.release();
  }
};

/** Gated table work as an online repair receives it. */
export type OnlineTableGate = {
  run: (request: GatedTableWorkRequest) => Promise<OnlineMigrationOutcome>;
};

export const createOnlineTableGate = ({
  connection,
  gate,
  reserveObserver,
}: Pick<
  GatedTableWorkOptions,
  "connection" | "gate" | "reserveObserver"
>): OnlineTableGate => ({
  run: async (request) =>
    await runGatedTableWork({ ...request, connection, gate, reserveObserver }),
});

/**
 * Runs the work at once on `connection`, with no gate and no deferral. For
 * tests of a repair's data work on a database that has no second session or
 * health source; `confine-online-ddl` rejects it anywhere else.
 */
export const createUngatedTableGateForTests = (
  connection: Pick<OnlineMigrationConnection, "execute" | "query">,
  lockRetry?: GatedTableWorkOptions["lockRetry"],
): OnlineTableGate => ({
  run: async ({ target, work }) => {
    await work(
      sessionOn({
        connection,
        target,
        lockRetry,
        holdBudgetMs: readOnlineIndexConfig().longHolderMs,
        onRetry: () => undefined,
        onLockLostUnbegun: () => undefined,
      }),
    );
    return { type: "complete" };
  },
});

/**
 * A validation that found existing rows breaking its constraint. The
 * constraint stays NOT VALID and still checks new writes; the rows are data
 * an operator corrects, never something the online phase deletes.
 */
export class OnlineConstraintViolatedError extends TaggedError(
  "OnlineConstraintViolatedError",
)<{
  message: string;
  tableName: string;
  constraintName: string;
  /**
   * The first referencing key PostgreSQL found without its referenced row,
   * as it reports it (`Key (columns)=(values) is not present in table ...`);
   * null for a CHECK, whose report carries the whole row.
   */
  blockingKey: string | null;
  cause: unknown;
}> {}

const MISSING_REFERENCE_DETAIL =
  /^Key \(.+\)=\(.+\) is not present in table ".+"\.$/u;

/** The missing-reference detail on `error` or a cause beneath it. */
const missingReferenceDetail = (error: unknown, depth = 0): string | null => {
  if (!isRecord(error) || depth > 8) {
    return null;
  }
  const detail = error["detail"];
  return typeof detail === "string" && MISSING_REFERENCE_DETAIL.test(detail)
    ? detail
    : missingReferenceDetail(error["cause"], depth + 1);
};

type ValidateOnlineConstraintsOptions = {
  connection: OnlineMigrationConnection;
  tables: OnlineTableGate;
  constraints: readonly OnlineConstraintValidation[];
  offset?: number;
};

/**
 * Validates each constraint the catalog still reports NOT VALID, in order,
 * each through the gate on the table its statement locks (the forced table,
 * for a foreign key that lifts forced row security). A validated constraint
 * costs one catalog read, so a held gate never defers a repair over a
 * validation already done, and a deferred one leaves the rest for the next
 * run.
 */
export const validateOnlineConstraints = async ({
  connection,
  tables,
  constraints,
  offset = 0,
}: ValidateOnlineConstraintsOptions): Promise<OnlineMigrationOutcome> => {
  const constraint = constraints.at(offset);
  if (!constraint) {
    return { type: "complete" };
  }
  if (
    !(await readConstraintValidated({
      connection,
      ...constraint,
      reader: "Online constraint validation",
    }))
  ) {
    const statement = await validateConstraint(connection, constraint);
    const validated = await Result.tryPromise({
      try: async () =>
        await tables.run({
          target: {
            tableName: statement.tableName,
            name: constraint.constraintName,
          },
          kind: "index_build",
          work: async (session) => {
            await session.run(statement);
          },
        }),
      catch: (cause) => cause,
    });
    if (validated.isErr()) {
      if (
        [PG_ERROR.FOREIGN_KEY_VIOLATION, PG_ERROR.CHECK_VIOLATION].some(
          (code) =>
            isPgConstraintError(
              validated.error,
              code,
              constraint.constraintName,
            ),
        )
      ) {
        throw new OnlineConstraintViolatedError({
          message: `${constraint.constraintName} on ${constraint.tableName} has existing rows that break it; correct those rows, and the next online phase validates it`,
          tableName: constraint.tableName,
          constraintName: constraint.constraintName,
          blockingKey: isPgError(
            validated.error,
            PG_ERROR.FOREIGN_KEY_VIOLATION,
          )
            ? missingReferenceDetail(validated.error)
            : null,
          cause: validated.error,
        });
      }
      throw validated.error;
    }
    if (validated.value.type === "deferred") {
      return validated.value;
    }
  }
  return await validateOnlineConstraints({
    connection,
    tables,
    constraints,
    offset: offset + 1,
  });
};

/**
 * A reference that carries the organization: `(column, organization_id)` on
 * `tableName` to `(id, organization_id)` on the table of `index`, an online
 * unique index the indexes phase builds before any repair runs, so a row can
 * never point at another organization's row.
 */
export type TenantKey = {
  tableName: string;
  index: Pick<OnlineIndexDeclaration, "name" | "tableName" | "definitionBody">;
  /** Attaches `index` as the UNIQUE constraint of its own name first. */
  attachUnique: boolean;
  foreignKey: {
    name: string;
    column: string;
    onDelete: "no_action" | "cascade";
  };
  /** The single-column reference on `column` the installation replaces. */
  replaces?: string | undefined;
  /**
   * What a blocked key (a missing or stale index, a same-named constraint of
   * another identity) does to a read. `refuse` panics, refusing startup, for
   * a finalized key whose release reads the constraints; `report` returns the
   * typed state, for a pending key no release reads yet.
   */
  whenBlocked: "refuse" | "report";
};

/**
 * The key's catalog identity: the index as declared and ready, each
 * constraint by name and whether it is exactly the declared one, and whether
 * the replaced reference is still there. A missing table reads as absent.
 */
const tenantKeyStateSql = ({
  tableName,
  index,
  foreignKey,
  replaces,
}: TenantKey): string => `
WITH target AS (
  SELECT to_regclass(${quoteLiteral(`public.${quoteIdentifier(tableName)}`)}) AS table_id,
    to_regclass(${quoteLiteral(`public.${quoteIdentifier(index.tableName)}`)}) AS referenced_id,
    to_regclass(${quoteLiteral(`public.${quoteIdentifier(index.name)}`)}) AS index_id
), key_columns AS (
  SELECT
    ARRAY[(SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid=t.referenced_id AND attname='id' AND NOT attisdropped),
      (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid=t.referenced_id AND attname='organization_id' AND NOT attisdropped)]::smallint[] AS referenced_columns,
    ARRAY[(SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid=t.table_id AND attname=${quoteLiteral(foreignKey.column)} AND NOT attisdropped),
      (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid=t.table_id AND attname='organization_id' AND NOT attisdropped)]::smallint[] AS source_columns
  FROM target t
)
SELECT
  t.table_id IS NOT NULL AND t.referenced_id IS NOT NULL AS "tablesPresent",
  EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indexrelid=t.index_id AND i.indrelid=t.referenced_id
    AND i.indisunique AND i.indisvalid AND i.indisready AND i.indimmediate
    AND pg_catalog.pg_get_indexdef(i.indexrelid)=${quoteLiteral(`CREATE UNIQUE INDEX ${index.name} ${index.definitionBody}`)}) AS "indexReady",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid=t.referenced_id AND c.conname=${quoteLiteral(index.name)}) AS "uniquePresent",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid=t.referenced_id AND c.conname=${quoteLiteral(index.name)}
    AND c.contype='u' AND c.conindid=t.index_id AND c.conkey=k.referenced_columns AND NOT c.condeferrable AND NOT c.condeferred) AS "uniqueReady",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid=t.table_id AND c.conname=${quoteLiteral(foreignKey.name)}) AS "foreignPresent",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid=t.table_id AND c.conname=${quoteLiteral(foreignKey.name)}
    AND c.contype='f' AND c.confrelid=t.referenced_id AND c.conindid=t.index_id
    AND c.conkey=k.source_columns AND c.confkey=k.referenced_columns
    AND c.confupdtype='a' AND c.confdeltype=${quoteLiteral(foreignKey.onDelete === "cascade" ? "c" : "a")} AND c.confmatchtype='s'
    AND NOT c.condeferrable AND NOT c.condeferred) AS "foreignReady",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid=t.table_id AND c.conname=${quoteLiteral(foreignKey.name)}
    AND c.convalidated) AS "foreignValidated",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid=t.table_id AND c.conname=${quoteLiteral(replaces ?? "")}) AS "legacyPresent"
FROM target t, key_columns k`;

const TENANT_KEY_STATE_FIELDS = [
  "tablesPresent",
  "indexReady",
  "uniquePresent",
  "uniqueReady",
  "foreignPresent",
  "foreignReady",
  "foreignValidated",
  "legacyPresent",
] as const;

/**
 * Where a key stands. `blocked` is a state only an operator resolves (a
 * missing table, an index that is not the declared one or not ready, a
 * same-named constraint of another identity); it is reported, never panicked
 * on, so startup, which only reads it, always boots.
 */
export type TenantKeyState =
  | { type: "blocked"; reason: string }
  | { type: "missing" }
  | { type: "installed"; validated: boolean };

/** Catalog identity, not a matching name, proves the installation. */
export const readTenantKeyState = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  key: TenantKey,
): Promise<TenantKeyState> => {
  const state = await readTenantKeyCatalog(connection, key);
  if (state.type === "blocked" && key.whenBlocked === "refuse") {
    return panic(state.reason);
  }
  return state;
};

const readTenantKeyCatalog = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  key: TenantKey,
): Promise<TenantKeyState> => {
  const name = key.foreignKey.name;
  const row = (await connection.query(tenantKeyStateSql(key))).at(0);
  if (
    !isRecord(row) ||
    TENANT_KEY_STATE_FIELDS.some((field) => typeof row[field] !== "boolean")
  ) {
    return { type: "blocked", reason: `${name}: catalog state is unreadable` };
  }
  if (row["tablesPresent"] !== true) {
    return {
      type: "blocked",
      reason: `${name}: table ${key.tableName} or ${key.index.tableName} is missing`,
    };
  }
  if (row["indexReady"] !== true) {
    return {
      type: "blocked",
      reason: `${name}: index ${key.index.name} is missing, stale or not ready; the indexes phase builds it first`,
    };
  }
  if (
    (row["uniquePresent"] === true && row["uniqueReady"] !== true) ||
    (row["foreignPresent"] === true && row["foreignReady"] !== true)
  ) {
    return {
      type: "blocked",
      reason: `${name}: a constraint of its name exists with another identity; replacing it is an operator's decision`,
    };
  }
  return row["foreignReady"] === true &&
    (!key.attachUnique || row["uniqueReady"] === true) &&
    row["legacyPresent"] !== true
    ? { type: "installed", validated: row["foreignValidated"] === true }
    : { type: "missing" };
};

const tenantKeyUniqueAttachment = ({
  index,
  attachUnique,
}: TenantKey): string =>
  attachUnique
    ? `
  IF NOT state."uniqueReady" THEN
    ALTER TABLE public.${quoteIdentifier(index.tableName)} ADD CONSTRAINT ${quoteIdentifier(index.name)} UNIQUE USING INDEX ${quoteIdentifier(index.name)};
  END IF;`
    : "";

const tenantKeyLegacyDrop = ({ tableName, replaces }: TenantKey): string =>
  replaces === undefined
    ? ""
    : `
  IF state."legacyPresent" THEN
    ALTER TABLE public.${quoteIdentifier(tableName)} DROP CONSTRAINT ${quoteIdentifier(replaces)};
  END IF;`;

/**
 * One atomic, catalog-only installation: the unique constraint, the drop of
 * the replaced reference and the new reference NOT VALID, each only if
 * missing, with the state read again inside the block. Each statement locks
 * the referencing table first and then the referenced one, the order a
 * count's writer takes them in (`INSERT INTO library_usage_items ... SELECT
 * FROM agent_skills` locks its target before the tables it reads). The drop
 * runs before the addition, so the block takes ACCESS EXCLUSIVE on each table
 * at its first lock there and never upgrades a lock a writer can queue behind.
 */
const tenantKeyInstallation = (key: TenantKey): LockTakingStatement =>
  lockTaking({
    tableName: key.tableName,
    lockQueue: "blocks_writers",
    reach: "catalog_only",
    text: `DO $tenant_key$
DECLARE state record;
BEGIN
  SELECT * INTO state FROM (${tenantKeyStateSql(key)}) identity_state;
  IF NOT state."tablesPresent" OR NOT state."indexReady" THEN
    RAISE EXCEPTION 'Tenant key index is missing, stale or not ready';
  END IF;
  IF (state."uniquePresent" AND NOT state."uniqueReady") OR (state."foreignPresent" AND NOT state."foreignReady") THEN
    RAISE EXCEPTION 'Tenant key constraints have an unexpected identity';
  END IF;${tenantKeyUniqueAttachment(key)}${tenantKeyLegacyDrop(key)}
  IF NOT state."foreignPresent" THEN
    ALTER TABLE public.${quoteIdentifier(key.tableName)} ADD CONSTRAINT ${quoteIdentifier(key.foreignKey.name)}
      FOREIGN KEY (${quoteIdentifier(key.foreignKey.column)}, organization_id) REFERENCES public.${quoteIdentifier(key.index.tableName)} (id, organization_id)${key.foreignKey.onDelete === "cascade" ? " ON DELETE CASCADE" : ""} NOT VALID;
  END IF;
END $tenant_key$`,
  });

/**
 * A key the repair cannot install: nothing changed, and the message names
 * what an operator resolves first.
 */
export class TenantKeyBlockedError extends TaggedError(
  "TenantKeyBlockedError",
)<{
  message: string;
  tableName: string;
  constraintName: string;
}> {}

/** A CHECK the online phase installs itself, after the rows it binds are repaired. */
export type OnlineCheckConstraint = OnlineConstraintValidation & {
  /** The CHECK's expression, exactly as the schema declares it. */
  expression: string;
};

/**
 * Installs the CHECK as NOT VALID unless it exists, so new writes are held to
 * it at once while existing rows wait for the validation. ADD CONSTRAINT takes
 * ACCESS EXCLUSIVE, which queues every reader behind a waiting request, so it
 * runs through the gate's writer-blocking ladder: each attempt waits at most
 * the ladder's lock timeout (2 s at its longest), and an exhausted ladder
 * defers the step to the next pass rather than waiting on.
 */
export const ensureCheckConstraintNotValid = async ({
  connection,
  tables,
  constraint,
  step,
}: {
  connection: Pick<OnlineMigrationConnection, "query">;
  tables: OnlineTableGate;
  constraint: OnlineCheckConstraint;
  step: string;
}): Promise<OnlineMigrationOutcome> => {
  const presence = await readConstraintPresence({
    connection,
    constraintName: constraint.constraintName,
    tableName: constraint.tableName,
    reader: step,
  });
  if (presence !== "absent") {
    return { type: "complete" };
  }
  return await tables.run({
    target: { tableName: constraint.tableName, name: step },
    kind: "index_repair",
    work: async (session) => {
      await session.run(
        lockTaking({
          tableName: constraint.tableName,
          lockQueue: "blocks_writers",
          reach: "catalog_only",
          text: addCheckNotValidText(constraint),
        }),
      );
    },
  });
};

/**
 * Installs the key unless it is installed, through the gate on every table
 * the installation locks; a gate that holds the work defers at `step`. A
 * blocked key stops the repair with a `TenantKeyBlockedError` and changes
 * nothing.
 */
export const ensureTenantKey = async ({
  connection,
  tables,
  key,
  step,
}: {
  connection: Pick<OnlineMigrationConnection, "query">;
  tables: OnlineTableGate;
  key: TenantKey;
  step: string;
}): Promise<OnlineMigrationOutcome> => {
  const state = await readTenantKeyState(connection, key);
  switch (state.type) {
    case "installed":
      return { type: "complete" };
    case "blocked":
      throw new TenantKeyBlockedError({
        message: state.reason,
        tableName: key.tableName,
        constraintName: key.foreignKey.name,
      });
    case "missing":
      return await tables.run({
        target: {
          tableName: key.tableName,
          name: step,
          alsoLocks:
            key.tableName === key.index.tableName ? [] : [key.index.tableName],
        },
        kind: "index_repair",
        work: async (session) => {
          await session.run(tenantKeyInstallation(key));
        },
      });
    default:
      state satisfies never;
      return panic("Unexpected tenant key state");
  }
};

export const organizationKeyRepair = (
  key: TenantKey,
  introducedBy: string,
  needsRepairs?: OnlineRepairNeeds,
): OnlineRepair => ({
  name: key.foreignKey.name,
  introducedBy,
  needsIndexes: [key.index.name],
  ...(needsRepairs === undefined ? {} : { needsRepairs }),
  readCompletion: async (connection) => {
    const state = await readTenantKeyState(connection, key);
    switch (state.type) {
      case "blocked":
        return { type: "incomplete", reason: state.reason };
      case "missing":
        return {
          type: "incomplete",
          reason: `${key.foreignKey.name} has not replaced ${key.replaces ?? "its single-column reference"}`,
        };
      case "installed":
        return state.validated
          ? { type: "complete" }
          : {
              type: "incomplete",
              reason: `${key.foreignKey.name} is not validated`,
            };
      default:
        state satisfies never;
        return panic(`${key.foreignKey.name}: unexpected key state`);
    }
  },
  repair: async (connection, tables) => {
    const installed = await ensureTenantKey({
      connection,
      tables,
      key,
      step: key.foreignKey.name,
    });
    if (installed.type === "deferred") {
      return installed;
    }
    return await validateOnlineConstraints({
      connection,
      tables,
      constraints: [
        { tableName: key.tableName, constraintName: key.foreignKey.name },
      ],
    });
  },
});
