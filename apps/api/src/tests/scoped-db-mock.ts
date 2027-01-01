import { panic, Result } from "better-result";
import { getColumns } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { QueryPromise } from "drizzle-orm/query-promise";

import { member, organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import type { SafeDb, SafeDbRetryConfig, ScopedDb } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  featureEnrolments,
  fields,
  legalHolds,
  libraryEditions,
  organizationSettings,
  searchProjectionRepairQueue,
  workspaces,
} from "@/api/db/schema";
import { withSnapshotRunner } from "@/api/db/scoped";
import type { SnapshotSafeDb } from "@/api/db/scoped";
import { advisoryExecutionRows } from "@/api/tests/fixtures/aggregate-lock-order";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const pgDialect = new PgDialect();

const ISOLATION_QUERY = /current_setting\('transaction_isolation'\)/u;

const statementText = (statement: SQLWrapper | string): string =>
  typeof statement === "string"
    ? statement
    : pgDialect.sqlToQuery(statement.getSQL()).sql;

/** The transaction with a snapshot's isolation; the double does the rest. */
const inSnapshot = (transaction: Transaction): Transaction =>
  new Proxy(transaction, {
    get: (target, key) => {
      if (key === "execute") {
        return (statement: SQLWrapper | string): unknown =>
          ISOLATION_QUERY.test(statementText(statement))
            ? Promise.resolve([{ isolation: "repeatable read" }])
            : target.execute(statement);
      }
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") {
        return value;
      }
      if (key === "transaction") {
        // A savepoint reads the snapshot of the transaction around it.
        return async (run: (savepoint: Transaction) => Promise<unknown>) => {
          const result: unknown = await Reflect.apply(value, target, [
            async (savepoint: Transaction) => await run(inSnapshot(savepoint)),
          ]);
          return result;
        };
      }
      return (...args: readonly unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        return result;
      };
    },
  });

/**
 * The double has one transaction, so a snapshot read runs on it as well. Only
 * that read is told it has a snapshot: a complete read opened any other way is
 * refused here as it is in production.
 */
export const toSafeDbMock = (scopedDb: ScopedDb): SnapshotSafeDb => {
  const safeDb: SafeDb = async <T>(
    callback: (transaction: Transaction) => Promise<T>,
    _retry?: SafeDbRetryConfig,
  ) => await Result.tryPromise(async () => await scopedDb(callback));
  return withSnapshotRunner(
    safeDb,
    async (callback, retry) =>
      await safeDb(
        async (transaction) => await callback(inSnapshot(transaction)),
        retry,
      ),
  );
};

/**
 * A transaction double with what a real transaction offers code that nests
 * its work in a savepoint (an aggregate savepoint, a use recorded beside the
 * operation that made it): `transaction` opens a savepoint, which here is the
 * double itself, and `rollback` marks it a native transaction rather than a
 * reusable database. Members the double already has are kept.
 */
export const withSavepoints = <Tx extends object>(tx: Tx): Tx => {
  const double: Tx = {
    rollback: () => panic("The double rolls back by rejecting its callback"),
    transaction: async <Value>(run: (savepoint: Tx) => Promise<Value>) =>
      await run(double),
    ...tx,
  };
  return double;
};

type DocumentProcessingRunFindFirst =
  Transaction["query"]["documentProcessingRuns"]["findFirst"];

export const findNoDocumentProcessingRun = async (
  _input?: Parameters<DocumentProcessingRunFindFirst>[0],
): Promise<Awaited<ReturnType<DocumentProcessingRunFindFirst>>> =>
  await Promise.resolve(undefined);

type FeatureAccessMockOptions = {
  identity: Pick<typeof user.$inferSelect, "email" | "emailVerified"> | null;
  /** The person's "Use memory in answers"; on unless a test turns it off. */
  memoryInAnswers?: boolean;
  enrolments?: Pick<
    typeof featureEnrolments.$inferSelect,
    "featureId" | "organizationId" | "userId"
  >[];
};

type ScopedDbMockOptions = {
  letterhead?: { docx: Uint8Array | null; revision: string };
  authorizedWorkspaceIds?: readonly string[];
  siblingRows?: { name: string; parentId: string | null }[];
  featureAccess?: FeatureAccessMockOptions;
  visibleResources?: {
    entity?: readonly string[];
    entityVersion?: readonly string[];
    field?: readonly string[];
  };
  /** Matters a write still finds active once it holds their locks. */
  activeMatters?: readonly string[];
};

class FixtureQuery<TRow> extends QueryPromise<TRow[]> {
  private readonly rows: TRow[];

  constructor(rows: TRow[]) {
    super();
    this.rows = rows;
  }

  async execute() {
    return await Promise.resolve(this.rows);
  }
}

// Query fixtures provide the rows matching their select boundary. Keep the
// awaitable builder shape intact for locking and bounded reads.
export const createSelectQueryMock = <TRow>(rows: TRow[]) => {
  let rowOffset = 0;
  const limit = (count: number) => {
    const selected = rows.slice(rowOffset, rowOffset + count);
    return Object.assign(new FixtureQuery(selected), {
      for: async () => await Promise.resolve(selected),
    });
  };
  const offset = (count: number) => {
    rowOffset = count;
    return { limit };
  };
  const where = () =>
    Object.assign(new FixtureQuery(rows), {
      limit,
      offset,
      for: async () => await Promise.resolve(rows),
      orderBy: () => Object.assign(new FixtureQuery(rows), { limit, offset }),
    });
  type JoinedQuery = FixtureQuery<TRow> & {
    where: typeof where;
    innerJoin: () => JoinedQuery;
    leftJoin: () => JoinedQuery;
  };
  const from = (): JoinedQuery =>
    Object.assign(new FixtureQuery(rows), {
      where,
      innerJoin: from,
      leftJoin: from,
    });
  return { from };
};

/** The rows of a read of matters' status, or null when it reads another. */
const matterStatusRows = (
  columns: readonly unknown[],
  activeMatters: ScopedDbMockOptions["activeMatters"],
) =>
  activeMatters !== undefined &&
  columns.length === 2 &&
  columns.includes(workspaces.id) &&
  columns.includes(workspaces.status)
    ? activeMatters.map((id) => ({ id, status: "active" }))
    : null;

const fixtureSelect =
  (tx: unknown, options?: ScopedDbMockOptions) => (selection: unknown) => {
    const columns =
      typeof selection === "object" && selection !== null
        ? Object.values(selection)
        : [];
    if (columns.includes(organizationSettings.letterheadDocx)) {
      const row = options?.letterhead;
      return {
        from: (table: unknown) => {
          if (table !== organizationSettings) {
            return panic("Letterhead must come from organization settings");
          }
          return createSelectQueryMock(row ? [row] : []).from();
        },
      };
    }
    // Feature admission is infrastructure shared by every handler fixture.
    // Use schema columns, so a resource select with similar keys still delegates.
    if (
      columns.some((column) =>
        Object.values(getColumns(featureEnrolments)).some(
          (enrolmentColumn) => column === enrolmentColumn,
        ),
      )
    ) {
      const query = createSelectQueryMock(
        options?.featureAccess?.enrolments ?? [],
      );
      return {
        from: (table: unknown) => {
          if (table !== featureEnrolments) {
            return panic("Enrolment fixture must read feature enrolments");
          }
          return query.from();
        },
      };
    }
    if (columns.includes(user.memoryInAnswers)) {
      const query = createSelectQueryMock([
        { enabled: options?.featureAccess?.memoryInAnswers ?? true },
      ]);
      return {
        from: (table: unknown) => {
          if (table !== user) {
            return panic("Memory in answers fixture must read the user");
          }
          return query.from();
        },
      };
    }
    if (
      options?.featureAccess !== undefined &&
      columns.some(
        (column) => column === user.email || column === user.emailVerified,
      )
    ) {
      const { identity, enrolments = [] } = options.featureAccess;
      const query = createSelectQueryMock(
        identity === null
          ? []
          : [
              {
                ...identity,
                enrolledFeatureIds: enrolments.map(
                  ({ featureId }) => featureId,
                ),
              },
            ],
      );
      return {
        from: (table: unknown) => {
          if (table !== member) {
            return panic("Identity fixture must read membership");
          }
          return query.from();
        },
      };
    }
    if (
      typeof selection === "object" &&
      selection !== null &&
      "id" in selection &&
      Object.keys(selection).length === 1
    ) {
      for (const { table, ids } of [
        { table: entities, ids: options?.visibleResources?.entity },
        {
          table: entityVersions,
          ids: options?.visibleResources?.entityVersion,
        },
        { table: fields, ids: options?.visibleResources?.field },
      ]) {
        if (selection.id === table.id && ids !== undefined) {
          return createSelectQueryMock(ids.map((id) => ({ id })));
        }
      }
    }
    const matters = matterStatusRows(columns, options?.activeMatters);
    if (matters !== null) {
      return createSelectQueryMock(matters);
    }
    if (
      options?.siblingRows !== undefined &&
      typeof selection === "object" &&
      selection !== null &&
      "name" in selection &&
      selection.name === entities.name &&
      "parentId" in selection &&
      selection.parentId === entities.parentId
    ) {
      const query = createSelectQueryMock(options.siblingRows);
      return {
        from: (table: unknown) => {
          if (table !== entities) {
            return panic("Sibling fixture must read entities");
          }
          return query.from();
        },
      };
    }
    if (
      typeof tx !== "object" ||
      tx === null ||
      !("select" in tx) ||
      typeof tx.select !== "function"
    ) {
      // The double holds no legal holds and no library, so neither check
      // needs a fixture.
      return {
        from: (table: unknown) =>
          table === legalHolds ||
          (table === libraryEditions &&
            columns.length === 1 &&
            columns.at(0) === libraryEditions.id)
            ? createSelectQueryMock([]).from()
            : panic("Missing fixture select"),
      };
    }
    const result: unknown = Reflect.apply(tx.select, tx, [selection]);
    if (
      typeof result === "object" &&
      result !== null &&
      "from" in result &&
      typeof result.from === "function"
    ) {
      const from = result.from;
      return {
        ...result,
        from: (table: unknown): unknown => {
          if (
            table === legalHolds ||
            (table === organization &&
              columns.length === 1 &&
              columns.at(0) === organization.id) ||
            (table === libraryEditions &&
              columns.length === 1 &&
              columns.at(0) === libraryEditions.id)
          ) {
            return createSelectQueryMock([]).from();
          }
          const query: unknown = Reflect.apply(from, result, [table]);
          return query;
        },
      };
    }
    return result;
  };

// The legal-hold organization fence (see lockLegalHoldOrganizations) takes an
// advisory lock per organization. The double holds no locks and no holds, so
// it answers the fence itself; every other statement reaches the test's own
// execute, which then never needs to know about the fence.
const LEGAL_HOLD_ORGANIZATION_FENCE =
  /pg_advisory_xact_lock(?:_shared)?\(\$\d+, hashtext\(ordered\.id\)\)/u;

// A member's new message is admitted in one statement (`admitMemberMessageOnTx`)
// that reads the thread's waiting turn and queue. The double stores neither,
// so it answers that the message is admitted.
const MEMBER_MESSAGE_ADMISSION = /^\s*WITH awaiting AS \(/u;

// A chat's row is locked in one statement that takes the hold fence first
// (`lockChatThreadWithLegalHoldFence`); the double finds the row.
const CHAT_THREAD_WITH_LEGAL_HOLD_FENCE =
  /^\s*WITH fence AS MATERIALIZED \(SELECT pg_advisory_xact_lock_shared\(/u;

const executeWithLegalHoldFence = async (
  tx: unknown,
  statement: SQLWrapper | string,
): Promise<unknown> => {
  const text = statementText(statement);
  if (LEGAL_HOLD_ORGANIZATION_FENCE.test(text)) {
    return [];
  }
  if (CHAT_THREAD_WITH_LEGAL_HOLD_FENCE.test(text)) {
    return [{ id: "locked-chat-thread" }];
  }
  if (MEMBER_MESSAGE_ADMISSION.test(text)) {
    return [
      {
        awaiting: false,
        queued: false,
        released: false,
        same_id: false,
        kept: false,
      },
    ];
  }
  if (
    typeof tx !== "object" ||
    tx === null ||
    !("execute" in tx) ||
    typeof tx.execute !== "function"
  ) {
    // Advisory fences such as the contact capacity lock read no fixture
    // data, so every handler that takes one acquires it here. Other
    // statements stay unanswered unless the test supplies `execute`.
    return advisoryExecutionRows(statement);
  }
  const result: unknown = await Reflect.apply(tx.execute, tx, [statement]);
  return result;
};

// A write marks what search has to rebuild in its own transaction
// (`enqueue*SearchRepairs`). The double keeps no queue, so it takes the mark
// itself unless the test's insert answers it.
const withSearchMarks = (tx: unknown) => {
  if (
    typeof tx !== "object" ||
    tx === null ||
    !("insert" in tx) ||
    typeof tx.insert !== "function"
  ) {
    return {};
  }
  const { insert } = tx;
  return {
    insert: (table: unknown): unknown => {
      const answer: unknown = Reflect.apply(insert, tx, [table]);
      const answersMark =
        typeof answer === "object" && answer !== null && "select" in answer;
      return table === searchProjectionRepairQueue && !answersMark
        ? {
            select: () => ({
              onConflictDoUpdate: async () => await Promise.resolve(),
            }),
          }
        : answer;
    },
  };
};

/** What the real builder offers after `with`, all of it. */
const STATEMENTS_AFTER_WITH = {
  delete: true,
  insert: true,
  select: true,
  selectDistinct: true,
  selectDistinctOn: true,
  update: true,
} as const satisfies Record<keyof ReturnType<Transaction["with"]>, true>;

/**
 * A statement can carry a common table, as the search mark of a chat does:
 * `tx.with(mark).update(...)`. The statements after `with` are the double's
 * own, so a test's answer to a statement holds with a common table and
 * without one. A test that scripts `$with` and `with` keeps its script.
 */
const withCommonTables = <Members extends Record<string, unknown>>(
  members: Members,
) => ({
  $with: () => ({ as: (query: unknown) => query }),
  with: () =>
    Object.fromEntries(
      Object.entries(members).filter(([name]) => name in STATEMENTS_AFTER_WITH),
    ),
  ...members,
});

export const createScopedDbMock = (
  tx: unknown,
  options?: ScopedDbMockOptions,
) => {
  let callCount = 0;

  const scopedDb: ScopedDb = async <T>(
    callback: (transaction: Transaction) => Promise<T>,
  ) => {
    callCount += 1;
    // Tests provide only the transaction members touched by the handler.
    const providedQuery =
      typeof tx === "object" &&
      tx !== null &&
      "query" in tx &&
      typeof tx.query === "object" &&
      tx.query !== null
        ? tx.query
        : {};
    const providedDocumentProcessingRuns =
      "documentProcessingRuns" in providedQuery &&
      typeof providedQuery.documentProcessingRuns === "object" &&
      providedQuery.documentProcessingRuns !== null
        ? providedQuery.documentProcessingRuns
        : {};
    const transaction = withCommonTables({
      ...(options?.authorizedWorkspaceIds === undefined
        ? {}
        : {
            selectDistinct: () =>
              createSelectQueryMock(
                options.authorizedWorkspaceIds?.map((id) => ({ id })) ?? [],
              ),
          }),
      ...(typeof tx === "object" && tx !== null ? tx : {}),
      execute: async (statement: SQLWrapper | string): Promise<unknown> =>
        await executeWithLegalHoldFence(tx, statement),
      ...withSearchMarks(tx),
      query: {
        ...providedQuery,
        documentProcessingRuns: {
          findFirst: findNoDocumentProcessingRun,
          ...providedDocumentProcessingRuns,
        },
      },
      select: fixtureSelect(tx, options),
    });
    return await callback(transactionDouble(transaction));
  };

  return {
    getCallCount: () => callCount,
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
  };
};
