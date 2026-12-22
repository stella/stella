import { panic } from "better-result";
import {
  and,
  eq,
  getColumns,
  inArray,
  isNull,
  isSQLWrapper,
  sql,
} from "drizzle-orm";
import type {
  DriverValueDecoder,
  GetColumnData,
  SQL,
  SQLWrapper,
} from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import type {
  AnyPgColumn,
  PgInsertValue,
  PgTable,
  PgUpdateSetSource,
} from "drizzle-orm/pg-core";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { pushEach } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import {
  BILLING_STATUS,
  caseLawIngestionFailureEvidence,
  expenses,
  INVOICE_ATTACHMENT,
  timeEntries,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/audit-log.constants";
import { revokeInvoiceLinksAfterTransition } from "@/api/lib/billing/invoice-send-revocation";
import type { InvoiceTransitionEffectContext } from "@/api/lib/billing/invoice-send-revocation";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  EVIDENCE_RETRY_HOLD_REASON,
  EVIDENCE_RETRY_STATE,
} from "@/api/lib/case-law/failure-evidence-retry-values";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import type { AcquiredInvoiceMatterLocks } from "@/api/lib/db/aggregate-lock";
import { lockedInvoiceTransitionSource } from "@/api/lib/db/aggregate-lock/invoice-transition-source";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  type NonLibraryTable,
  nonLibraryTableSql,
} from "@/api/lib/library/last-editor";
import type { SystemAuditCounts } from "@/api/lib/system-audit/actors";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

const TRANSITION_INSERT_BATCH_SIZE = 128;

const returnedTransitionRows = (result: unknown) =>
  executedRows(result).map((row) => {
    if (!isRecord(row)) {
      return panic("Transition requires a returned row object");
    }
    return row;
  });

type StatusTable = PgTable & { status: AnyPgColumn };
type LifecycleTable = StatusTable & { id: AnyPgColumn };
type Status<TTable extends StatusTable> = GetColumnData<TTable["status"]> &
  string;
type FenceKey<TTable extends StatusTable> = Extract<
  keyof TTable["_"]["columns"],
  "leaseToken" | "attempt" | "claimedAt" | "generation" | "accessTokenEncrypted"
>;

export type TransitionSpec = {
  readonly table: PgTable;
  readonly edges: Readonly<Record<string, readonly string[]>>;
  readonly terminal: readonly string[];
  readonly fence: string | undefined;
  readonly invoiceLinkAuthority?: "revoke-on-leaving-issued";
  readonly scope?: readonly string[] | undefined;
};

type ScopedStateTable = PgTable;
type ColumnKey<TTable extends PgTable> = keyof TTable["_"]["columns"] & string;
type StateValue<
  TTable extends ScopedStateTable,
  TState extends ColumnKey<TTable>,
> = GetColumnData<TTable["_"]["columns"][TState]> & string;

export type ScopedTransitionSpec<
  TTable extends ScopedStateTable,
  TKey extends ColumnKey<TTable>,
  TScope extends readonly ColumnKey<TTable>[],
  TState extends ColumnKey<TTable>,
  TEdges extends Readonly<
    Record<StateValue<TTable, TState>, readonly StateValue<TTable, TState>[]>
  >,
> = ScopedTransitionDeclaration & {
  /** A state table: a library item takes no transitions. */
  readonly table: NonLibraryTable<TTable>;
  readonly key: TKey;
  readonly scope: TScope;
  readonly stateColumn: TState;
  readonly edges: TEdges;
  readonly initial: readonly StateValue<TTable, TState>[];
  readonly sameStateUpsert: "ignore" | "update" | undefined;
};

export type ScopedTransitionDeclaration = {
  readonly table: PgTable;
  readonly key: string;
  readonly scope: readonly string[];
  readonly stateColumn: string;
  readonly edges: Readonly<Record<string, readonly string[]>>;
  readonly initial: readonly string[];
  readonly sameStateUpsert: "ignore" | "update" | undefined;
  readonly options:
    { readonly stateIndependentColumns: readonly string[] } | undefined;
};

/** Declares a lifecycle over a non-null primary or unique identity. */
export const defineScopedTransitions = <
  TTable extends ScopedStateTable,
  const TKey extends ColumnKey<TTable>,
  const TScope extends readonly ColumnKey<TTable>[],
  const TState extends ColumnKey<TTable>,
  const TEdges extends Readonly<
    Record<StateValue<TTable, TState>, readonly StateValue<TTable, TState>[]>
  >,
>({
  table,
  key,
  scope,
  stateColumn,
  edges,
  initial,
  sameStateUpsert,
  options,
}: {
  table: NonLibraryTable<TTable>;
  key: TKey;
  scope: TScope;
  stateColumn: TState;
  edges: TEdges;
  initial: readonly StateValue<TTable, TState>[];
  sameStateUpsert?: "ignore" | "update";
  options?: {
    /**
     * Declares that no column depends on the state, so no CHECK has one to
     * bind: every nullable column, each independent of the state.
     * state-fields-coverage.test.ts requires it to match the table.
     */
    stateIndependentColumns: readonly ColumnKey<TTable>[];
  };
}): ScopedTransitionSpec<TTable, TKey, TScope, TState, TEdges> => {
  const columns: Readonly<Record<string, AnyPgColumn>> = getColumns(table);
  const state = columns[stateColumn];
  const keyColumn = columns[key];
  const keyNames = [key, ...scope];
  const keyColumns = keyNames.map((name) => columns[name]);
  if (state === undefined || keyColumn === undefined) {
    panic("A scoped transition requires an enum state and identity columns");
  }
  if (state.enumValues === undefined) {
    panic("A scoped transition requires an enum state and identity columns");
  }
  const stateValues = state.enumValues;
  const tableConfig = getTableConfig(table);
  const constraintIdentityCovered = [
    ...tableConfig.primaryKeys,
    ...tableConfig.uniqueConstraints,
  ].some(
    ({ columns: primary }) =>
      primary.length === keyColumns.length &&
      primary.every((column) =>
        keyColumns.some((candidate) => candidate?.name === column.name),
      ),
  );
  const indexIdentityCovered = tableConfig.indexes.some(
    ({ config }) =>
      config.unique &&
      config.where === undefined &&
      config.columns.length === keyColumns.length &&
      config.columns.every(
        (column) =>
          "name" in column &&
          keyColumns.some((candidate) => candidate?.name === column.name),
      ),
  );
  if (
    new Set(keyNames).size !== keyNames.length ||
    keyColumns.some((column) => column === undefined || !column.notNull) ||
    (!(scope.length === 0 && (keyColumn.primary || keyColumn.isUnique)) &&
      !constraintIdentityCovered &&
      !indexIdentityCovered)
  ) {
    panic(
      "A scoped transition identity must cover exactly one non-null primary or unique key",
    );
  }
  if (
    stateValues.some((value) => !Object.hasOwn(edges, value)) ||
    Object.keys(edges).some((value) => !stateValues.includes(value)) ||
    initial.some((value) => !stateValues.includes(value))
  ) {
    panic("A scoped transition graph must cover its closed state domain");
  }
  for (const [from, targets] of Object.entries<readonly string[]>(edges)) {
    if (targets.some((to) => !stateValues.includes(to))) {
      panic(`Unknown scoped transition target from ${from}`);
    }
  }
  return Object.freeze({
    table,
    key,
    scope,
    stateColumn,
    edges: Object.freeze(edges),
    initial: Object.freeze([...initial]),
    sameStateUpsert,
    options,
  });
};

type ScopedIdentity<
  TTable extends ScopedStateTable,
  TKey extends ColumnKey<TTable>,
  TScope extends readonly ColumnKey<TTable>[],
> = {
  [K in TKey | TScope[number]]: GetColumnData<TTable["_"]["columns"][K]>;
};

type ScopedChangedRow<
  TTable extends ScopedStateTable,
  TState extends ColumnKey<TTable>,
> = {
  identity: Readonly<Record<string, unknown>>;
  status: StateValue<TTable, TState>;
};

type ScopedUpsertRow<
  TTable extends ScopedStateTable,
  TKey extends ColumnKey<TTable>,
  TScope extends readonly ColumnKey<TTable>[],
  TState extends ColumnKey<TTable>,
> = PgInsertValue<TTable> & {
  [K in TKey | TScope[number] | TState]-?: GetColumnData<
    TTable["_"]["columns"][K]
  >;
};

type ScopedInsertKey<TTable extends ScopedStateTable> = Extract<
  ColumnKey<TTable>,
  keyof PgInsertValue<TTable>
>;

const ignoreTransitionAudit = async (): Promise<void> => {
  await Promise.resolve();
};

const serializeTransitionColumnValue = (
  value: unknown,
  column: AnyPgColumn,
): unknown => {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (column.getSQLType() === "jsonb" || column.getSQLType() === "json") {
    return value;
  }
  const mapped: unknown = column.mapToDriverValue(value);
  if (mapped instanceof Date) {
    return mapped.toISOString();
  }
  if (typeof mapped === "bigint") {
    return mapped.toString();
  }
  return mapped;
};

const isScopedStateValue = <
  TTable extends ScopedStateTable,
  TState extends ColumnKey<TTable>,
>(
  table: TTable,
  stateColumn: TState,
  value: unknown,
): value is StateValue<TTable, TState> => {
  const column = getColumns(table)[stateColumn];
  return (
    typeof value === "string" && column?.enumValues?.includes(value) === true
  );
};

type ScopedUpsertWriteArgs<
  TTx extends TransitionTransaction,
  TTable extends ScopedStateTable,
  TKey extends ScopedInsertKey<TTable>,
  TScope extends readonly ScopedInsertKey<TTable>[],
  TState extends ScopedInsertKey<TTable>,
  TEdges extends Readonly<Record<string, readonly string[]>>,
> = {
  tx: TTx;
  spec: ScopedTransitionSpec<TTable, TKey, TScope, TState, TEdges>;
  values: readonly ScopedUpsertRow<TTable, TKey, TScope, TState>[];
  state: AnyPgColumn;
  insertColumns: readonly AnyPgColumn[];
  identityKeys: readonly (TKey | TScope[number])[];
  identityColumns: readonly AnyPgColumn[];
  incomingRows: SQL;
  recordTransitionAuditEvent: (
    tx: TTx,
    rows: readonly ScopedChangedRow<TTable, TState>[],
  ) => void | Promise<void>;
};

const executeScopedUpsertWrites = async <
  TTx extends TransitionTransaction,
  TTable extends ScopedStateTable,
  TKey extends ScopedInsertKey<TTable>,
  TScope extends readonly ScopedInsertKey<TTable>[],
  TState extends ScopedInsertKey<TTable>,
  const TEdges extends Readonly<
    Record<StateValue<TTable, TState>, readonly StateValue<TTable, TState>[]>
  >,
>({
  tx,
  spec,
  values,
  state,
  insertColumns,
  identityKeys,
  identityColumns,
  incomingRows,
  recordTransitionAuditEvent,
}: ScopedUpsertWriteArgs<TTx, TTable, TKey, TScope, TState, TEdges>) => {
  const returning = sql.join(
    [
      ...identityColumns.map((column, index) => {
        const key = identityKeys[index];
        if (key === undefined) {
          panic("Declared identity key is missing");
        }
        return sql`${sql.identifier(column.name)} AS ${sql.identifier(key)}`;
      }),
      sql`${sql.identifier(state.name)} AS "status"`,
    ],
    sql`, `,
  );
  const returningUpdated = sql.join(
    [
      ...identityColumns.map((column, index) => {
        const key = identityKeys[index];
        if (key === undefined) {
          panic("Declared identity key is missing");
        }
        return sql`current.${sql.identifier(column.name)} AS ${sql.identifier(key)}`;
      }),
      sql`current.${sql.identifier(state.name)} AS "status"`,
    ],
    sql`, `,
  );
  const insertRows =
    spec.initial.length === 0
      ? []
      : await tx.execute(sql`
          INSERT INTO ${nonLibraryTableSql<TTable>(spec.table)} (${sql.join(
            insertColumns.map((column) => sql.identifier(column.name)),
            sql`, `,
          )})
          SELECT ${sql.join(
            insertColumns.map(
              (column) => sql`incoming.${sql.identifier(column.name)}`,
            ),
            sql`, `,
          )}
          FROM ${incomingRows}
          WHERE incoming.${sql.identifier(state.name)} IN (${sql.join(
            spec.initial.map((initial) => sql`${sql.param(initial, state)}`),
            sql`, `,
          )})
          ON CONFLICT (${sql.join(
            identityColumns.map((column) => sql.identifier(column.name)),
            sql`, `,
          )}) DO NOTHING
          RETURNING ${returning}
        `);
  const columns: Readonly<Record<string, AnyPgColumn>> = getColumns(spec.table);
  const primaryColumns = new Set(
    getTableConfig(spec.table).primaryKeys.flatMap(({ columns: primary }) =>
      primary.map((column) => column.name),
    ),
  );
  const updateColumns = insertColumns.filter(
    (column) =>
      !column.primary &&
      !primaryColumns.has(column.name) &&
      !identityKeys.some((key) => columns[key]?.name === column.name),
  );
  const priorStates = Object.entries<readonly string[]>(spec.edges).flatMap(
    ([from, targets]) =>
      targets.some((target) =>
        values.some((row) => row[spec.stateColumn] === target),
      )
        ? [from]
        : [],
  );
  const transitionRows =
    priorStates.length === 0
      ? []
      : await tx.execute(sql`
          UPDATE ${nonLibraryTableSql<TTable>(spec.table)} AS current
          SET ${sql.join(
            updateColumns.map(
              (column) =>
                sql`${sql.identifier(column.name)} = incoming.${sql.identifier(column.name)}`,
            ),
            sql`, `,
          )}
          FROM ${incomingRows}
          WHERE ${sql.join(
            identityColumns.map(
              (column) =>
                sql`current.${sql.identifier(column.name)} = incoming.${sql.identifier(column.name)}`,
            ),
            sql` AND `,
          )}
            AND current.${sql.identifier(state.name)} <> incoming.${sql.identifier(state.name)}
            AND (${sql.join(
              Object.entries<readonly string[]>(spec.edges).flatMap(
                ([from, targets]) =>
                  targets.map(
                    (to) =>
                      sql`(current.${sql.identifier(state.name)} = ${sql.param(from, state)} AND incoming.${sql.identifier(state.name)} = ${sql.param(to, state)})`,
                  ),
              ),
              sql` OR `,
            )})
          RETURNING ${returningUpdated}
        `);
  if (spec.sameStateUpsert === "update" && updateColumns.length > 0) {
    await tx.execute(sql`
      UPDATE ${nonLibraryTableSql<TTable>(spec.table)} AS current
      SET ${sql.join(
        updateColumns.map(
          (column) =>
            sql`${sql.identifier(column.name)} = incoming.${sql.identifier(column.name)}`,
        ),
        sql`, `,
      )}
      FROM ${incomingRows}
      WHERE ${sql.join(
        identityColumns.map(
          (column) =>
            sql`current.${sql.identifier(column.name)} = incoming.${sql.identifier(column.name)}`,
        ),
        sql` AND `,
      )}
        AND current.${sql.identifier(state.name)} = incoming.${sql.identifier(state.name)}
    `);
  }
  const verified = await tx.execute(sql`
    SELECT 1
    FROM ${spec.table} AS current
    JOIN ${incomingRows}
      ON ${sql.join(
        identityColumns.map(
          (column) =>
            sql`current.${sql.identifier(column.name)} = incoming.${sql.identifier(column.name)}`,
        ),
        sql` AND `,
      )}
    WHERE current.${sql.identifier(state.name)} = incoming.${sql.identifier(state.name)}
  `);
  if (executedRows(verified).length !== values.length) {
    panic(
      "An upsert target is neither initial nor reachable from its current state",
    );
  }
  const changedRows = [
    ...returnedTransitionRows(insertRows),
    ...returnedTransitionRows(transitionRows),
  ].map((row) => {
    const status = row["status"];
    if (!isScopedStateValue(spec.table, spec.stateColumn, status)) {
      panic("Upsert result returned an unknown state");
    }
    return {
      identity: Object.fromEntries(identityKeys.map((key) => [key, row[key]])),
      status,
    };
  });
  if (
    spec.sameStateUpsert === undefined &&
    changedRows.length !== values.length
  ) {
    panic("A same-state upsert requires an explicit policy");
  }
  if (changedRows.length > 0) {
    await recordTransitionAuditEvent(tx, changedRows);
  }
  return changedRows;
};

type ScopedMove<TEdges extends Readonly<Record<string, readonly string[]>>> = {
  [TTarget in keyof TEdges & string]: {
    to: TTarget;
    from: readonly [
      {
        [
          TSource in keyof TEdges & string
        ]: TTarget extends TEdges[TSource][number] ? TSource : never;
      }[keyof TEdges & string],
      ...{
        [
          TSource in keyof TEdges & string
        ]: TTarget extends TEdges[TSource][number] ? TSource : never;
      }[keyof TEdges & string][],
    ];
  };
}[keyof TEdges & string];

type ScopedTransitionWriteOptions = {
  from: readonly string[];
  to: string;
  set?: Readonly<Record<string, unknown>>;
};

const scopedTransitionAssignments = (
  spec: ScopedTransitionDeclaration,
  options: ScopedTransitionWriteOptions,
) => {
  const columns: Readonly<Record<string, AnyPgColumn>> = getColumns(spec.table);
  const state = columns[spec.stateColumn];
  if (state === undefined) {
    panic("Declared transition state column is missing");
  }
  if (
    options.from.length === 0 ||
    options.from.some((from) => spec.edges[from]?.includes(options.to) !== true)
  ) {
    panic("Illegal scoped transition");
  }
  const assignments = [
    sql`${sql.identifier(state.name)} = ${sql.param(options.to, state)}`,
  ];
  const reserved = new Set([spec.key, ...spec.scope, spec.stateColumn]);
  for (const [name, value] of Object.entries(options.set ?? {})) {
    const column = columns[name];
    if (column === undefined || reserved.has(name)) {
      panic(`Transition metadata cannot set ${name}`);
    }
    if (value !== undefined) {
      assignments.push(
        sql`${sql.identifier(column.name)} = ${isSQLWrapper(value) ? value : sql.param(value, column)}`,
      );
    }
  }
  return { state, assignments, columns };
};

/** Set-based transitions return only a count, keeping large scoped changes out of JS memory. */
export const transitionScopedCount = async <
  TTx extends TransitionTransaction,
  TTable extends ScopedStateTable,
  TKey extends ColumnKey<TTable>,
  TScope extends readonly ColumnKey<TTable>[],
  TState extends ColumnKey<TTable>,
  const TEdges extends Readonly<
    Record<StateValue<TTable, TState>, readonly StateValue<TTable, TState>[]>
  >,
>({
  tx,
  spec,
  where,
  options,
  recordTransitionAuditEvent,
}: {
  tx: TTx;
  spec: ScopedTransitionSpec<TTable, TKey, TScope, TState, TEdges>;
  where: SQL;
  options: ScopedMove<TEdges> & { set?: Readonly<Record<string, unknown>> };
  recordTransitionAuditEvent: (tx: TTx, count: number) => void | Promise<void>;
}) => {
  const { state, assignments } = scopedTransitionAssignments(spec, options);
  const rows = await tx.execute(sql`
    WITH changed AS (
      UPDATE ${nonLibraryTableSql<TTable>(spec.table)}
      SET ${sql.join(assignments, sql`, `)}
      WHERE (${where})
        AND ${state} IN (${sql.join(
          options.from.map((from) => sql`${sql.param(from, state)}`),
          sql`, `,
        )})
      RETURNING 1
    )
    SELECT count(*)::double precision AS count FROM changed
  `);
  const count = returnedTransitionRows(rows).at(0)?.["count"];
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    panic("Transition count returned an invalid aggregate");
  }
  if (count > 0) {
    await recordTransitionAuditEvent(tx, count);
  }
  return count;
};

/**
 * A set-based transition over every row `where` selects: one statement,
 * which returns how many rows moved and the keys of at most `sample` of
 * them, so a caller can act on a bounded handful in the same transaction
 * while the change itself stays out of JS memory. The audit records the
 * count once.
 */
export const transitionScopedSample = async <
  TTx extends { execute: (query: SQL) => PromiseLike<unknown> },
  TTable extends ScopedStateTable,
  TKey extends ColumnKey<TTable>,
  TState extends ColumnKey<TTable>,
  const TEdges extends Readonly<
    Record<StateValue<TTable, TState>, readonly StateValue<TTable, TState>[]>
  >,
>({
  tx,
  spec,
  where,
  sample,
  options,
  recordTransitionAuditEvent,
}: {
  /**
   * Only `execute` is used: the migrate-time decision-date repair reaches this
   * on a raw connection (`decision-date-ceiling-repair.ts`), so the owner
   * cannot demand a drizzle transaction; callers hold one by contract.
   */
  tx: TTx;
  /** A lifecycle keyed by one column, so a sampled key names one row. */
  spec: ScopedTransitionSpec<TTable, TKey, readonly [], TState, TEdges>;
  where: SQL;
  sample: number;
  options: ScopedMove<TEdges> & { set?: Readonly<Record<string, unknown>> };
  recordTransitionAuditEvent: (tx: TTx, count: number) => void | Promise<void>;
}): Promise<{ count: number; sampled: readonly string[] }> => {
  if (!Number.isSafeInteger(sample) || sample < 0) {
    panic("A transition sample must be a non-negative integer");
  }
  // Every written row changes state, so replaying the statement writes
  // nothing: the replay-writer registry classifies it on that invariant.
  const sources: readonly string[] = options.from;
  if (sources.includes(options.to)) {
    panic("A sampled transition cannot keep a row in its state");
  }
  const { state, assignments, columns } = scopedTransitionAssignments(
    spec,
    options,
  );
  const key = columns[spec.key];
  if (key === undefined) {
    panic("Declared identity column is missing");
  }
  const rows = await tx.execute(sql`
    WITH changed AS (
      UPDATE ${nonLibraryTableSql<TTable>(spec.table)}
      SET ${sql.join(assignments, sql`, `)}
      WHERE (${where})
        AND ${state} IN (${sql.join(
          options.from.map((from) => sql`${sql.param(from, state)}`),
          sql`, `,
        )})
      RETURNING ${key}::text AS key
    )
    SELECT
      (SELECT count(*)::double precision FROM changed) AS count,
      (SELECT coalesce(array_agg(picked.key), ARRAY[]::text[])
         FROM (SELECT key FROM changed LIMIT ${sample}) picked) AS sampled
  `);
  const row = returnedTransitionRows(rows).at(0);
  const count = row?.["count"];
  const sampled: unknown = row?.["sampled"];
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    panic("Transition count returned an invalid aggregate");
  }
  if (
    !Array.isArray(sampled) ||
    sampled.length > Math.min(count, sample) ||
    sampled.some((value) => typeof value !== "string")
  ) {
    panic("Transition sample returned invalid keys");
  }
  if (count > 0) {
    await recordTransitionAuditEvent(tx, count);
  }
  return {
    count,
    sampled: sampled.filter((value) => typeof value === "string"),
  };
};

/** One UPDATE handles a bounded set of complete composite identities. */
export const transitionScopedBatch = async <
  TTx extends TransitionTransaction,
  TTable extends ScopedStateTable,
  TKey extends ColumnKey<TTable>,
  TScope extends readonly ColumnKey<TTable>[],
  TState extends ColumnKey<TTable>,
  const TEdges extends Readonly<
    Record<StateValue<TTable, TState>, readonly StateValue<TTable, TState>[]>
  >,
>({
  tx,
  spec,
  identities,
  options,
  recordTransitionAuditEvent,
}: {
  tx: TTx;
  spec: ScopedTransitionSpec<TTable, TKey, TScope, TState, TEdges>;
  identities: readonly ScopedIdentity<TTable, TKey, TScope>[];
  options: ScopedMove<TEdges> & { set?: Readonly<Record<string, unknown>> };
  recordTransitionAuditEvent: (
    tx: TTx,
    rows: readonly {
      identity: Readonly<Record<string, unknown>>;
      status: StateValue<TTable, TState>;
    }[],
  ) => void | Promise<void>;
}) => {
  const { table } = spec;
  if (
    identities.some((identity) =>
      [spec.key, ...spec.scope].some((key) => !Object.hasOwn(identity, key)),
    )
  ) {
    panic("A scoped transition identity is incomplete");
  }
  const { state, assignments, columns } = scopedTransitionAssignments(
    spec,
    options,
  );
  if (identities.length === 0) {
    return [];
  }
  const identityKeys: readonly (TKey | TScope[number])[] = [
    spec.key,
    ...spec.scope,
  ];
  const identityColumns = identityKeys.map((key) => {
    const column = columns[key];
    if (column === undefined) {
      panic("Declared identity column is missing");
    }
    return column;
  });
  const identityPredicates = identities.map(
    (identity) =>
      sql`(${sql.join(
        identityKeys.map((key, index) => {
          const column = identityColumns[index];
          if (column === undefined) {
            panic("Declared identity column is missing");
          }
          return sql`${column} = ${sql.param(identity[key], column)}`;
        }),
        sql` AND `,
      )})`,
  );
  const rows = await tx.execute(sql`
    UPDATE ${nonLibraryTableSql<TTable>(table)}
    SET ${sql.join(assignments, sql`, `)}
    WHERE (${sql.join(identityPredicates, sql` OR `)})
      AND ${state} IN (${sql.join(
        options.from.map((from) => sql`${from}`),
        sql`, `,
      )})
    RETURNING ${sql.join(
      [
        ...identityColumns.map((column, index) => {
          const key = identityKeys[index];
          if (key === undefined) {
            panic("Declared identity key is missing");
          }
          return sql`${column} AS ${sql.identifier(key)}`;
        }),
        sql`${state} AS "status"`,
      ],
      sql`, `,
    )}
  `);
  const changed = returnedTransitionRows(rows).map((row) => {
    const status = row["status"];
    if (!isScopedStateValue(table, spec.stateColumn, status)) {
      panic("Transition result returned an unknown state");
    }
    return {
      identity: Object.fromEntries(identityKeys.map((key) => [key, row[key]])),
      status,
    };
  });
  if (changed.length > 0) {
    await recordTransitionAuditEvent(tx, changed);
  }
  return changed;
};

/** Inserts declared initial states and audits real state changes once per batch. */
export const transitionUpsertBatch = async <
  TTx extends TransitionTransaction,
  TTable extends ScopedStateTable,
  TKey extends ScopedInsertKey<TTable>,
  TScope extends readonly ScopedInsertKey<TTable>[],
  TState extends ScopedInsertKey<TTable>,
  const TEdges extends Readonly<
    Record<StateValue<TTable, TState>, readonly StateValue<TTable, TState>[]>
  >,
>({
  tx,
  spec,
  values,
  recordTransitionAuditEvent,
}: {
  tx: TTx;
  spec: ScopedTransitionSpec<TTable, TKey, TScope, TState, TEdges>;
  values: readonly ScopedUpsertRow<TTable, TKey, TScope, TState>[];
  recordTransitionAuditEvent: (
    tx: TTx,
    rows: readonly ScopedChangedRow<TTable, TState>[],
  ) => void | Promise<void>;
}): Promise<ScopedChangedRow<TTable, TState>[]> => {
  if (values.length === 0) {
    return [];
  }
  const identityKeys: readonly (TKey | TScope[number])[] = [
    spec.key,
    ...spec.scope,
  ];
  const seenIdentities = new Set<string>();
  for (const row of values) {
    if (identityKeys.some((key) => row[key] === undefined)) {
      panic("An upsert must include every identity column");
    }
    const identity = JSON.stringify(identityKeys.map((key) => row[key]));
    if (seenIdentities.has(identity)) {
      panic("An upsert batch contains duplicate identities");
    }
    seenIdentities.add(identity);
  }
  if (values.length > 128) {
    const changedRows: ScopedChangedRow<TTable, TState>[] = [];
    for (const itemBatch of chunkItems(values, TRANSITION_INSERT_BATCH_SIZE)) {
      pushEach(
        changedRows,
        await transitionUpsertBatch({
          tx,
          spec,
          values: itemBatch,
          recordTransitionAuditEvent: ignoreTransitionAudit,
        }),
      );
    }
    if (changedRows.length > 0) {
      await recordTransitionAuditEvent(tx, changedRows);
    }
    return changedRows;
  }
  const columns: Readonly<Record<string, AnyPgColumn>> = getColumns(spec.table);
  const state = columns[spec.stateColumn];
  if (state === undefined) {
    panic("Declared transition state column is missing");
  }
  const firstValue = values.at(0) ?? panic("Upsert batch unexpectedly empty");
  const valueKeys = Object.keys(firstValue).filter(
    (key): key is ScopedInsertKey<TTable> => Object.hasOwn(columns, key),
  );
  const insertColumns = valueKeys.map((key) => {
    const column = columns[key];
    if (column === undefined) {
      panic(`Upsert value ${key} is not a table column`);
    }
    return column;
  });
  if (
    !identityKeys.every((key) => valueKeys.includes(key)) ||
    !Object.hasOwn(firstValue, spec.stateColumn)
  ) {
    panic("An upsert must include every identity and its declared state");
  }
  for (const row of values) {
    if (
      valueKeys.length !== Object.keys(row).length ||
      valueKeys.some(
        (key) => !Object.hasOwn(row, key) || row[key] === undefined,
      )
    ) {
      panic("Every upsert row must provide the same complete column set");
    }
    const incomingState = row[spec.stateColumn];
    if (
      typeof incomingState !== "string" ||
      !state.enumValues?.includes(incomingState)
    ) {
      panic("An upsert state must belong to the declared lifecycle domain");
    }
  }
  const incomingPayload = values.map((row) =>
    Object.fromEntries(
      insertColumns.map((column, index) => {
        const key = valueKeys[index];
        if (key === undefined) {
          panic("Upsert column key is missing");
        }
        return [column.name, serializeTransitionColumnValue(row[key], column)];
      }),
    ),
  );
  const incomingRows = sql`jsonb_to_recordset(${JSON.stringify(
    incomingPayload,
  )}::text::jsonb) AS incoming (${sql.join(
    insertColumns.map(
      (column) =>
        sql`${sql.identifier(column.name)} ${sql.raw(column.getSQLType())}`,
    ),
    sql`, `,
  )})`;
  const identityColumns = identityKeys.map((key) => {
    const column = columns[key];
    if (column === undefined) {
      panic("Declared identity column is missing");
    }
    return column;
  });
  const changedRows = await executeScopedUpsertWrites({
    tx,
    spec,
    values,
    state,
    insertColumns,
    identityKeys,
    identityColumns,
    incomingRows,
    recordTransitionAuditEvent: ignoreTransitionAudit,
  });
  if (changedRows.length > 0) {
    await recordTransitionAuditEvent(tx, changedRows);
  }
  return changedRows;
};

/** Same-state writes preserve metadata without reopening a lifecycle. */
export const permitsTransition = (
  spec: Pick<TransitionSpec, "edges">,
  from: string,
  to: string,
): boolean => {
  const targets = spec.edges[from];
  return targets !== undefined && (from === to || targets.includes(to));
};

type LifecycleGraphCheck = {
  column: AnyPgColumn;
  edges: Readonly<Record<string, readonly string[]>>;
  terminal: readonly string[];
};

const assertLifecycleGraph = ({
  column,
  edges,
  terminal,
}: LifecycleGraphCheck) => {
  const statuses = column.enumValues;
  if (
    statuses === undefined ||
    statuses.some((status) => !Object.hasOwn(edges, status)) ||
    Object.keys(edges).some((status) => !statuses.includes(status))
  ) {
    panic("A transition graph must cover the column's closed status domain");
  }
  for (const [from, targets] of Object.entries<readonly string[]>(edges)) {
    if (targets.some((to) => !statuses.includes(to))) {
      panic(`Unknown transition target from ${from}`);
    }
    if (
      terminal.some((status) => status === from) &&
      targets.some((to) => to !== from)
    ) {
      panic(`Terminal status ${from} cannot have outgoing transitions`);
    }
  }
  if (terminal.some((status) => !Object.hasOwn(edges, status))) {
    panic("Unknown terminal status");
  }
};

const assertTransitionFence = (
  columns: Readonly<Record<string, AnyPgColumn>>,
  fence: string | undefined,
) => {
  if (fence !== undefined && !Object.hasOwn(columns, fence)) {
    panic("The declared transition fence is not a table column");
  }
};

const assertTransitionIdentity = ({
  columns,
  primaryKeys,
  key,
}: {
  // Runtime callers can supply keys outside the generic column domain.
  columns: Readonly<Record<string, AnyPgColumn>>;
  primaryKeys: ReturnType<typeof getTableConfig>["primaryKeys"];
  key: string;
}) => {
  const identity = columns[key];
  // Named primary-key constraints leave the column's own flag unset.
  const constrained = primaryKeys.some(
    ({ columns: keyColumns }) =>
      keyColumns.length === 1 && keyColumns.at(0)?.name === identity?.name,
  );
  if (identity === undefined || !(identity.primary || constrained)) {
    panic("A transition identity must be a primary-key column");
  }
};

type DefineKeyedTransitionsArgs<
  TTable extends StatusTable,
  TKey extends keyof TTable["_"]["columns"] & string,
  TEdges extends Readonly<Record<Status<TTable>, readonly Status<TTable>[]>>,
  TOptions extends {
    terminal: readonly Status<TTable>[];
    fence?: FenceKey<TTable>;
    invoiceLinkAuthority?: "revoke-on-leaving-issued";
    /**
     * Declares that no column depends on the state, so no CHECK has one to
     * bind: every nullable column, each independent of the state.
     * state-fields-coverage.test.ts requires it to match the table.
     */
    stateIndependentColumns?: readonly (keyof TTable["_"]["columns"] &
      string)[];
  },
  TScope extends readonly (keyof TTable["_"]["columns"] & string)[] | undefined,
> = {
  /** A state table: a library item takes no transitions. */
  table: NonLibraryTable<TTable>;
  key: TKey;
  edges: TEdges;
  options: TOptions;
  scope?: TScope;
};

/** Tables with a domain primary key retain their real column identity. */
export const defineKeyedTransitions = <
  TTable extends StatusTable,
  const TKey extends keyof TTable["_"]["columns"] & string,
  const TEdges extends Readonly<
    Record<Status<TTable>, readonly Status<TTable>[]>
  >,
  const TOptions extends {
    terminal: readonly Status<TTable>[];
    fence?: FenceKey<TTable>;
    invoiceLinkAuthority?: "revoke-on-leaving-issued";
    /**
     * Declares that no column depends on the state, so no CHECK has one to
     * bind: every nullable column, each independent of the state.
     * state-fields-coverage.test.ts requires it to match the table.
     */
    stateIndependentColumns?: readonly (keyof TTable["_"]["columns"] &
      string)[];
  },
  const TScope extends
    readonly (keyof TTable["_"]["columns"] & string)[] | undefined = undefined,
>({
  table,
  key,
  edges,
  options,
  scope,
}: DefineKeyedTransitionsArgs<TTable, TKey, TEdges, TOptions, TScope>) => {
  const idColumn = getColumns(table)[key];
  const runtimeColumns: Readonly<Record<string, AnyPgColumn>> =
    getColumns(table);
  const runtimeIdColumn = runtimeColumns[key];
  assertLifecycleGraph({
    column: table.status,
    edges,
    terminal: options.terminal,
  });
  assertTransitionFence(runtimeColumns, options.fence);
  if (runtimeIdColumn === undefined) {
    panic("A transition identity must be a table column");
  }
  if (scope === undefined) {
    assertTransitionIdentity({
      columns: runtimeColumns,
      primaryKeys: getTableConfig(table).primaryKeys,
      key,
    });
  } else {
    const keys = [key, ...scope];
    const columns = keys.map((name) => runtimeColumns[name]);
    if (
      scope.length === 0 ||
      new Set(keys).size !== keys.length ||
      !getTableConfig(table).primaryKeys.some(
        ({ columns: primary }) =>
          primary.length === columns.length &&
          primary.every((column) =>
            columns.some((candidate) => candidate?.name === column.name),
          ),
      )
    ) {
      panic(
        "A scoped transition identity must cover exactly one composite primary key",
      );
    }
  }
  for (const targets of Object.values<readonly string[]>(edges)) {
    Object.freeze(targets);
  }
  return Object.freeze({
    table,
    key,
    idColumn,
    scope,
    edges: Object.freeze(edges),
    options: Object.freeze(options),
    terminal: Object.freeze([...options.terminal]),
    fence: options.fence,
    ...(options.invoiceLinkAuthority === undefined
      ? {}
      : { invoiceLinkAuthority: options.invoiceLinkAuthority }),
  });
};

/** The returned table handle carries the literal graph into every writer. */
export const defineTransitions = <
  TTable extends LifecycleTable,
  const TEdges extends Readonly<
    Record<Status<TTable>, readonly Status<TTable>[]>
  >,
  const TOptions extends {
    terminal: readonly Status<TTable>[];
    fence?: FenceKey<TTable>;
    invoiceLinkAuthority?: "revoke-on-leaving-issued";
    /**
     * Declares that no column depends on the state, so no CHECK has one to
     * bind: every nullable column, each independent of the state.
     * state-fields-coverage.test.ts requires it to match the table.
     */
    stateIndependentColumns?: readonly (keyof TTable["_"]["columns"] &
      string)[];
  },
>(
  table: NonLibraryTable<TTable>,
  edges: TEdges,
  options: TOptions,
) => defineKeyedTransitions({ table, key: "id", edges, options });

type DefinedTransitions<
  TTable extends LifecycleTable,
  TEdges extends Readonly<Record<string, readonly string[]>>,
  TOptions extends { terminal: readonly string[]; fence?: string },
> = TransitionSpec & {
  table: NonLibraryTable<TTable>;
  options: TOptions;
  edges: TEdges;
};

type Move<TEdges extends Readonly<Record<string, readonly string[]>>> = {
  [TTarget in keyof TEdges & string]: {
    to: TTarget;
    from: readonly [
      {
        [TSource in keyof TEdges & string]: TTarget extends
          TSource | TEdges[TSource][number]
          ? TSource
          : never;
      }[keyof TEdges & string],
      ...{
        [TSource in keyof TEdges & string]: TTarget extends
          TSource | TEdges[TSource][number]
          ? TSource
          : never;
      }[keyof TEdges & string][],
    ];
  };
}[keyof TEdges & string];

type Fence<
  TTable extends StatusTable,
  TOptions extends { fence?: string },
> = TOptions extends { fence: infer TKey extends keyof TTable["_"]["columns"] }
  ? {
      fence: GetColumnData<TTable["_"]["columns"][TKey]>;
      nextFence?: GetColumnData<TTable["_"]["columns"][TKey]>;
    }
  : { fence?: never; nextFence?: never };

type TransitionOwnedKeys<TOptions> =
  | "id"
  | "status"
  | (TOptions extends { fence: infer TKey extends string } ? TKey : never);

type TransitionOptions<
  TTable extends LifecycleTable,
  TEdges extends Readonly<Record<string, readonly string[]>>,
  TOptions extends { fence?: string },
> = Move<TEdges> &
  Fence<TTable, TOptions> & {
    set?: Omit<PgUpdateSetSource<TTable>, TransitionOwnedKeys<TOptions>> &
      Partial<Record<TransitionOwnedKeys<TOptions>, never>>;
  };

export type TransitionResult<TId, TStatus> =
  | { type: "transitioned"; row: { id: TId; status: TStatus } }
  | { type: "stale" };

export type TransitionTransaction = {
  execute: (query: SQLWrapper | string) => PromiseLike<unknown>;
} & Pick<Transaction, "rollback">;

const evidenceRetryTargets = [
  EVIDENCE_RETRY_STATE.RESERVED,
  EVIDENCE_RETRY_STATE.WAITING,
  EVIDENCE_RETRY_STATE.HELD,
] as const;

export const CASE_LAW_RETAINED_EVIDENCE_TRANSITIONS = defineScopedTransitions({
  table: caseLawIngestionFailureEvidence,
  key: "sourceId",
  scope: ["recordIdentity", "payloadHash", "errorType"],
  stateColumn: "retryState",
  edges: {
    pending: evidenceRetryTargets,
    reserved: evidenceRetryTargets,
    waiting: evidenceRetryTargets,
    held: evidenceRetryTargets,
  },
  initial: [
    EVIDENCE_RETRY_STATE.PENDING,
    EVIDENCE_RETRY_STATE.WAITING,
    EVIDENCE_RETRY_STATE.HELD,
  ],
});

type EvidenceRetryState =
  typeof caseLawIngestionFailureEvidence.$inferSelect.retryState;
type EvidenceRetryMetadata = Omit<
  PgUpdateSetSource<typeof caseLawIngestionFailureEvidence>,
  "retryState"
>;

type RetainedEvidenceObservation = Pick<
  typeof caseLawIngestionFailureEvidence.$inferInsert,
  | "sourceId"
  | "recordIdentity"
  | "payloadHash"
  | "errorType"
  | "observationOrder"
>;

const RETAINED_EVIDENCE_ACTOR = "system:case-law-retained-evidence-transition";
type RetainedEvidenceCounts = SystemAuditCounts<typeof RETAINED_EVIDENCE_ACTOR>;
type RecordRetainedEvidenceAuditEvent = (
  counts: RetainedEvidenceCounts,
) => void;

type RetainedEvidenceTransitionOptions = {
  tx: TransitionTransaction;
  recordRetainedEvidenceAuditEvent: RecordRetainedEvidenceAuditEvent;
  evidence: typeof caseLawIngestionFailureEvidence;
  observation: RetainedEvidenceObservation;
  values: EvidenceRetryMetadata & {
    retryState: Exclude<EvidenceRetryState, "reserved">;
  };
};

/** The locked record may advance only older observations and their claim fences. */
const transitionRetainedEvidenceObservation = async ({
  tx,
  recordRetainedEvidenceAuditEvent,
  evidence,
  observation,
  values,
}: RetainedEvidenceTransitionOptions): Promise<void> => {
  // A new observation starts a generation. It may inherit a scheduled retry,
  // but it never inherits the preceding generation's reserved claim.
  if (
    !CASE_LAW_RETAINED_EVIDENCE_TRANSITIONS.initial.includes(values.retryState)
  ) {
    panic("Illegal initial retained evidence state");
  }
  const priorObservations = sql`${evidence.sourceId} = ${observation.sourceId}
    AND ${evidence.recordIdentity} = ${observation.recordIdentity}
    AND ${evidence.observationOrder} < ${observation.observationOrder}`;
  // The writer holds the record lock across admission and both transitions.
  const updated = executedRows(
    await replayRawWrite({
      table: evidence,
      values,
      predicate: sql`${priorObservations}
      AND ${evidence.payloadHash} = ${observation.payloadHash}
      AND ${evidence.errorType} = ${observation.errorType}`,
      operation: { kind: "update" },
      result: { kind: "rows", columns: sql`1` },
    }).execute({ kind: "drizzle", connection: tx }),
  ).length;

  // Preserve typed exhaustion for history while invalidating older claims.
  const superseded = executedRows(
    await replayRawWrite({
      table: evidence,
      values: {
        retryState: EVIDENCE_RETRY_STATE.HELD,
        retryAt: null,
        retryClaimOrder: null,
        retryHoldReason: sql`CASE WHEN ${evidence.retryHoldReason} = ${EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED}
        THEN ${evidence.retryHoldReason} ELSE ${EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED} END`,
      },
      predicate: priorObservations,
      operation: { kind: "update" },
      result: { kind: "rows", columns: sql`1` },
    }).execute({ kind: "drizzle", connection: tx }),
  ).length;
  recordRetainedEvidenceAuditEvent({ updated, superseded });
};

type RetainedEvidenceFencedWrite = Omit<
  RetainedEvidenceTransitionOptions,
  "observation" | "values"
> & {
  predicate: SQL;
  values: PgUpdateSetSource<typeof caseLawIngestionFailureEvidence>;
};

const writeRetainedEvidenceWithFence = async ({
  tx,
  recordRetainedEvidenceAuditEvent,
  evidence,
  predicate,
  values,
}: RetainedEvidenceFencedWrite): Promise<boolean> => {
  const changed = executedRows(
    await replayRawWrite({
      table: evidence,
      values,
      predicate,
      operation: { kind: "update" },
      result: { kind: "rows", columns: sql`1` },
    }).execute({ kind: "drizzle", connection: tx }),
  );
  if (changed.length > 1) {
    return panic("A retained evidence transition changed several observations");
  }
  recordRetainedEvidenceAuditEvent({ updated: changed.length, superseded: 0 });
  return changed.length === 1;
};

type RetainedEvidenceRetryMove = Omit<RetainedEvidenceFencedWrite, "values"> & {
  from: EvidenceRetryState;
  values: EvidenceRetryMetadata & {
    retryState: (typeof evidenceRetryTargets)[number];
  };
};

/** Apply one exact claim fence within the current observation generation. */
const transitionRetainedEvidenceRetry = async ({
  tx,
  recordRetainedEvidenceAuditEvent,
  evidence,
  predicate,
  from,
  values,
}: RetainedEvidenceRetryMove): Promise<boolean> => {
  if (
    !CASE_LAW_RETAINED_EVIDENCE_TRANSITIONS.edges[from].includes(
      values.retryState,
    )
  ) {
    return panic("Illegal retained evidence retry transition");
  }
  return await writeRetainedEvidenceWithFence({
    tx,
    recordRetainedEvidenceAuditEvent,
    evidence,
    predicate: sql`${predicate} AND ${evidence.retryState} = ${from}`,
    values,
  });
};

/** Classifying an older refusal leaves its retry state and claim untouched. */
const classifyRetainedEvidence = async (
  options: Omit<RetainedEvidenceFencedWrite, "values"> & {
    values: EvidenceRetryMetadata & { retryState?: never };
  },
): Promise<boolean> => await writeRetainedEvidenceWithFence(options);

type RetainedEvidenceWriteContext = "tx" | "recordRetainedEvidenceAuditEvent";

export type RetainedEvidenceTransitions = {
  observe: (
    options: Omit<
      RetainedEvidenceTransitionOptions,
      RetainedEvidenceWriteContext
    >,
  ) => Promise<void>;
  retry: (
    options: Omit<RetainedEvidenceRetryMove, RetainedEvidenceWriteContext>,
  ) => Promise<boolean>;
  classify: (
    options: Omit<
      Parameters<typeof classifyRetainedEvidence>[0],
      RetainedEvidenceWriteContext
    >,
  ) => Promise<boolean>;
};

/** Bind the writes and their audit to the same transaction. */
export const withRetainedEvidenceTransitions = async <T>(
  tx: TransitionTransaction,
  work: (transitions: RetainedEvidenceTransitions) => Promise<T>,
): Promise<T> => {
  const counts = { updated: 0, superseded: 0 };
  const recordRetainedEvidenceAuditEvent: RecordRetainedEvidenceAuditEvent = ({
    updated,
    superseded,
  }) => {
    counts.updated += updated;
    counts.superseded += superseded;
  };
  const context = { tx, recordRetainedEvidenceAuditEvent };
  const result = await work({
    observe: async (options) =>
      await transitionRetainedEvidenceObservation({ ...options, ...context }),
    retry: async (options) =>
      await transitionRetainedEvidenceRetry({ ...options, ...context }),
    classify: async (options) =>
      await classifyRetainedEvidence({ ...options, ...context }),
  });
  await recordSystemAudit(tx, "system:case-law-retained-evidence-transition", {
    subject: createSafeId<"systemScriptRun">(),
    counts,
  });
  return result;
};

type InvoiceEffectArgs<
  TTx extends TransitionTransaction,
  TOptions,
> = TOptions extends { invoiceLinkAuthority: "revoke-on-leaving-issued" }
  ? { effectContext: InvoiceTransitionEffectContext<TTx> }
  : { effectContext?: never };

type TransitionArgs<
  TTx extends TransitionTransaction,
  TTable extends LifecycleTable,
  TEdges extends Readonly<Record<string, readonly string[]>>,
  TOptions extends { terminal: readonly string[]; fence?: string },
> = {
  tx: TTx;
  spec: DefinedTransitions<TTable, TEdges, TOptions>;
  id: GetColumnData<TTable["id"]>;
  options: TransitionOptions<
    NoInfer<TTable>,
    NoInfer<TEdges>,
    NoInfer<TOptions>
  >;
  recordTransitionAuditEvent: (
    tx: TTx,
    row: { id: GetColumnData<TTable["id"]>; status: Status<TTable> },
  ) => Promise<void>;
} & InvoiceEffectArgs<TTx, TOptions>;

type TransitionScopeOptions = {
  table: StatusTable;
  keys: readonly string[];
  values: Readonly<Record<string, unknown>>;
};

const transitionScopePredicate = ({
  table,
  keys,
  values,
}: TransitionScopeOptions) => {
  const columns: Readonly<Record<string, AnyPgColumn>> = getColumns(table);
  if (keys.length !== Object.keys(values).length) {
    panic("A transition must bind every declared scope column");
  }
  const predicates = keys.map((key) => {
    const column = columns[key];
    if (column === undefined || !Object.hasOwn(values, key)) {
      panic("A transition scope binding is missing");
    }
    return sql`${column} = ${sql.param(values[key], column)}`;
  });
  return predicates.length === 0
    ? sql``
    : sql`AND ${sql.join(predicates, sql` AND `)}`;
};

type LifecycleMove = {
  key: string;
  column: AnyPgColumn;
  edges: Readonly<Record<string, readonly string[]>>;
  from: readonly string[];
  to: string;
};

type LifecycleUpdateArgs<
  TTx extends TransitionTransaction = TransitionTransaction,
  TTable extends PgTable = PgTable,
> = {
  tx: TTx;
  invoiceEffect?: { context: InvoiceTransitionEffectContext<TTx> };
  table: NonLibraryTable<TTable>;
  identity: { key: string; column: AnyPgColumn };
  ids: readonly unknown[];
  match: "one" | "many";
  moves: readonly LifecycleMove[];
  set: Readonly<Record<string, unknown>> | undefined;
  scope?: TransitionScopeOptions;
  fence: { key: string | undefined; value: unknown; nextValue?: unknown };
  /**
   * Further conditions every moved row must meet at write time, over the
   * table's own columns. A row that no longer meets them does not move.
   */
  guard?: SQL | undefined;
  recordTransitionAuditEvent: (
    rows: readonly Record<string, unknown>[],
  ) => Promise<void>;
};

type LifecyclePredicateOptions = Pick<
  LifecycleUpdateArgs,
  "identity" | "ids" | "match" | "moves" | "guard"
> & {
  scope: LifecycleUpdateArgs["scope"];
  fence: AnyPgColumn | undefined;
  expectedFence: unknown;
};

/** The predicate a lifecycle update selects its rows by. */
const lifecycleUpdatePredicate = ({
  identity,
  ids,
  match,
  moves,
  scope,
  guard,
  fence,
  expectedFence,
}: LifecyclePredicateOptions) => {
  const scoped = scope === undefined ? sql`` : transitionScopePredicate(scope);
  const identityMatch =
    match === "one"
      ? sql`${identity.column} = ${sql.param(ids[0], identity.column)}`
      : sql`${identity.column} IN (${sql.join(
          ids.map((id) => sql`${sql.param(id, identity.column)}`),
          sql`, `,
        )})`;
  const sources = moves.map(
    ({ column, from }) =>
      sql`AND ${column} IN (${sql.join(
        from.map((value) => sql`${value}`),
        sql`, `,
      )})`,
  );
  return sql`${identityMatch} ${scoped} ${sql.join(sources, sql` `)}
    ${fence === undefined ? sql`` : sql`AND ${fence} IS NOT DISTINCT FROM ${sql.param(expectedFence, fence)}`}
    ${guard === undefined ? sql`` : sql`AND (${guard})`}`;
};

/** One conditional update; every moved column's expected sources join its predicate. */
const lifecycleUpdate = async <
  TTx extends TransitionTransaction,
  TTable extends PgTable,
>({
  tx,
  invoiceEffect,
  table,
  identity,
  ids,
  match,
  moves,
  set = {},
  scope,
  fence: { key: fenceKey, value: expectedFence, nextValue: nextFence },
  guard,
  recordTransitionAuditEvent,
}: LifecycleUpdateArgs<TTx, TTable>) => {
  if (
    moves.length === 0 ||
    moves.some(
      (move) =>
        move.from.length === 0 ||
        move.from.some((from) => !permitsTransition(move, from, move.to)),
    )
  ) {
    panic("Illegal status transition");
  }
  const columns = getColumns(table);
  const owned = new Set([
    identity.key,
    ...(scope?.keys ?? []),
    ...moves.map(({ key }) => key),
    ...(fenceKey === undefined ? [] : [fenceKey]),
  ]);
  const assignments = moves.map(
    ({ column, to }) => sql`${sql.identifier(column.name)} = ${to}`,
  );
  for (const [key, value] of Object.entries(set)) {
    const column = columns[key];
    if (column === undefined || owned.has(key)) {
      panic(`Transition metadata cannot set ${key}`);
    }
    if (value !== undefined) {
      assignments.push(
        sql`${sql.identifier(column.name)} = ${isSQLWrapper(value) ? value : sql.param(value, column)}`,
      );
    }
  }
  for (const [key, column] of Object.entries(columns)) {
    if (
      owned.has(key) ||
      Reflect.get(set, key) !== undefined ||
      column.onUpdateFn === undefined
    ) {
      continue;
    }
    const value = column.onUpdateFn();
    assignments.push(
      sql`${sql.identifier(column.name)} = ${isSQLWrapper(value) ? value : sql.param(value, column)}`,
    );
  }
  const fence = fenceKey === undefined ? undefined : columns[fenceKey];
  if (fenceKey !== undefined && expectedFence === undefined) {
    panic("The transition requires its declared fence");
  }
  if (fenceKey === undefined && expectedFence !== undefined) {
    panic("This transition table has no fence");
  }
  if (nextFence !== undefined) {
    if (fence === undefined) {
      panic("A fence advance requires the table's declared fence");
    }
    assignments.push(
      sql`${sql.identifier(fence.name)} = ${sql.param(nextFence, fence)}`,
    );
  }
  if (ids.length === 0) {
    return [];
  }
  const predicate = lifecycleUpdatePredicate({
    identity,
    ids,
    match,
    moves,
    scope,
    guard,
    fence,
    expectedFence,
  });
  const returned = moves.map(
    ({ key, column }) => sql`, ${column} AS ${sql.identifier(key)}`,
  );
  // An invoice transition reads each row's prior status in the same statement,
  // so link revocation sees the states the update actually left.
  const source =
    invoiceEffect === undefined
      ? null
      : lockedInvoiceTransitionSource(predicate);
  const executed = await tx.execute(
    source === null
      ? sql`
        UPDATE ${nonLibraryTableSql<TTable>(table)}
        SET ${sql.join(assignments, sql`, `)}
        WHERE ${predicate}
        RETURNING ${identity.column} AS "id"${sql.join(returned, sql``)}
      `
      : sql`
        WITH transition_source AS MATERIALIZED (${source})
        UPDATE ${nonLibraryTableSql<TTable>(table)}
        SET ${sql.join(assignments, sql`, `)}
        FROM transition_source
        WHERE ${identity.column} = transition_source.source_id
        RETURNING ${identity.column} AS "id"${sql.join(returned, sql``)},
          transition_source.previous_status AS "previousStatus"
      `,
  );
  const rows = returnedTransitionRows(executed);
  // Stale updates change nothing and record nothing.
  if (rows.length > 0) {
    if (invoiceEffect !== undefined) {
      await revokeInvoiceLinksAfterTransition(tx, {
        context: invoiceEffect.context,
        rows,
      });
    }
    await recordTransitionAuditEvent(rows);
  }
  return rows;
};

type StatusUpdateArgs<
  TTx extends TransitionTransaction,
  TTable extends StatusTable,
> = Pick<
  LifecycleUpdateArgs<TTx>,
  "tx" | "identity" | "ids" | "match" | "recordTransitionAuditEvent"
> & {
  spec: TransitionSpec & { table: NonLibraryTable<TTable> };
  effectContext: InvoiceTransitionEffectContext<TTx> | undefined;
  scope?: TransitionScopeOptions;
  // Untyped callers still need fence validation when the generic excludes a fence.
  options: {
    from: readonly string[];
    to: string;
    set?: Readonly<Record<string, unknown>>;
    fence?: unknown;
    nextFence?: unknown;
    guard?: SQL;
  };
};

const statusUpdate = async <
  TTx extends TransitionTransaction,
  TTable extends StatusTable,
>({
  tx,
  spec,
  identity,
  ids,
  match,
  options,
  scope,
  recordTransitionAuditEvent,
  effectContext,
}: StatusUpdateArgs<TTx, TTable>) =>
  await lifecycleUpdate<TTx, TTable>({
    tx,
    ...(spec.invoiceLinkAuthority === undefined
      ? {}
      : {
          invoiceEffect: {
            context:
              effectContext ??
              panic("Invoice transitions require bound effect context"),
          },
        }),
    table: spec.table,
    identity,
    ids,
    match,
    moves: [
      {
        key: "status",
        column: spec.table.status,
        edges: spec.edges,
        from: options.from,
        to: options.to,
      },
    ],
    set: options.set,
    ...(scope === undefined ? {} : { scope }),
    fence: {
      key: spec.fence,
      value: options.fence,
      nextValue: options.nextFence,
    },
    guard: options.guard,
    recordTransitionAuditEvent,
  });

/** The update and required audit share the caller's transaction. */
export const transition = async <
  TTx extends TransitionTransaction,
  TTable extends LifecycleTable,
  const TEdges extends Readonly<Record<string, readonly string[]>>,
  TOptions extends { terminal: readonly string[]; fence?: string },
>({
  tx,
  spec,
  id,
  options,
  effectContext,
  recordTransitionAuditEvent,
}: TransitionArgs<TTx, TTable, TEdges, TOptions>): Promise<
  TransitionResult<GetColumnData<TTable["id"]>, Status<TTable>>
> => {
  // Column's runtime decoder erases its data type; restore its declared codec contract.
  const idDecoder: DriverValueDecoder<
    GetColumnData<TTable["id"]>,
    unknown
  > = spec.table.id;
  const statusDecoder: DriverValueDecoder<Status<TTable>, unknown> = spec.table
    .status;
  const decode = (row: Record<string, unknown>) => ({
    id: idDecoder.mapFromDriverValue(row["id"]),
    status: statusDecoder.mapFromDriverValue(row["status"]),
  });
  const rows = await statusUpdate<TTx, TTable>({
    tx,
    spec,
    identity: { key: "id", column: spec.table.id },
    ids: [id],
    match: "one",
    options,
    effectContext,
    recordTransitionAuditEvent: async ([changed]) => {
      await recordTransitionAuditEvent(
        tx,
        decode(changed ?? panic("A recorded transition has its row")),
      );
    },
  });
  const row = rows.at(0);
  if (row === undefined) {
    return { type: "stale" };
  }
  return { type: "transitioned", row: decode(row) } as const;
};

type TransitionBatchArgs<
  TTx extends TransitionTransaction,
  TTable extends StatusTable,
  TKey extends keyof TTable["_"]["columns"] & string,
  TEdges extends Readonly<Record<string, readonly string[]>>,
  TOptions extends { terminal: readonly string[]; fence?: string },
  TScope extends readonly (keyof TTable["_"]["columns"] & string)[] | undefined,
> = {
  tx: TTx;
  spec: TransitionSpec & {
    table: NonLibraryTable<TTable>;
    key: TKey;
    idColumn: TTable["_"]["columns"][TKey];
    edges: TEdges;
    options: TOptions;
    scope: TScope;
  };
  ids: readonly GetColumnData<NoInfer<TTable>["_"]["columns"][NoInfer<TKey>]>[];
  options: Move<NoInfer<TEdges>> &
    Fence<NoInfer<TTable>, NoInfer<TOptions>> & {
      /** Write-time conditions a row must still meet to move; see `guard`. */
      guard?: SQL;
      set?: Omit<
        PgUpdateSetSource<NoInfer<TTable>>,
        | NoInfer<TKey>
        | (TScope extends readonly string[] ? TScope[number] : never)
        | TransitionOwnedKeys<NoInfer<TOptions>>
      > &
        Partial<
          Record<
            | NoInfer<TKey>
            | (TScope extends readonly string[] ? TScope[number] : never)
            | TransitionOwnedKeys<NoInfer<TOptions>>,
            never
          >
        >;
    };
  recordTransitionAuditEvent: (
    tx: TTx,
    rows: readonly {
      id: GetColumnData<TTable["_"]["columns"][TKey]>;
      status: Status<TTable>;
    }[],
  ) => void | Promise<void>;
} & (TScope extends readonly (keyof TTable["_"]["columns"] & string)[]
  ? {
      scope: {
        [K in TScope[number]]: GetColumnData<TTable["_"]["columns"][K]>;
      };
    }
  : { scope?: never }) &
  InvoiceEffectArgs<TTx, TOptions>;

/** One conditional update per held batch; only changed rows reach its required audit. */
export const transitionBatch = async <
  TTx extends TransitionTransaction,
  TTable extends StatusTable,
  TKey extends keyof TTable["_"]["columns"] & string,
  const TEdges extends Readonly<Record<string, readonly string[]>>,
  TOptions extends { terminal: readonly string[]; fence?: string },
  const TScope extends
    readonly (keyof TTable["_"]["columns"] & string)[] | undefined,
>({
  tx,
  spec,
  ids,
  options,
  effectContext,
  recordTransitionAuditEvent,
  scope,
}: TransitionBatchArgs<TTx, TTable, TKey, TEdges, TOptions, TScope>) => {
  const idDecoder: DriverValueDecoder<
    GetColumnData<TTable["_"]["columns"][TKey]>,
    unknown
  > = spec.idColumn;
  const statusDecoder: DriverValueDecoder<Status<TTable>, unknown> = spec.table
    .status;
  const decode = (rows: readonly Record<string, unknown>[]) =>
    rows.map((row) => ({
      id: idDecoder.mapFromDriverValue(row["id"]),
      status: statusDecoder.mapFromDriverValue(row["status"]),
    }));
  const rows = await statusUpdate<TTx, TTable>({
    tx,
    spec,
    identity: { key: spec.key, column: spec.idColumn },
    ...(spec.scope === undefined
      ? {}
      : {
          scope: {
            table: spec.table,
            keys: spec.scope,
            values: scope ?? {},
          },
        }),
    ids,
    match: "many",
    options,
    effectContext,
    recordTransitionAuditEvent: async (changed) => {
      await recordTransitionAuditEvent(tx, decode(changed));
    },
  });
  return decode(rows);
};

type ColumnState<
  TTable extends PgTable,
  TColumn extends ColumnKey<TTable>,
> = GetColumnData<TTable["_"]["columns"][TColumn]> & string;
type LifecycleGraphs<TTable extends PgTable> = {
  readonly [TColumn in ColumnKey<TTable>]?: {
    readonly edges: Readonly<
      Record<
        ColumnState<TTable, TColumn>,
        readonly ColumnState<TTable, TColumn>[]
      >
    >;
    readonly terminal: readonly ColumnState<TTable, TColumn>[];
  };
};

type LifecycleGraph = {
  readonly edges: Readonly<Record<string, readonly string[]>>;
  readonly terminal: readonly string[];
};

/** A declared multi-column lifecycle; the transition map binds its columns to the inventory. */
export type LifecycleSpec<TColumn extends string = string> = {
  readonly kind: "lifecycle";
  readonly table: PgTable;
  readonly graphs: Readonly<Record<TColumn, LifecycleGraph>>;
};

type DefineLifecycleArgs<
  TTable extends PgTable,
  TKey extends ColumnKey<TTable>,
  TGraphs extends LifecycleGraphs<TTable>,
> = {
  /** A state table: a library item takes no transitions. */
  table: NonLibraryTable<TTable>;
  key: TKey;
  graphs: TGraphs;
  options?: {
    /**
     * Declares that no column depends on the state, so no CHECK has one to
     * bind: every nullable column, each independent of the state.
     * state-fields-coverage.test.ts requires it to match the table.
     */
    stateIndependentColumns?: readonly (keyof TTable["_"]["columns"] &
      string)[];
  };
};

/**
 * Rows whose lifecycle spans several columns that move together. Each column
 * keeps its own graph, and every transition names a move for each of them.
 */
export const defineLifecycle = <
  TTable extends PgTable,
  const TKey extends ColumnKey<TTable>,
  const TGraphs extends LifecycleGraphs<TTable>,
>({
  table,
  key,
  graphs,
  options,
}: DefineLifecycleArgs<TTable, TKey, TGraphs>) => {
  const columns = getColumns(table);
  const runtimeColumns: Readonly<Record<string, AnyPgColumn>> = columns;
  const declared = Object.entries<LifecycleGraph | undefined>(graphs);
  if (declared.length === 0) {
    panic("A lifecycle must declare at least one column");
  }
  const lifecycleColumns = declared.map(([column, graph]) => {
    const lifecycleColumn =
      runtimeColumns[column] ?? panic(`Unknown lifecycle column ${column}`);
    if (graph === undefined) {
      panic(`Lifecycle column ${column} has no graph`);
    }
    assertLifecycleGraph({
      column: lifecycleColumn,
      edges: graph.edges,
      terminal: graph.terminal,
    });
    for (const targets of Object.values(graph.edges)) {
      Object.freeze(targets);
    }
    Object.freeze(graph.edges);
    Object.freeze(graph.terminal);
    Object.freeze(graph);
    return Object.freeze({
      key: column,
      column: lifecycleColumn,
      edges: graph.edges,
    });
  });
  assertTransitionIdentity({
    columns: runtimeColumns,
    primaryKeys: getTableConfig(table).primaryKeys,
    key,
  });
  return Object.freeze({
    kind: "lifecycle",
    table,
    key,
    idColumn: columns[key],
    graphs: Object.freeze(graphs),
    lifecycleColumns: Object.freeze(lifecycleColumns),
    ...(options === undefined ? {} : { options: Object.freeze(options) }),
  } as const);
};

type LifecycleColumn = {
  readonly key: string;
  readonly column: AnyPgColumn;
  readonly edges: Readonly<Record<string, readonly string[]>>;
};

type DefinedLifecycle<
  TTable extends PgTable,
  TKey extends ColumnKey<TTable>,
  TGraphs extends LifecycleGraphs<TTable>,
> = {
  readonly kind: "lifecycle";
  readonly table: NonLibraryTable<TTable>;
  readonly key: TKey;
  readonly idColumn: TTable["_"]["columns"][TKey];
  readonly graphs: TGraphs;
  readonly lifecycleColumns: readonly LifecycleColumn[];
};

type GraphEdges<TGraph> = TGraph extends {
  edges: infer TEdges extends Readonly<Record<string, readonly string[]>>;
}
  ? TEdges
  : never;

type LifecycleMoves<TGraphs> = {
  [TColumn in keyof TGraphs & string]: Move<GraphEdges<TGraphs[TColumn]>>;
};

/** Narrows a move computed at run time to one its column's graph permits. */
export const permitsLifecycleMove = <TGraph extends LifecycleGraph>(
  graph: TGraph,
  move: { readonly from: readonly string[]; readonly to: string },
): move is Move<GraphEdges<TGraph>> =>
  move.from.length > 0 &&
  move.from.every((from) => permitsTransition(graph, from, move.to));

type TransitionLifecycleArgs<
  TTx extends TransitionTransaction,
  TTable extends PgTable,
  TKey extends ColumnKey<TTable>,
  TGraphs extends LifecycleGraphs<TTable>,
> = {
  tx: TTx;
  spec: DefinedLifecycle<TTable, TKey, TGraphs>;
  moves: LifecycleMoves<NoInfer<TGraphs>>;
  /** Write-time conditions a row must still meet to move; see `guard`. */
  guard?: SQL;
  set?: Omit<
    PgUpdateSetSource<NoInfer<TTable>>,
    NoInfer<TKey> | (keyof NoInfer<TGraphs> & string)
  > &
    Partial<Record<NoInfer<TKey> | (keyof NoInfer<TGraphs> & string), never>>;
};

type LifecycleMoveSet = Readonly<
  Record<string, { readonly from: readonly string[]; readonly to: string }>
>;

const lifecycleMoves = (
  lifecycleColumns: readonly LifecycleColumn[],
  moves: LifecycleMoveSet,
) => {
  if (
    Object.keys(moves).some(
      (key) => !lifecycleColumns.some((column) => column.key === key),
    )
  ) {
    panic("A lifecycle move names an undeclared column");
  }
  return lifecycleColumns.map(({ key, column, edges }) => {
    const move = moves[key] ?? panic(`The transition must move ${key}`);
    return { key, column, edges, from: move.from, to: move.to };
  });
};

/** Moves every declared lifecycle column of one row; the audit shares the transaction. */
export const transitionLifecycle = async <
  TTx extends TransitionTransaction,
  TTable extends PgTable,
  TKey extends ColumnKey<TTable>,
  const TGraphs extends LifecycleGraphs<TTable>,
>({
  tx,
  spec,
  id,
  moves,
  guard,
  set,
  recordTransitionAuditEvent,
}: TransitionLifecycleArgs<TTx, TTable, TKey, TGraphs> & {
  id: GetColumnData<TTable["_"]["columns"][TKey]>;
  recordTransitionAuditEvent: (
    tx: TTx,
    row: {
      id: GetColumnData<TTable["_"]["columns"][TKey]>;
      moves: LifecycleMoves<TGraphs>;
    },
  ) => Promise<void>;
}): Promise<
  | { type: "transitioned"; id: GetColumnData<TTable["_"]["columns"][TKey]> }
  | { type: "stale" }
> => {
  const idDecoder: DriverValueDecoder<
    GetColumnData<TTable["_"]["columns"][TKey]>,
    unknown
  > = spec.idColumn;
  const rows = await lifecycleUpdate({
    tx,
    table: spec.table,
    identity: { key: spec.key, column: spec.idColumn },
    ids: [id],
    match: "one",
    moves: lifecycleMoves(spec.lifecycleColumns, moves),
    set,
    fence: { key: undefined, value: undefined },
    guard,
    recordTransitionAuditEvent: async ([changed]) => {
      await recordTransitionAuditEvent(tx, {
        id: idDecoder.mapFromDriverValue(
          (changed ?? panic("A recorded transition has its row"))["id"],
        ),
        moves,
      });
    },
  });
  const row = rows.at(0);
  if (row === undefined) {
    return { type: "stale" };
  }
  return { type: "transitioned", id: idDecoder.mapFromDriverValue(row["id"]) };
};

/** One conditional update moving every declared column; only changed rows reach the audit. */
export const transitionLifecycleBatch = async <
  TTx extends TransitionTransaction,
  TTable extends PgTable,
  TKey extends ColumnKey<TTable>,
  const TGraphs extends LifecycleGraphs<TTable>,
>({
  tx,
  spec,
  ids,
  moves,
  guard,
  set,
  recordTransitionAuditEvent,
}: TransitionLifecycleArgs<TTx, TTable, TKey, TGraphs> & {
  ids: readonly GetColumnData<NoInfer<TTable>["_"]["columns"][NoInfer<TKey>]>[];
  recordTransitionAuditEvent: (
    tx: TTx,
    changed: {
      ids: readonly GetColumnData<TTable["_"]["columns"][TKey]>[];
      moves: LifecycleMoves<TGraphs>;
    },
  ) => Promise<void>;
}) => {
  const idDecoder: DriverValueDecoder<
    GetColumnData<TTable["_"]["columns"][TKey]>,
    unknown
  > = spec.idColumn;
  const decode = (rows: readonly Record<string, unknown>[]) =>
    rows.map((row) => idDecoder.mapFromDriverValue(row["id"]));
  const rows = await lifecycleUpdate({
    tx,
    table: spec.table,
    identity: { key: spec.key, column: spec.idColumn },
    ids,
    match: "many",
    moves: lifecycleMoves(spec.lifecycleColumns, moves),
    set,
    fence: { key: undefined, value: undefined },
    guard,
    recordTransitionAuditEvent: async (changed) => {
      await recordTransitionAuditEvent(tx, { ids: decode(changed), moves });
    },
  });
  return decode(rows);
};

/** A lifecycle column written once at insert; the map binds it to the inventory. */
export type FixedLifecycleSpec<TColumn extends string = string> = {
  readonly kind: "fixed";
  readonly table: PgTable;
  readonly column: TColumn;
  readonly value: string;
};

/**
 * A lifecycle column set once at insert and never updated. It has no
 * transitions to run, so any update of the column remains a direct write.
 */
export const defineFixedLifecycle = <
  TTable extends PgTable,
  const TColumn extends ColumnKey<TTable>,
  const TValue extends ColumnState<TTable, TColumn>,
>({
  table,
  column,
  value,
}: {
  table: TTable;
  column: TColumn;
  value: TValue;
}) => {
  if (!Object.hasOwn(getColumns(table), column)) {
    panic(`Unknown lifecycle column ${column}`);
  }
  return Object.freeze({ kind: "fixed", table, column, value } as const);
};

type ClaimInvoiceTimeEntriesOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  invoiceId: SafeId<"invoice">;
  timeEntryIds: SafeId<"timeEntry">[];
  currency: string;
  invoiceAttachment:
    typeof INVOICE_ATTACHMENT.CHARGED | typeof INVOICE_ATTACHMENT.COVERED;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/** Atomically claims and audits only approved eligible work. */
export const claimInvoiceTimeEntries = async ({
  tx,
  workspaceId,
  invoiceId,
  timeEntryIds,
  currency,
  invoiceAttachment,
  now,
  recordAuditEvent,
}: ClaimInvoiceTimeEntriesOptions) => {
  const updated = await tx
    .update(timeEntries)
    .set({
      invoiceId,
      invoiceAttachment,
      status: BILLING_STATUS.BILLED,
      updatedAt: now,
    })
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.CLIENT),
        inArray(timeEntries.id, timeEntryIds),
        eq(timeEntries.status, BILLING_STATUS.APPROVED),
        invoiceAttachment === INVOICE_ATTACHMENT.CHARGED
          ? eq(timeEntries.billable, true)
          : undefined,
        isNull(timeEntries.invoiceId),
        invoiceAttachment === INVOICE_ATTACHMENT.CHARGED
          ? eq(timeEntries.currency, currency)
          : undefined,
      ),
    )
    .returning({
      id: timeEntries.id,
      dateWorked: timeEntries.dateWorked,
      billedMinutes: timeEntries.billedMinutes,
      rateAtEntry: timeEntries.rateAtEntry,
      narrative: timeEntries.narrative,
      invoiceNarrative: timeEntries.invoiceNarrative,
      noCharge: timeEntries.noCharge,
    });
  if (updated.length > 0) {
    await recordAuditEvent(
      tx,
      updated.map((entry) => ({
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
        resourceId: entry.id,
        changes: {
          status: { old: BILLING_STATUS.APPROVED, new: BILLING_STATUS.BILLED },
          invoiceId: { old: null, new: invoiceId },
        },
      })),
    );
  }
  return updated;
};

type ClaimInvoiceExpensesOptions = {
  workspaceId: SafeId<"workspace">;
  invoiceId: SafeId<"invoice">;
  expenseIds: readonly SafeId<"expense">[];
  currency: string;
  now: Date;
};

/**
 * Marks approved, billable, not-yet-invoiced expenses in the invoice
 * currency billed on a draft invoice, and returns the ones it claimed; fewer
 * rows than requested means a concurrent change. Callers record the attach
 * events and write the lines in the same transaction.
 */
export const claimInvoiceExpenses = async (
  tx: Transaction,
  {
    workspaceId,
    invoiceId,
    expenseIds,
    currency,
    now,
  }: ClaimInvoiceExpensesOptions,
) =>
  // audit: skip - callers record each claimed expense in the same transaction
  await tx
    .update(expenses)
    .set({ invoiceId, status: BILLING_STATUS.BILLED, updatedAt: now })
    .where(
      and(
        eq(expenses.workspaceId, workspaceId),
        inArray(expenses.id, [...expenseIds]),
        eq(expenses.status, BILLING_STATUS.APPROVED),
        eq(expenses.billable, true),
        isNull(expenses.invoiceId),
        eq(expenses.currency, currency),
      ),
    )
    .returning({
      id: expenses.id,
      dateIncurred: expenses.dateIncurred,
      amount: expenses.amount,
      markup: expenses.markup,
      description: expenses.description,
      invoiceDescription: expenses.invoiceDescription,
    });

/**
 * Which billed entries return to the ledger: every entry the locked invoice
 * bills (voiding it), or those a credit note for one original credits in full
 * (issuing it; the locks are the credit note's).
 */
type ReleasedTimeEntries =
  | { type: "invoice" }
  | {
      type: "credited";
      originalInvoiceId: SafeId<"invoice">;
      timeEntryIds: readonly SafeId<"timeEntry">[];
    };

type ReleaseInvoiceTimeEntriesOptions = {
  matterLocks: AcquiredInvoiceMatterLocks;
  entries: ReleasedTimeEntries;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/** The caller retains the successful guard's timer-owner, matter and source-row locks. */
export const releaseInvoiceTimeEntries = async (
  tx: Transaction,
  {
    matterLocks,
    entries,
    now,
    recordAuditEvent,
  }: ReleaseInvoiceTimeEntriesOptions,
) => {
  const [invoiceId, selected] = (() => {
    switch (entries.type) {
      case "invoice":
        return [matterLocks.invoiceId, undefined] as const;
      case "credited":
        return [
          entries.originalInvoiceId,
          inArray(timeEntries.id, [...entries.timeEntryIds]),
        ] as const;
      default:
        entries satisfies never;
        return panic("Unknown time entry release");
    }
  })();
  const reverted = await tx
    .update(timeEntries)
    .set({
      status: BILLING_STATUS.APPROVED,
      invoiceId: null,
      invoiceAttachment: INVOICE_ATTACHMENT.CHARGED,
      updatedAt: now,
    })
    .where(and(eq(timeEntries.invoiceId, invoiceId), selected))
    .returning({ id: timeEntries.id });
  if (reverted.length === 0) {
    return reverted;
  }
  await recordAuditEvent(
    tx,
    reverted.map((row) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
      resourceId: row.id,
      changes: {
        status: {
          old: BILLING_STATUS.BILLED,
          new: BILLING_STATUS.APPROVED,
        },
        invoiceId: { old: invoiceId, new: null },
      },
    })),
  );
  return reverted;
};

/** Every expense an invoice bills, or those a credit note credits in full. */
type ReleasedExpenses =
  | { type: "invoice" }
  | { type: "credited"; expenseIds: readonly SafeId<"expense">[] };

/** Expenses return to approved and unbilled, each audited. */
export const releaseInvoiceExpenses = async (
  tx: Transaction,
  {
    invoiceId,
    selection,
    now,
    recordAuditEvent,
  }: {
    invoiceId: SafeId<"invoice">;
    selection: ReleasedExpenses;
    now: Date;
    recordAuditEvent: AuditRecorder;
  },
) => {
  const selected = (() => {
    switch (selection.type) {
      case "invoice":
        return undefined;
      case "credited":
        return inArray(expenses.id, [...selection.expenseIds]);
      default:
        selection satisfies never;
        return panic("Unknown expense release");
    }
  })();
  const released = await tx
    .update(expenses)
    .set({
      status: BILLING_STATUS.APPROVED,
      invoiceId: null,
      updatedAt: now,
    })
    .where(and(eq(expenses.invoiceId, invoiceId), selected))
    .returning({ id: expenses.id });
  if (released.length > 0) {
    await recordAuditEvent(
      tx,
      released.map((row) => ({
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.EXPENSE,
        resourceId: row.id,
        changes: {
          status: {
            old: BILLING_STATUS.BILLED,
            new: BILLING_STATUS.APPROVED,
          },
          invoiceId: { old: invoiceId, new: null },
        },
      })),
    );
  }
  return released;
};

type DeriveCaseLawParsedInputStateBatchOptions = {
  tx: Transaction;
  ids: readonly SafeId<"caseLawDecision">[];
  recordTransitionAuditEvent: (count: number) => Promise<void>;
};

/** Derive historical NULLs; subsequent writes are owned by the SQL trigger. */
export const deriveCaseLawParsedInputStateBatch = async ({
  tx,
  ids,
  recordTransitionAuditEvent,
}: DeriveCaseLawParsedInputStateBatchOptions): Promise<number> => {
  if (ids.length === 0) {
    return 0;
  }
  // Raw SQL avoids Drizzle's updatedAt onUpdate. The corpus AFTER UPDATE
  // triggers list other columns, so this derives only parsed_input_state.
  const updated = executedRows(
    await tx.execute(sql`
    UPDATE case_law_decisions
    SET parsed_input_state = case_law_parsed_input_state(
      source_hash, source_hash_version, source_raw_s3_key,
      parsed_source_hash, parsed_source_hash_version, parsed_source_raw_s3_key
    )
    WHERE id = ANY(ARRAY[${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )}]::uuid[])
      AND parsed_input_state IS NULL
    RETURNING id
  `),
  );
  if (updated.length > 0) {
    await recordTransitionAuditEvent(updated.length);
  }
  return updated.length;
};
