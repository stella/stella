/**
 * Scoped database utilities — extracted from db/index.ts so
 * test files can import createScopedDb without triggering
 * the prod `rootDb = drizzle(DATABASE_URL, ...)` initialization.
 */

import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import {
  SETTING_ORGANIZATION_ID,
  SETTING_USER_ID,
  SETTING_WORKSPACE_ACCESS_MODE,
  SETTING_WORKSPACE_IDS,
  stella,
  stellaIngestion,
  WORKSPACE_ACCESS_MODE,
} from "@/api/db/rls";
import { toSafeDbError } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  holdOrganizationReference,
  organizationReferenceTransaction,
  transactionRole,
  withAggregateSavepoint,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import type { OrganizationReferenceTransaction } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  type FencedTransactionRunner,
  fenceTransactions,
} from "@/api/lib/db/fenced-transaction";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { getRequestRouteScope } from "@/api/lib/observability/exception-scope";
import { logger } from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";

import { runUnderCorpusSchemaLane } from "./corpus-schema-lane";
import { resolveScopedFeatureIds } from "./scoped-feature-access";

// Generic constraint accepts any drizzle instance (prod or
// test PGlite) without importing test-only types.
type ScopedTransactionBase = {
  execute: (query: SQLWrapper | string) => PromiseLike<unknown>;
};

export type AnyDrizzle<
  TTransaction extends ScopedTransactionBase = ScopedTransactionBase,
> = {
  transaction: <TResult>(
    fn: (tx: TTransaction) => Promise<TResult>,
  ) => Promise<TResult>;
};

export type TransactionOf<TDatabase extends AnyDrizzle> =
  TDatabase extends AnyDrizzle<infer TTransaction> ? TTransaction : never;

declare const RLS_DATABASE_MARKER: unique symbol;

export type RlsDatabaseMarker = {
  readonly [RLS_DATABASE_MARKER]: true;
};

export type RlsDatabase<
  TTransaction extends ScopedTransactionBase = ScopedTransactionBase,
> = AnyDrizzle<TTransaction> & RlsDatabaseMarker;

const rlsDatabases = new WeakSet<AnyDrizzle>();

const isMarkedRlsDatabase = <TDatabase extends AnyDrizzle>(
  database: TDatabase,
): database is TDatabase & RlsDatabaseMarker => rlsDatabases.has(database);

export const markRlsDatabase = <TDatabase extends AnyDrizzle>(
  database: TDatabase,
): TDatabase & RlsDatabaseMarker => {
  rlsDatabases.add(database);
  if (!isMarkedRlsDatabase(database)) {
    return panic("markRlsDatabase: WeakSet membership check failed");
  }
  return database;
};

export type SafeDbRetryConfig<E = unknown> = {
  retry?: {
    times: number;
    delayMs: number;
    backoff: "linear" | "constant" | "exponential";
    shouldRetry?: (error: E) => boolean;
  };
};

export type WorkspaceScope =
  | {
      type: typeof WORKSPACE_ACCESS_MODE.explicit;
      workspaceIds: readonly SafeId<"workspace">[];
    }
  | {
      type: typeof WORKSPACE_ACCESS_MODE.membership;
      serverValidatedWorkspaceIds: readonly SafeId<"workspace">[];
    };

const snapshotExplicitWorkspaceIds = (
  workspaceIds: readonly SafeId<"workspace">[],
): readonly SafeId<"workspace">[] => [...new Set(workspaceIds)];

/**
 * The deadline a whole transaction runs under. `statement_timeout` restarts
 * with every statement; an enforced deadline sets `transaction_timeout`, which
 * bounds the run of them (past it the server ends the session). An observed
 * deadline only reports a transaction that ran past it, so the cases that run
 * long legitimately are known before it is enforced. The transaction that
 * opens the scope owns the deadline: savepoints and nested scopes inherit it
 * and cannot set another.
 */
export const TRANSACTION_DEADLINE_MODE = {
  observe: "observe",
  enforce: "enforce",
} as const;
export type TransactionDeadline = {
  timeoutMs: number;
  mode: (typeof TRANSACTION_DEADLINE_MODE)[keyof typeof TRANSACTION_DEADLINE_MODE];
  /** The monotonic clock the deadline is measured on; `performance.now()` when omitted. */
  clock?: { monotonic: () => number } | undefined;
};
export const TRANSACTION_DEADLINE = {
  /** A request's transaction: observed until its long cases are measured. */
  request: { timeoutMs: 30_000, mode: TRANSACTION_DEADLINE_MODE.observe },
} as const satisfies Record<"request", TransactionDeadline>;

/** Whether a service actor's transaction opens holding its organization's row. */
type OrganizationRowLock = "held" | "unheld";

type RunScopedTransactionOptions<
  TTransaction extends ScopedTransactionBase,
  T,
> = {
  database: RlsDatabase<TTransaction>;
  fn: (tx: TTransaction) => Promise<T>;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user"> | null;
  workspaceScope: WorkspaceScope;
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
  /** Omitted for background work, which runs under the pool's statement bound only. */
  deadline?: TransactionDeadline | undefined;
  organizationRow?: OrganizationRowLock | undefined;
  /** Set by `readInSnapshot`: every statement reads one snapshot and none writes. */
  isolation?: "read-snapshot" | undefined;
};

type SetScopedTransactionSettingsOptions = {
  tx: ScopedTransactionBase;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user"> | null;
  workspaceScope: WorkspaceScope;
  featureIds: readonly string[];
  /** Set only by the transaction that opens the scope. */
  deadline?: TransactionDeadline | undefined;
  /** Read for a service actor only: its scope opens as the connection owner. */
  organizationRow?: OrganizationRowLock | undefined;
};

const workspaceIdsSetting = (workspaceScope: WorkspaceScope): string => {
  const workspaceIds =
    workspaceScope.type === WORKSPACE_ACCESS_MODE.explicit
      ? workspaceScope.workspaceIds
      : workspaceScope.serverValidatedWorkspaceIds;
  return `{${workspaceIds.join(",")}}`;
};

/** Install the application role and its tenant scope on an open transaction. */
export const setScopedTransactionSettings = async ({
  tx,
  organizationId,
  userId,
  workspaceScope,
  featureIds,
  deadline,
  organizationRow = "unheld",
}: SetScopedTransactionSettingsOptions): Promise<void> => {
  const wsIds = workspaceIdsSetting(workspaceScope);
  if (userId === null) {
    // A service actor has no membership-derived authority. Resolve its
    // explicit workspace IDs against the tenant before changing the role.
    const resolveWorkspaceIds = sql`set_config(
      '${sql.raw(SETTING_WORKSPACE_IDS)}',
      coalesce((
        SELECT pg_catalog.array_agg(${workspaces.id})::text
        FROM ${workspaces}
        WHERE ${workspaces.id} = ANY(${wsIds}::uuid[])
          AND ${workspaces.organizationId} = ${organizationId}
      ), '{}'),
      true
    )`;
    if (organizationRow === "held") {
      await holdOrganizationReference({
        tx,
        organizationId,
        open: async (lock) =>
          await tx.execute(sql`SELECT ${lock}, ${resolveWorkspaceIds}`),
      });
    } else {
      await tx.execute(sql`SELECT ${resolveWorkspaceIds}`);
    }
  }

  await tx.execute(
    sql`SELECT
      ${transactionRole(tx, stella.name)},
      set_config('${sql.raw(SETTING_WORKSPACE_IDS)}', ${userId === null ? sql`pg_catalog.current_setting('${sql.raw(SETTING_WORKSPACE_IDS)}', true)` : sql`${wsIds}`}, true),
      set_config('${sql.raw(SETTING_WORKSPACE_ACCESS_MODE)}', ${workspaceScope.type}, true),
      set_config('${sql.raw(SETTING_ORGANIZATION_ID)}', ${organizationId}, true),
      set_config('${sql.raw(SETTING_USER_ID)}', ${userId ?? ""}, true),
      set_config('app.enabled_features', ${JSON.stringify(featureIds)}, true)${
        deadline?.mode !== TRANSACTION_DEADLINE_MODE.enforce
          ? sql``
          : sql`,
      set_config('transaction_timeout', ${`${String(deadline.timeoutMs)}ms`}, true)`
      }`,
  );
};

/**
 * Leave one matter in the transaction's scope, or none when the actor's
 * membership does not reach it now: the matter's own row policy decides. The
 * subquery reads under the membership scope, before either setting changes,
 * because its aggregate is computed first.
 */
const keepOneMatter = async (
  tx: ScopedTransactionBase,
  matterId: SafeId<"workspace">,
): Promise<void> => {
  await tx.execute(
    sql`SELECT
      set_config('${sql.raw(SETTING_WORKSPACE_IDS)}', reached.ids, true),
      set_config('${sql.raw(SETTING_WORKSPACE_ACCESS_MODE)}', ${WORKSPACE_ACCESS_MODE.explicit}, true)
    FROM (
      SELECT coalesce(pg_catalog.array_agg(${workspaces.id})::text, '{}') AS ids
      FROM ${workspaces}
      WHERE ${workspaces.id} = ${matterId}
    ) reached`,
  );
};

type ScopedWorkInTransactionOptions<T> = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceScope: WorkspaceScope;
  fn: (tx: Transaction) => Promise<T>;
};

/** Keep aggregate cleanup atomic while lending it the application role. */
export const runScopedWorkInTransaction = async <T>({
  tx,
  organizationId,
  userId,
  workspaceScope,
  fn,
}: ScopedWorkInTransactionOptions<T>): Promise<T> => {
  const [previous] = await tx
    .select({
      role: sql<string>`current_user`,
      organizationId: sql<string>`coalesce(current_setting('app.organization_id', true), '')`,
      userId: sql<string>`coalesce(current_setting('app.user_id', true), '')`,
      workspaceIds: sql<string>`coalesce(current_setting('app.workspace_ids', true), '')`,
      workspaceAccessMode: sql<string>`coalesce(current_setting('app.workspace_access_mode', true), '')`,
      featureIds: sql<string>`coalesce(current_setting('app.enabled_features', true), '')`,
    })
    .from(sql`(SELECT 1) AS aggregate_context`);
  if (previous === undefined) {
    return panic("Aggregate transaction has no role context");
  }
  // Only the application role binds identity. An aggregate owner can have
  // unrelated local settings that must survive the temporary role change.
  if (
    previous.role === stella.name &&
    (previous.organizationId !== organizationId || previous.userId !== userId)
  ) {
    return panic("Nested work must preserve the active organization and user");
  }
  // A failed statement rolls back the savepoint and its settings together;
  // restoring on an aborted connection would hide the original error.
  const value = await withAggregateSavepoint(tx, async (scopedTx) => {
    const featureIds = await resolveScopedFeatureIds({
      tx: scopedTx,
      organizationId,
      userId,
    });
    await setScopedTransactionSettings({
      tx: scopedTx,
      organizationId,
      userId,
      workspaceScope,
      featureIds,
    });
    return await fn(scopedTx);
  });
  await tx.execute(sql`SELECT
    ${transactionRole(tx, previous.role)},
    set_config('app.organization_id', ${previous.organizationId}, true),
    set_config('app.user_id', ${previous.userId}, true),
    set_config('app.workspace_ids', ${previous.workspaceIds}, true),
    set_config('app.workspace_access_mode', ${previous.workspaceAccessMode}, true),
    set_config('app.enabled_features', ${previous.featureIds}, true)
  `);
  return value;
};

export type CurrentMembershipScope = {
  type: typeof WORKSPACE_ACCESS_MODE.membership;
  serverValidatedWorkspaceIds: readonly [];
};

type ScopedDbArgs =
  | [
      workspaceIds: readonly SafeId<"workspace">[],
      organizationId: SafeId<"organization">,
      userId: SafeId<"user"> | null,
    ]
  | [
      workspaceScope: CurrentMembershipScope,
      organizationId: SafeId<"organization">,
      userId: SafeId<"user"> | null,
    ];

const runScopedTransaction = async <
  TTransaction extends ScopedTransactionBase,
  T,
>({
  database,
  fn,
  organizationId,
  userId,
  workspaceScope,
  featureAccessSnapshot,
  deadline,
  organizationRow,
  isolation,
}: RunScopedTransactionOptions<TTransaction, T>): Promise<T> => {
  // The pool hands over a connection only when one is free, and the callback
  // runs only then: the deadline is measured from that entry, so time spent
  // waiting for a connection is reported beside it, not counted in it.
  const monotonic = deadline?.clock?.monotonic ?? (() => performance.now());
  const requestedAt = monotonic();
  let enteredAt: number | undefined;
  try {
    return await openScopedTransaction({
      database,
      fn,
      organizationId,
      userId,
      workspaceScope,
      featureAccessSnapshot,
      deadline,
      organizationRow,
      isolation,
      onEnter: () => {
        enteredAt = monotonic();
      },
    });
  } finally {
    if (enteredAt !== undefined) {
      reportOverDeadline({
        deadline,
        elapsedMs: monotonic() - enteredAt,
        connectionWaitMs: enteredAt - requestedAt,
      });
    }
  }
};

/** Report a request transaction that ran past its deadline, whatever its outcome. */
export const reportOverDeadline = ({
  deadline,
  elapsedMs,
  connectionWaitMs,
}: {
  deadline: TransactionDeadline | undefined;
  /** From the callback's entry, once the transaction holds its connection. */
  elapsedMs: number;
  /** How long the transaction waited for a pooled connection before that. */
  connectionWaitMs: number;
}): void => {
  if (deadline === undefined || elapsedMs <= deadline.timeoutMs) {
    return;
  }
  const route = getRequestRouteScope();
  logger.warn("database.transaction_over_deadline", {
    "http.method": route?.method ?? "none",
    "http.route": route?.routeTemplate ?? "unmounted",
    "db.transaction.duration_ms": Math.round(elapsedMs),
    "db.transaction.connection_wait_ms": Math.round(connectionWaitMs),
    "db.transaction.deadline_ms": deadline.timeoutMs,
    "db.transaction.deadline_mode": deadline.mode,
  });
};

const openScopedTransaction = async <
  TTransaction extends ScopedTransactionBase,
  T,
>({
  database,
  fn,
  organizationId,
  userId,
  workspaceScope,
  featureAccessSnapshot,
  deadline,
  organizationRow,
  isolation,
  onEnter,
}: RunScopedTransactionOptions<TTransaction, T> & {
  /** Called first inside the transaction, once it holds its connection. */
  onEnter?: (() => void) | undefined;
}): Promise<T> =>
  await database.transaction(async (tx: TTransaction) => {
    onEnter?.();
    if (isolation === "read-snapshot") {
      // The server takes this before the transaction's first query only.
      await tx.execute(
        sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`,
      );
    }
    if (
      featureAccessSnapshot !== undefined &&
      (featureAccessSnapshot.organizationId !== organizationId ||
        featureAccessSnapshot.userId !== userId)
    ) {
      panic("Feature snapshot must belong to the database scope");
    }
    const featureIds =
      featureAccessSnapshot === undefined
        ? await resolveScopedFeatureIds({ tx, organizationId, userId })
        : [...featureAccessSnapshot.decisions]
            .filter(([, decision]) => decision.status === "enabled")
            .map(([featureId]) => featureId);
    await setScopedTransactionSettings({
      tx,
      organizationId,
      userId,
      workspaceScope,
      featureIds,
      deadline,
      organizationRow,
    });

    return await fn(tx);
  });

/**
 * Create a database scope from an explicit workspace set or a declared mode.
 * Request auth uses the membership factory below.
 */
export const createScopedDb = <TTransaction extends ScopedTransactionBase>(
  database: RlsDatabase<TTransaction>,
  ...[workspaceScope, organizationId, userId]: ScopedDbArgs
) => {
  const resolvedScope: WorkspaceScope =
    "type" in workspaceScope
      ? workspaceScope
      : {
          type: WORKSPACE_ACCESS_MODE.explicit,
          workspaceIds: snapshotExplicitWorkspaceIds(workspaceScope),
        };
  return async <T>(fn: (tx: TTransaction) => Promise<T>): Promise<T> =>
    await runScopedTransaction({
      database,
      workspaceScope: resolvedScope,
      organizationId,
      userId,
      fn,
    });
};

/**
 * The scope of background work on one organization: no user, no matter, and
 * the organization's row held before any other lock.
 */
export const createOrganizationBackgroundDb =
  <TTransaction extends ScopedTransactionBase>(
    database: RlsDatabase<TTransaction>,
    organizationId: SafeId<"organization">,
  ) =>
  async <T>(
    fn: (tx: OrganizationReferenceTransaction<TTransaction>) => Promise<T>,
  ): Promise<T> =>
    await runScopedTransaction({
      database,
      workspaceScope: {
        type: WORKSPACE_ACCESS_MODE.membership,
        serverValidatedWorkspaceIds: [],
      },
      organizationId,
      userId: null,
      organizationRow: "held",
      fn: async (tx) => await fn(organizationReferenceTransaction(tx)),
    });

type ExplicitScopedDbOptions = {
  workspaceIds: readonly SafeId<"workspace">[];
  organizationId: SafeId<"organization">;
  userId: SafeId<"user"> | null;
  /** Authenticated request decisions reused for that request only. */
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
  /** A request scope passes `TRANSACTION_DEADLINE.request`; background work none. */
  deadline?: TransactionDeadline | undefined;
};

const WORKSPACE_SCOPE_ATTENUATOR: unique symbol = Symbol(
  "stella.workspaceScopeAttenuator",
);

type AttenuatableDatabase<TDatabase> = {
  readonly [WORKSPACE_SCOPE_ATTENUATOR]: (
    workspaceIds: readonly SafeId<"workspace">[],
  ) => TDatabase;
};

const hasWorkspaceScopeAttenuator = <TDatabase>(
  database: TDatabase,
): database is TDatabase & AttenuatableDatabase<TDatabase> =>
  (typeof database === "function" ||
    (typeof database === "object" && database !== null)) &&
  WORKSPACE_SCOPE_ATTENUATOR in database;

const intersectExplicitWorkspaceIds = (
  current: readonly SafeId<"workspace">[],
  requested: readonly SafeId<"workspace">[],
): SafeId<"workspace">[] => {
  const allowed = new Set<string>(current);
  return requested.filter((workspaceId) => allowed.has(workspaceId));
};

/**
 * Narrow a scoped database handle to an explicit workspace subset.
 *
 * Membership handles switch into explicit mode for the requested subset, and
 * explicit handles intersect with their existing list so attenuation can never
 * widen access. Handles without an attenuator (e.g. unit-test mocks) pass
 * through unchanged.
 */
export const attenuateScopedDb = <TScopedDb>(
  scopedDb: TScopedDb,
  workspaceIds: readonly SafeId<"workspace">[],
): TScopedDb =>
  hasWorkspaceScopeAttenuator(scopedDb)
    ? scopedDb[WORKSPACE_SCOPE_ATTENUATOR](workspaceIds)
    : scopedDb;

/** Result-wrapped companion to `attenuateScopedDb`. */
export const attenuateSafeDb = <TSafeDb>(
  safeDb: TSafeDb,
  workspaceIds: readonly SafeId<"workspace">[],
): TSafeDb =>
  hasWorkspaceScopeAttenuator(safeDb)
    ? safeDb[WORKSPACE_SCOPE_ATTENUATOR](workspaceIds)
    : safeDb;

const LIVE_MEMBERSHIP: unique symbol = Symbol("stella.liveMembership");

type LiveMembershipDatabase<TDatabase> = {
  readonly [LIVE_MEMBERSHIP]: () => TDatabase;
};

const hasLiveMembership = <TDatabase>(
  database: TDatabase,
): database is TDatabase & LiveMembershipDatabase<TDatabase> =>
  typeof database === "function" && LIVE_MEMBERSHIP in database;

/**
 * The same handle without its server-validated workspaces: every transaction
 * reads the actor's membership as it is then. For work that outlasts the
 * request that proved those workspaces, such as the tools of a chat turn.
 *
 * An explicit handle names its workspaces without a membership to read, so it
 * answers itself; one built without the factories here (a unit-test mock)
 * passes through unchanged.
 */
export const onLiveMembership = <TDatabase>(database: TDatabase): TDatabase =>
  hasLiveMembership(database) ? database[LIVE_MEMBERSHIP]() : database;

const ONE_MATTER: unique symbol = Symbol("stella.oneMatter");

type OneMatterDatabase<TDatabase> = {
  readonly [ONE_MATTER]: (matterId: SafeId<"workspace">) => TDatabase;
};

const hasOneMatter = <TDatabase>(
  database: TDatabase,
): database is TDatabase & OneMatterDatabase<TDatabase> =>
  typeof database === "function" && ONE_MATTER in database;

/**
 * The same handle for work on one matter's documents. Some tables admit only
 * the workspaces a transaction names, so a handle on live membership names
 * this one: each transaction first reads whether the actor reaches the matter
 * then, and sees that matter alone, or nothing.
 *
 * Unlike `attenuateSafeDb`, it never outlives the membership. A handle that
 * already names the matter, an explicit one, and one built outside the
 * factories here answer themselves.
 */
export const onMatter = <TSafeDb>(
  safeDb: TSafeDb,
  matterId: SafeId<"workspace">,
): TSafeDb => (hasOneMatter(safeDb) ? safeDb[ONE_MATTER](matterId) : safeDb);

type ScopedDbRunner<TTransaction extends ScopedTransactionBase> = <T>(
  fn: (tx: TTransaction) => Promise<T>,
) => Promise<T>;

type SafeDbRunner<TTransaction extends ScopedTransactionBase> = <T>(
  fn: (tx: TTransaction) => Promise<T>,
  retry?: SafeDbRetryConfig<SafeDbError>,
) => Promise<Result<T, SafeDbError>>;

const READ_SNAPSHOT_RUNNER: unique symbol = Symbol("stella.readSnapshotRunner");

/** A handle that can also open a snapshot: what every member handler gets. */
export type SnapshotSafeDb<TTransaction = Transaction> =
  SafeDb<TTransaction> & {
    readonly [READ_SNAPSHOT_RUNNER]: SafeDb<TTransaction>;
  };

type SnapshotSafeDbParts<TTransaction> = {
  run: SafeDb<TTransaction>;
  runInSnapshot: SafeDb<TTransaction>;
  /** The same handle over an explicit subset of its workspaces. */
  narrow: (
    workspaceIds: readonly SafeId<"workspace">[],
  ) => SnapshotSafeDb<TTransaction>;
  /** The same handle without server-validated workspaces (`onLiveMembership`). */
  live: () => SnapshotSafeDb<TTransaction>;
  /** The same handle for work on one of its workspaces (`onMatter`). */
  matter: (matterId: SafeId<"workspace">) => SnapshotSafeDb<TTransaction>;
};

/** The one place that puts a handle's abilities together. */
export const composeSafeDb = <TTransaction>({
  live,
  matter,
  narrow,
  run,
  runInSnapshot,
}: SnapshotSafeDbParts<TTransaction>): SnapshotSafeDb<TTransaction> => {
  const safeDb = async <T>(
    fn: (tx: TTransaction) => Promise<T>,
    retry?: SafeDbRetryConfig<SafeDbError>,
  ) => await run(fn, retry);
  safeDb[WORKSPACE_SCOPE_ATTENUATOR] = narrow;
  safeDb[LIVE_MEMBERSHIP] = live;
  safeDb[ONE_MATTER] = matter;
  safeDb[READ_SNAPSHOT_RUNNER] = runInSnapshot;
  return safeDb;
};

export const opensSnapshots = <TTransaction>(
  safeDb: SafeDb<TTransaction>,
): safeDb is SnapshotSafeDb<TTransaction> => READ_SNAPSHOT_RUNNER in safeDb;

/**
 * Name what opens a snapshot for a handle built outside the factories here.
 * The result is a new handle without the other's abilities, so one that
 * already opens snapshots is refused.
 */
export const withSnapshotRunner = <TTransaction>(
  safeDb: SafeDb<TTransaction>,
  runInSnapshot: SafeDb<TTransaction>,
): SnapshotSafeDb<TTransaction> => {
  if (opensSnapshots(safeDb)) {
    return panic("This handle already opens snapshots");
  }
  const withRunner = async <T>(
    fn: (tx: TTransaction) => Promise<T>,
    retry?: SafeDbRetryConfig<SafeDbError>,
  ) => await safeDb(fn, retry);
  withRunner[READ_SNAPSHOT_RUNNER] = runInSnapshot;
  return withRunner;
};

/**
 * Run a read of several statements on one snapshot, in the handle's own
 * scope. The transaction refuses writes.
 */
export const readInSnapshot = async <TTransaction, T>(
  safeDb: SnapshotSafeDb<TTransaction>,
  read: (tx: TTransaction) => Promise<T>,
): Promise<Result<T, SafeDbError>> => await safeDb[READ_SNAPSHOT_RUNNER](read);

/** An explicit workspace scope that a request context opens under its deadline. */
export const createExplicitScopedDb = <
  TTransaction extends ScopedTransactionBase,
>(
  database: RlsDatabase<TTransaction>,
  {
    workspaceIds,
    organizationId,
    userId,
    featureAccessSnapshot,
    deadline,
  }: ExplicitScopedDbOptions,
): ScopedDbRunner<TTransaction> => {
  const frozenWorkspaceIds = snapshotExplicitWorkspaceIds(workspaceIds);
  const scopedDb = async <T>(
    fn: (tx: TTransaction) => Promise<T>,
  ): Promise<T> =>
    await runScopedTransaction({
      database,
      workspaceScope: {
        type: WORKSPACE_ACCESS_MODE.explicit,
        workspaceIds: frozenWorkspaceIds,
      },
      organizationId,
      userId,
      featureAccessSnapshot,
      deadline,
      fn,
    });
  scopedDb[WORKSPACE_SCOPE_ATTENUATOR] = (
    narrowedWorkspaceIds: readonly SafeId<"workspace">[],
  ) =>
    createExplicitScopedDb(database, {
      workspaceIds: intersectExplicitWorkspaceIds(
        frozenWorkspaceIds,
        narrowedWorkspaceIds,
      ),
      organizationId,
      userId,
      featureAccessSnapshot,
      deadline,
    });
  return scopedDb;
};

/**
 * A transaction on the application role with no tenant settings, for a call
 * that carries only a token. Every row policy is closed in it, so it reaches
 * nothing but what a SECURITY DEFINER lookup hands back for that token.
 */
export const createTenantlessDb =
  <TTransaction extends ScopedTransactionBase>(
    database: RlsDatabase<TTransaction>,
  ) =>
  async <T>(fn: (tx: TTransaction) => Promise<T>): Promise<T> =>
    await withAggregateTransaction(database, async (tx: TTransaction) => {
      await tx.execute(
        // A pooled connection may carry session defaults. Shadow them for
        // this transaction without opening an explicit workspace scope.
        sql`SELECT
          ${transactionRole(tx, stella.name)},
          set_config('${sql.raw(SETTING_ORGANIZATION_ID)}', '', true),
          set_config('${sql.raw(SETTING_USER_ID)}', '', true),
          set_config('${sql.raw(SETTING_WORKSPACE_ACCESS_MODE)}', '', true),
          set_config('${sql.raw(SETTING_WORKSPACE_IDS)}', '{}', true),
          set_config('app.enabled_features', '[]', true)`,
      );
      return await fn(tx);
    });

type MembershipScopedDbOptions = {
  /** Authenticated request decisions reused for that request only. */
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
  organizationId: SafeId<"organization">;
  /**
   * Small, operation-bounded set whose access was already proved by trusted
   * server code. These IDs remain authorized for the lifetime of each scoped
   * transaction, even if that transaction removes the actor's membership.
   * Never populate this from raw input or with a user's full workspace set.
   */
  serverValidatedWorkspaceIds: readonly SafeId<"workspace">[];
  userId: SafeId<"user">;
  /** A request scope passes `TRANSACTION_DEADLINE.request`; background work none. */
  deadline?: TransactionDeadline | undefined;
};

/**
 * Create an RLS scope derived from organization/user membership plus an
 * explicit bounded authorization snapshot (an empty list means no pins).
 */
export const createMembershipScopedDb = <
  TTransaction extends ScopedTransactionBase,
>(
  database: RlsDatabase<TTransaction>,
  {
    organizationId,
    serverValidatedWorkspaceIds,
    userId,
    featureAccessSnapshot,
    deadline,
  }: MembershipScopedDbOptions,
): ScopedDbRunner<TTransaction> => {
  const scopedDb = async <T>(
    fn: (tx: TTransaction) => Promise<T>,
  ): Promise<T> =>
    await runScopedTransaction({
      database,
      workspaceScope: {
        type: WORKSPACE_ACCESS_MODE.membership,
        serverValidatedWorkspaceIds,
      },
      organizationId,
      userId,
      featureAccessSnapshot,
      deadline,
      fn,
    });
  scopedDb[WORKSPACE_SCOPE_ATTENUATOR] = (
    narrowedWorkspaceIds: readonly SafeId<"workspace">[],
  ) =>
    createExplicitScopedDb(database, {
      workspaceIds: [...narrowedWorkspaceIds],
      organizationId,
      userId,
      featureAccessSnapshot,
      deadline,
    });
  scopedDb[LIVE_MEMBERSHIP] = () =>
    createMembershipScopedDb(database, {
      organizationId,
      serverValidatedWorkspaceIds: [],
      userId,
      featureAccessSnapshot,
      deadline,
    });
  return scopedDb;
};

export type CreateIngestionDbOptions = {
  /**
   * How long a batch keeps trying to enter the corpus schema lane. Pass the
   * caller's own transaction budget: a batch that has outlived it must fail
   * here rather than enter the lane late and run its work after the caller
   * gave up on it.
   */
  laneWaitMs?: number;
  signal?: AbortSignal;
};

type IngestionRoleOptions = {
  /**
   * `if-member` leaves a login that may not take the ingestion role in its own
   * one, for reads a login that only reads makes too. A write states nothing
   * and is refused.
   */
  ingestionRole?: "required" | "if-member";
};

// SET LOCAL ROLE stella_ingestion per transaction. Used by the
// case-law ingestion daemon — narrowed to writes on case_law_*
// (see 20260516000000_case_law_ingestion_role). No app.* settings
// because the corpus is global; there is no tenant to scope.
//
// Every transaction holds the corpus schema lane shared for its duration:
// this is the write boundary every corpus batch goes through, so an upgrade
// that takes the lane exclusive knows no batch is in flight (see
// corpus-schema-lane.ts). A batch that meets an upgrade backs off at its own
// boundary, rather than mid-write, until the lane is free again or its
// budget is spent.
export const createIngestionDb =
  <TTransaction extends ScopedTransactionBase>(
    database: RlsDatabase<TTransaction>,
    {
      ingestionRole = "required",
      laneWaitMs,
      signal,
    }: CreateIngestionDbOptions & IngestionRoleOptions = {},
  ) =>
  async <T>(
    fn: (tx: TTransaction) => Promise<T>,
    options: CreateIngestionDbOptions = {},
  ): Promise<T> =>
    await runUnderCorpusSchemaLane({
      database,
      work: async (tx) => {
        await (ingestionRole === "required"
          ? enterIngestionRole(tx)
          : enterIngestionRoleIfMember(tx));
        return await fn(tx);
      },
      ...(laneWaitMs === undefined ? {} : { laneWaitMs }),
      ...(signal === undefined ? {} : { signal }),
      ...options,
    });

const enterIngestionRole = async (tx: ScopedTransactionBase) => {
  await tx.execute(
    sql`SELECT set_config('role', '${sql.raw(stellaIngestion.name)}', true)`,
  );
};

const enterIngestionRoleIfMember = async (tx: ScopedTransactionBase) => {
  await tx.execute(
    sql`SELECT CASE WHEN pg_catalog.pg_has_role(current_user, '${sql.raw(stellaIngestion.name)}', 'SET')
      THEN set_config('role', '${sql.raw(stellaIngestion.name)}', true) END`,
  );
};

type ReceiptedIngestionDbOptions<TTransaction extends ScopedTransactionBase> =
  CreateIngestionDbOptions & {
    before: (tx: TTransaction) => Promise<void>;
    after: (tx: TTransaction) => Promise<void>;
  };

/**
 * The ingestion runner of a canonical write that keeps owner-only receipts in
 * the same transaction: `before` and `after` run as the owner around the
 * ingestion role. `before` locks the source and the decision the receipt is
 * for, so it is the runner's fence: a write that takes the citation graph or
 * its upload's addresses takes them first.
 */
export const createReceiptedIngestionDb = <
  TTransaction extends ScopedTransactionBase,
>(
  database: RlsDatabase<TTransaction>,
  { before, after, ...options }: ReceiptedIngestionDbOptions<TTransaction>,
): FencedTransactionRunner<TTransaction> =>
  fenceTransactions({
    open: async (fn) =>
      await runUnderCorpusSchemaLane({
        database,
        work: async (tx) => {
          const row = executedRows(
            await tx.execute(sql`SELECT current_user AS role`),
          ).at(0);
          const owner = isRecord(row) ? row["role"] : null;
          if (typeof owner !== "string") {
            return panic("Receipted transaction has no owner role");
          }
          const value = await fn(tx);
          await tx.execute(sql`SELECT ${transactionRole(tx, owner)}`);
          await after(tx);
          return value;
        },
        ...options,
      }),
    enter: async (tx) => {
      await before(tx);
      await enterIngestionRole(tx);
    },
  });

type SafeDbRunnerOptions<TTransaction extends ScopedTransactionBase> = Omit<
  RunScopedTransactionOptions<TTransaction, never>,
  "fn" | "isolation" | "organizationRow"
> & {
  /** The same scope over an explicit subset of its workspaces. */
  narrow: (
    workspaceIds: readonly SafeId<"workspace">[],
  ) => SnapshotSafeDb<TTransaction>;
  /** The same scope without server-validated workspaces. */
  live: () => SnapshotSafeDb<TTransaction>;
  /** The same scope for work on one of its workspaces. */
  matter: (matterId: SafeId<"workspace">) => SnapshotSafeDb<TTransaction>;
};

const safeDbRunner = <TTransaction extends ScopedTransactionBase>({
  live,
  matter,
  narrow,
  ...scope
}: SafeDbRunnerOptions<TTransaction>): SnapshotSafeDb<TTransaction> => {
  const runWith =
    (isolation?: "read-snapshot"): SafeDbRunner<TTransaction> =>
    async (fn, retry) =>
      await Result.tryPromise(
        {
          try: async () =>
            await runScopedTransaction({ ...scope, isolation, fn }),
          catch: toSafeDbError,
        },
        retry,
      );
  return composeSafeDb({
    run: runWith(),
    runInSnapshot: runWith("read-snapshot"),
    narrow,
    live,
    matter,
  });
};

/** Result-wrapped form of createExplicitScopedDb. */
export const createExplicitSafeDb = <
  TTransaction extends ScopedTransactionBase,
>(
  database: RlsDatabase<TTransaction>,
  {
    workspaceIds,
    organizationId,
    userId,
    featureAccessSnapshot,
    deadline,
  }: ExplicitScopedDbOptions,
): SnapshotSafeDb<TTransaction> => {
  const frozenWorkspaceIds = snapshotExplicitWorkspaceIds(workspaceIds);
  const safeDb: SnapshotSafeDb<TTransaction> = safeDbRunner({
    database,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.explicit,
      workspaceIds: frozenWorkspaceIds,
    },
    organizationId,
    userId,
    featureAccessSnapshot,
    deadline,
    narrow: (narrowedWorkspaceIds) =>
      createExplicitSafeDb(database, {
        workspaceIds: intersectExplicitWorkspaceIds(
          frozenWorkspaceIds,
          narrowedWorkspaceIds,
        ),
        organizationId,
        userId,
        featureAccessSnapshot,
        deadline,
      }),
    live: () => safeDb,
    matter: () => safeDb,
  });
  return safeDb;
};

/** A membership scope for work on one matter, read anew by each transaction. */
const createMatterSafeDb = <TTransaction extends ScopedTransactionBase>(
  database: RlsDatabase<TTransaction>,
  {
    matterId,
    ...identity
  }: Omit<MembershipScopedDbOptions, "serverValidatedWorkspaceIds"> & {
    matterId: SafeId<"workspace">;
  },
): SnapshotSafeDb<TTransaction> => {
  const within = (workspaceIds: readonly SafeId<"workspace">[]) =>
    workspaceIds.includes(matterId)
      ? safeDb
      : createExplicitSafeDb(database, { ...identity, workspaceIds: [] });
  const live = createMembershipSafeDb(database, {
    ...identity,
    serverValidatedWorkspaceIds: [],
  });
  const onOneMatter =
    (run: SafeDb<TTransaction>): SafeDb<TTransaction> =>
    async (fn, retry) =>
      await run(async (tx) => {
        await keepOneMatter(tx, matterId);
        return await fn(tx);
      }, retry);
  const safeDb: SnapshotSafeDb<TTransaction> = composeSafeDb({
    run: onOneMatter(live),
    runInSnapshot: onOneMatter(live[READ_SNAPSHOT_RUNNER]),
    narrow: within,
    live: () => safeDb,
    matter: (otherId) => within([otherId]),
  });
  return safeDb;
};

/** Result-wrapped form of createScopedDb for an explicit workspace scope. */
export const createSafeDb = <TTransaction extends ScopedTransactionBase>(
  database: RlsDatabase<TTransaction>,
  workspaceIds: readonly SafeId<"workspace">[],
  organizationId: SafeId<"organization">,
  userId: SafeId<"user"> | null,
) => createExplicitSafeDb(database, { workspaceIds, organizationId, userId });

/** Result-wrapped membership scope used by authenticated request contexts. */
export const createMembershipSafeDb = <
  TTransaction extends ScopedTransactionBase,
>(
  database: RlsDatabase<TTransaction>,
  {
    organizationId,
    serverValidatedWorkspaceIds,
    userId,
    featureAccessSnapshot,
    deadline,
  }: MembershipScopedDbOptions,
): SnapshotSafeDb<TTransaction> => {
  const safeDb: SnapshotSafeDb<TTransaction> = safeDbRunner({
    database,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.membership,
      serverValidatedWorkspaceIds,
    },
    organizationId,
    userId,
    featureAccessSnapshot,
    deadline,
    narrow: (narrowedWorkspaceIds) =>
      createExplicitSafeDb(database, {
        workspaceIds: [...narrowedWorkspaceIds],
        organizationId,
        userId,
        featureAccessSnapshot,
        deadline,
      }),
    live: () =>
      createMembershipSafeDb(database, {
        organizationId,
        serverValidatedWorkspaceIds: [],
        userId,
        featureAccessSnapshot,
        deadline,
      }),
    matter: (matterId) =>
      serverValidatedWorkspaceIds.includes(matterId)
        ? safeDb
        : createMatterSafeDb(database, {
            organizationId,
            userId,
            featureAccessSnapshot,
            deadline,
            matterId,
          }),
  });
  return safeDb;
};
