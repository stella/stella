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
import type { RequiredMigrationIndex } from "../lib/db/migration-history";
import { isPgError, PG_ERROR } from "../lib/pg-error";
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
import { readConstraintValidated } from "./online-constraint-completion";
import { readDdlFunctionDeclaration } from "./online-ddl-functions";
import type { OnlineDdlFunctionName } from "./online-ddl-functions";
import { createOnlineIndexGate } from "./online-index-gate";
import type { OnlineIndexGateOptions } from "./online-index-gate";
import type {
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
} from "./online-migration-connection";
import { INVOICE_TENANT_UNIQUE_INDEX } from "./online-unique-indexes";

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
};

type DedicatedTimeout = "lock_timeout" | "statement_timeout";

const setDedicatedTimeout = async (
  connection: Pick<OnlineMigrationConnection, "execute">,
  setting: DedicatedTimeout,
  timeoutMs: number,
): Promise<void> => {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    return panic(`${setting} must be a safe non-negative integer`);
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
}: LockTakingOptions): LockTakingStatement => ({
  [LOCK_TAKING]: text,
  tableName,
  lockQueue,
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

const INVOICE_TENANT_KEY_STATE_SQL = `
WITH target AS (
  SELECT 'public.invoices'::regclass AS table_id,
    to_regclass('public.invoices_id_org_unique') AS index_id,
    ARRAY[(SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid='public.invoices'::regclass AND attname='id'),
      (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid='public.invoices'::regclass AND attname='organization_id')]::smallint[] AS referenced_columns,
    ARRAY[(SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid='public.invoices'::regclass AND attname='original_invoice_id'),
      (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid='public.invoices'::regclass AND attname='organization_id')]::smallint[] AS source_columns
)
SELECT
  EXISTS (SELECT 1 FROM pg_catalog.pg_index i, target t WHERE i.indexrelid=t.index_id AND i.indrelid=t.table_id
    AND i.indisunique AND i.indisvalid AND i.indisready AND i.indimmediate
    AND pg_get_indexdef(i.indexrelid)=${quoteLiteral(`CREATE UNIQUE INDEX ${INVOICE_TENANT_UNIQUE_INDEX.name} ${INVOICE_TENANT_UNIQUE_INDEX.definitionBody}`)}) AS "indexReady",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c, target t WHERE c.conrelid=t.table_id AND c.conname='invoices_id_org_unique') AS "uniquePresent",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c, target t WHERE c.conrelid=t.table_id AND c.conname='invoices_id_org_unique'
    AND c.contype='u' AND c.conindid=t.index_id AND c.conkey=t.referenced_columns AND NOT c.condeferrable AND NOT c.condeferred) AS "uniqueReady",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c, target t WHERE c.conrelid=t.table_id AND c.conname='invoices_original_organization_fk') AS "foreignPresent",
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c, target t WHERE c.conrelid=t.table_id AND c.conname='invoices_original_organization_fk'
    AND c.contype='f' AND c.confrelid=t.table_id AND c.conindid=t.index_id
    AND c.conkey=t.source_columns AND c.confkey=t.referenced_columns
    AND c.confupdtype='a' AND c.confdeltype='a' AND c.confmatchtype='s'
    AND NOT c.condeferrable AND NOT c.condeferred) AS "foreignReady"
FROM target`;

/** Catalog identity, not a matching name, proves the online installation. */
export const readInvoiceTenantKeyInstalled = async (
  connection: Pick<OnlineMigrationConnection, "query">,
): Promise<boolean> => {
  const row = (await connection.query(INVOICE_TENANT_KEY_STATE_SQL)).at(0);
  if (
    !isRecord(row) ||
    typeof row["indexReady"] !== "boolean" ||
    typeof row["uniquePresent"] !== "boolean" ||
    typeof row["uniqueReady"] !== "boolean" ||
    typeof row["foreignPresent"] !== "boolean" ||
    typeof row["foreignReady"] !== "boolean"
  ) {
    return panic("Invoice tenant key catalog state has an invalid shape");
  }
  if (!row["indexReady"]) {
    return panic("Invoice tenant key index is missing, stale or not ready");
  }
  if (
    (row["uniquePresent"] && !row["uniqueReady"]) ||
    (row["foreignPresent"] && !row["foreignReady"])
  ) {
    return panic("Invoice tenant constraints have an unexpected identity");
  }
  return row["uniqueReady"] && row["foreignReady"];
};

/** One atomic catalog-only installation, gated as writer-blocking work. */
export const installInvoiceTenantKey = (): LockTakingStatement =>
  lockTaking({
    tableName: INVOICE_TENANT_UNIQUE_INDEX.tableName,
    lockQueue: "blocks_writers",
    text: `DO $invoice_tenant_key$
DECLARE state record;
BEGIN
  SELECT * INTO state FROM (${INVOICE_TENANT_KEY_STATE_SQL}) identity_state;
  IF NOT state."indexReady" THEN
    RAISE EXCEPTION 'Invoice tenant key index is missing, stale or not ready';
  END IF;
  IF (state."uniquePresent" AND NOT state."uniqueReady") OR (state."foreignPresent" AND NOT state."foreignReady") THEN
    RAISE EXCEPTION 'Invoice tenant constraints have an unexpected identity';
  END IF;
  IF NOT state."uniqueReady" THEN
    ALTER TABLE public.invoices ADD CONSTRAINT invoices_id_org_unique UNIQUE USING INDEX invoices_id_org_unique;
  END IF;
  IF NOT state."foreignReady" THEN
    ALTER TABLE public.invoices ADD CONSTRAINT invoices_original_organization_fk
      FOREIGN KEY (original_invoice_id,organization_id) REFERENCES public.invoices(id,organization_id) NOT VALID;
  END IF;
END $invoice_tenant_key$`,
  });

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
): LockTakingStatement =>
  lockTaking({
    tableName,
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
  accessExclusive(policy.tableName, [createPolicyText(policy)]);

/** Changes the expressions of an existing policy; its role stays. */
export const alterPolicy = (policy: PolicyDefinition): LockTakingStatement => {
  if (policy.using === undefined && policy.withCheck === undefined) {
    panic(`Policy ${policy.name} alteration changes no expression`);
  }
  return accessExclusive(policy.tableName, [
    `ALTER POLICY ${policyTarget(policy)}${policyExpressions(policy)}`,
  ]);
};

export const dropPolicy = (
  policy: Pick<PolicyDefinition, "tableName" | "name">,
  options: { ifExists: boolean },
): LockTakingStatement =>
  accessExclusive(policy.tableName, [dropPolicyText(policy, options)]);

/**
 * Drops the policy of that name, if any, and creates `policy`, in one
 * transaction: the table keeps its old policy or gets the new one, never
 * neither, whichever way the statement ends.
 */
export const replacePolicy = (policy: PolicyDefinition): LockTakingStatement =>
  accessExclusive(policy.tableName, [
    dropPolicyText(policy, { ifExists: true }),
    createPolicyText(policy),
  ]);

/**
 * A reference that carries the organization: `(column, organization_id)` on
 * `tableName` to `(id, organization_id)` on `referencedTable`, ON DELETE
 * CASCADE, replacing the single-column reference `legacyConstraintName` on
 * the same column. The referenced table's `(id, organization_id)` key is an
 * online unique index the indexes phase builds first.
 */
export type OrganizationForeignKeyReplacement = {
  tableName: string;
  constraintName: string;
  column: string;
  referencedTable: string;
  legacyConstraintName: string;
};

/**
 * Adds the organization reference NOT VALID and drops the single-column one
 * in one transaction, so every moment has a reference that checks new writes
 * and cascades deletes; the existing rows are validated afterwards. Both
 * statements lock the referenced table too (SHARE ROW EXCLUSIVE to add,
 * ACCESS EXCLUSIVE to drop a reference's triggers) within the same bounded
 * lock request, and neither scans a row.
 */
export const replaceWithOrganizationForeignKey = ({
  tableName,
  constraintName,
  column,
  referencedTable,
  legacyConstraintName,
}: OrganizationForeignKeyReplacement): LockTakingStatement =>
  accessExclusive(tableName, [
    `ALTER TABLE public.${quoteIdentifier(tableName)} ADD CONSTRAINT ${quoteIdentifier(constraintName)} FOREIGN KEY (${quoteIdentifier(column)}, organization_id) REFERENCES public.${quoteIdentifier(referencedTable)} (id, organization_id) ON DELETE CASCADE NOT VALID`,
    `ALTER TABLE public.${quoteIdentifier(tableName)} DROP CONSTRAINT IF EXISTS ${quoteIdentifier(legacyConstraintName)}`,
  ]);

/** Drops a single-column reference whose organization reference exists. */
export const dropReplacedForeignKey = ({
  tableName,
  legacyConstraintName,
}: OrganizationForeignKeyReplacement): LockTakingStatement =>
  accessExclusive(tableName, [
    `ALTER TABLE public.${quoteIdentifier(tableName)} DROP CONSTRAINT IF EXISTS ${quoteIdentifier(legacyConstraintName)}`,
  ]);

/** ENABLE or FORCE ROW LEVEL SECURITY, each an ACCESS EXCLUSIVE ALTER TABLE. */
export const setRowLevelSecurity = (
  tableName: string,
  mode: "enable" | "force",
): LockTakingStatement =>
  accessExclusive(tableName, [
    `ALTER TABLE "public".${quoteIdentifier(tableName)} ${mode.toUpperCase()} ROW LEVEL SECURITY`,
  ]);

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
};

type GatedTableWorkRequest = {
  target: GatedTableTarget;
  kind: "index_build" | "index_repair";
  boundedMaintenance?: boolean | undefined;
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
};

const sessionOn = ({
  connection,
  target: { tableName },
  lockRetry,
  holdBudgetMs,
  onRetry,
}: GatedTableSessionOptions): GatedTableSession => ({
  query: async (query, params) => await connection.query(query, params),
  run: async (statement) => {
    // The gate read the health of this table only.
    if (statement.tableName !== tableName) {
      panic(
        `Gated work on ${tableName} cannot lock ${statement.tableName}; gate each table on its own`,
      );
    }
    switch (statement.lockQueue) {
      case "beside_writers":
        await connection.execute(statement[LOCK_TAKING]);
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
          throw new OnlineLockRetryDeferred({
            message: "Online statement lock retry budget exhausted",
            reason: outcome.reason,
            attempts: outcome.attempts,
            lockTimeoutMs: outcome.lockTimeoutMs,
            cause: outcome.cause,
          });
        }
        return undefined;
      }
      default:
        statement.lockQueue satisfies never;
        return panic("Unexpected online DDL lock queue class");
    }
  },
});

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
  boundedMaintenance,
}: GatedTableWorkOptions): Promise<OnlineMigrationOutcome> => {
  const observer = await reserveObserver();
  let statementRetries = 0;
  const onRetry = () => {
    statementRetries += 1;
  };
  try {
    const runtime = createOnlineIndexGate({
      ...gate,
      connection,
      observer,
      tableName: target.tableName,
      name: target.name,
      kind,
      boundedMaintenance,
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
                if (boundedMaintenance) {
                  await setDedicatedTimeout(
                    guardedConnection,
                    "lock_timeout",
                    250,
                  );
                }
                await work(
                  sessionOn({
                    connection: guardedConnection,
                    target,
                    lockRetry,
                    holdBudgetMs: runtime.writerHoldBudgetMs,
                    onRetry,
                  }),
                );
              }),
            catch: (cause) => cause,
          });
          if (attempt.isOk()) {
            return attempt.value;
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
        case "wait":
          return {
            type: "deferred",
            step: target.name,
            retryAfterMs: runtime.retryAfterMs,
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
      }),
    );
    return { type: "complete" };
  },
});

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
    const outcome = await tables.run({
      target: {
        tableName: statement.tableName,
        name: constraint.constraintName,
      },
      kind: "index_build",
      work: async (session) => {
        await session.run(statement);
      },
    });
    if (outcome.type === "deferred") {
      return outcome;
    }
  }
  return await validateOnlineConstraints({
    connection,
    tables,
    constraints,
    offset: offset + 1,
  });
};
