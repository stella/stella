import { panic, Result, TaggedError } from "better-result";
import type { ReservedSQL } from "bun";
import {
  and,
  asc,
  eq,
  getColumns,
  getColumnTable,
  getTableName,
  gt,
  inArray,
  is,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  SQL,
  sql,
} from "drizzle-orm";
import type { SQLWrapper, Subquery } from "drizzle-orm";
import { getTableConfig, PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type {
  LockConfig,
  LockStrength,
} from "drizzle-orm/pg-core/query-builders/select.types";
import * as v from "valibot";

import { READER_ANNOTATION_MAX_SPANS } from "@stll/api-contract/legal-reader-annotations";
import {
  WORKSPACE_STATUS,
  WORKSPACE_STATUSES,
} from "@stll/api-contract/workspace-status";
import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";
import { sleep as sleepFor } from "@stll/concurrency/sleep";
import { declareFingerprintFields } from "@stll/errors";
import type { InvoiceDocumentType } from "@stll/invoicing";
import { Temporal } from "@stll/time";

import { advisoryLineChannel } from "@/api/db/advisory-line-channel";
import {
  member,
  organization,
  scimGroupMember,
  scimProjectionGrant,
  scimSubject,
  scimUser,
} from "@/api/db/auth-schema";
import { CORPUS_SCHEMA_LANE } from "@/api/db/corpus-schema-lane";
import { lifecycleIs } from "@/api/db/literal-comparison";
import type {
  OnlineMigrationConnection,
  OnlineMigrationParam,
} from "@/api/db/online-migration-connection";
import { allOf, anyOf } from "@/api/db/predicates";
import { stella } from "@/api/db/rls";
import type {
  AgentSkillScope,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawFailureEvidenceRetryRecords,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
  caseLawReconciliationItems,
  InvoiceStatus,
  legislationSources,
} from "@/api/db/schema";
import {
  accountDeletionRemainders,
  agentSkillCitations as citations,
  agentSkillComments,
  agentSkillLawJobs,
  agentSkillProposals,
  agentSkills,
  billingArrangements,
  billingCodes,
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawDecisionIdentifiers,
  caseLawReconciliationWalks,
  caseLawReplayBatches,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
  chatRunLogs,
  chatSubagentRuns,
  chatThreads,
  chatTurns,
  clauses,
  clauseVariants,
  contacts,
  correspondenceAllowedSenders,
  desktopEditSessions,
  documentReviewRuns,
  documentTypes,
  docxSuggestions,
  entities,
  entityVersions,
  entityViews,
  fields,
  fileChatThreads,
  folioCollabRooms,
  invoiceLines,
  invoices,
  invoiceSends,
  legalHolds,
  legalListFactDetails,
  legalListItems,
  legalLists,
  legalReaderAnnotations,
  legislationCorrigenda,
  legislationDocuments,
  libraryEditions,
  libraryRevisions,
  libraryWorks,
  mcpUserConnections,
  numberSeries,
  numberSeriesCounters,
  organizationDataExports,
  organizationFileUsage,
  organizationSettings,
  pdfSigningSessions,
  properties,
  requestIdempotencyReceipts,
  sellerProfiles,
  settlementAccounts,
  templates,
  timeEntries,
  workspaceMembers,
  workspaces,
  workspaceViews,
} from "@/api/db/schema";
import {
  setSharedLockTimeout,
  sharedLocalLockTimeoutExpression,
  withSharedTransactionTimeoutRestoration,
} from "@/api/db/shared-pool-timeouts";
import { terminateReserved } from "@/api/db/sql-close";
import type { Transaction } from "@/api/db/types";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import type { SafeId } from "@/api/lib/branded-types";
import { sameStoredCaseNumberKeySql } from "@/api/lib/case-law/case-number-match-key";
import { accountAllowsAccess } from "@/api/lib/db/account-access-predicate";
import {
  type AdvisoryLockLine,
  callGivingWay,
  type GiveWayOutcome,
  pollAdvisoryLockInLine,
} from "@/api/lib/db/advisory-lock-poll";
import { CASE_LAW_BULK_LOAD_RUN } from "@/api/lib/db/case-law-bulk-load-run";
import {
  CASE_LAW_MAINTENANCE_LANE,
  CASE_LAW_MAINTENANCE_LANE_LINE,
} from "@/api/lib/db/case-law-maintenance-lane-key";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readBounded, readCapped } from "@/api/lib/db/read-bounded";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { editOnDocument } from "@/api/lib/desktop-edit-session-predicates";
import {
  DOCUMENT_REVIEW_RUN_ACTIVE_STATUSES,
  DOCUMENT_REVIEW_RUN_EXECUTOR,
} from "@/api/lib/document-review/run-contract";
import { openTransactionCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { CORPUS_PROJECTION_IDENTIFIER_READ_PER_DECISION } from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import {
  corpusUploadLeaseRemainingMs,
  corpusUploadTimeHasCome,
} from "@/api/lib/legal-search/corpus-upload-lease";
import { LIMITS } from "@/api/lib/limits";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import {
  brandPersistedCaseLawSourceId,
  brandPersistedOrganizationId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";
import { columnsOfPlaybook } from "@/api/lib/workflow/playbook-columns";

import aggregateChains from "./aggregate-chain-entries/registry.gen";
import type { AggregateLockHolder } from "./aggregate-lock-definition";
import type { AggregateIdentities } from "./aggregate-lock-entries/identities.gen";
import aggregateLocks from "./aggregate-lock-entries/registry.gen";

/** Registered blocking chains share one physical transaction order. */
export const AGGREGATE_LOCKS = { ...aggregateLocks } as const;

export type AggregateName = keyof typeof AGGREGATE_LOCKS;

const grantedLock = v.object({ granted: v.boolean() });

/** Nontransactional corpus index maintenance shares the schema migration lane.
 * The caller owns the physical connection and closes it to release the lane. */
export const tryShareCorpusSchemaLaneForMaintenance = async (
  connection: Pick<OnlineMigrationConnection, "query">,
) =>
  v.parse(
    grantedLock,
    (
      await connection.query(
        "SELECT pg_try_advisory_lock_shared(hashtext($1), hashtext($2)) AS granted",
        [CORPUS_SCHEMA_LANE.domain, CORPUS_SCHEMA_LANE.lane],
      )
    ).at(0),
  ).granted;

/** A reserved session's parameterized statements (Bun SQL `unsafe`). */
export type CaseLawMaintenanceLaneSession = {
  unsafe: (
    statement: string,
    values: string[],
  ) => PromiseLike<readonly Record<string, unknown>[]>;
};

/**
 * One half of an `(int, int)` advisory key: a fixed namespace, or the
 * `hashtext` of a name. Postgres stores the halves in pg_locks.classid and
 * objid, with objsubid 2.
 */
type AdvisoryKeyHalf =
  { readonly integer: number } | { readonly hashOf: string };

type AdvisoryPairKey = readonly [AdvisoryKeyHalf, AdvisoryKeyHalf];

/** A session that runs parameterized text (Bun SQL `unsafe`). */
type AdvisoryLineSession = {
  unsafe: (statement: string, values: string[]) => PromiseLike<unknown>;
};

/**
 * Every line's arrival tickets share this class, the high half of a bigint
 * advisory key (pg_locks objsubid 1); the low half is the ticket. Tickets are
 * drawn from one counter per database, so their order is a total arrival
 * order across all lines, and comparing them within one line is exact.
 */
export const ADVISORY_LINE_TICKET_CLASS = 0x0f_10_cd_c0;

/** One half as an int4 expression, its value appended to `values`. */
const halfExpression = (half: AdvisoryKeyHalf, values: string[]) => {
  if ("integer" in half) {
    values.push(String(half.integer));
    return `$${String(values.length)}::integer`;
  }
  values.push(half.hashOf);
  return `hashtext($${String(values.length)}::text)`;
};

/** The two arguments of the `(int, int)` lock functions. */
const pairExpression = (key: AdvisoryPairKey, values: string[]) =>
  `${halfExpression(key[0], values)}, ${halfExpression(key[1], values)}`;

/** pg_locks predicates naming one `(int, int)` key in this database. */
const pairKeyIs = (alias: string, key: AdvisoryPairKey, values: string[]) =>
  `${alias}.locktype = 'advisory'
            AND ${alias}.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
            AND ${alias}.classid = (${halfExpression(key[0], values)})::oid
            AND ${alias}.objid = (${halfExpression(key[1], values)})::oid
            AND ${alias}.objsubid = 2`;

const pairLockedBy = (alias: string, key: AdvisoryPairKey, values: string[]) =>
  `${pairKeyIs(alias, key, values)}
            AND ${alias}.granted`;

const grantedRow = async (
  session: AdvisoryLineSession,
  statement: string,
  values: string[],
) =>
  v.parse(grantedLock, firstSessionRow(await session.unsafe(statement, values)))
    .granted;

const ticketRow = v.object({ granted: v.boolean(), ticket: v.number() });

/** A try from the line, and whether it ran on the backend that joined it. */
const lineTryRow = v.object({
  granted: v.boolean(),
  same_backend: v.boolean(),
});

const joinedRow = v.object({ granted: v.boolean(), pid: v.number() });

/**
 * A pooled client replaces a backend that ended, so a waiter whose session
 * died would otherwise go on polling from a new backend that holds neither
 * the line key nor its ticket. Its place went with the old backend, so the
 * wait ends here instead.
 */
const lineSessionReplaced = async (): Promise<never> =>
  await Promise.reject(
    new Error(
      "The session standing in this lock's line ended, and its place in line with it; wait again on a new session",
    ),
  );

/** Drawing a ticket loses only to a concurrent draw of the same number. */
const MAX_TICKET_DRAWS = 64;

/**
 * The line of waiters beside one session-level advisory lock, in arrival
 * order. A waiter refused at its first try holds the line key shared and an
 * arrival ticket; a later try succeeds only while no other session in the
 * line holds a lower ticket, so the waiter that has stood longest takes the
 * lock next, as Postgres's own lock queue did. Both keys are session-level:
 * a waiter whose session ends leaves the line with it, and nobody has to
 * clean up after it.
 */
const advisoryLockLine = (
  session: AdvisoryLineSession,
  {
    lock,
    line,
    queueBehindTransactionsMs,
    retire,
  }: {
    lock: AdvisoryPairKey;
    line: AdvisoryPairKey;
    /**
     * For a lock that transactions also take, blocking in Postgres: how long
     * the first in line may queue there when one of them holds it. Tries
     * alone lose to overlapping transactions, which hand the lock to each
     * other and leave no moment it is free. A holder outside a transaction
     * may keep the lock for long, so nobody ever queues behind that one.
     */
    queueBehindTransactionsMs?: number;
    /** Ends `session` at once; its owner knows how (see `AdvisoryLockLine.retire`). */
    retire: () => Promise<void>;
  },
): AdvisoryLockLine => {
  // `pid` is the backend that joined the line: the ticket and line key live
  // only there.
  const state: { ticket: number | null; pid: number | null } = {
    ticket: null,
    pid: null,
  };
  const drawTicket = async (): Promise<number> => {
    for (let draw = 0; draw < MAX_TICKET_DRAWS; draw += 1) {
      const drawn = v.parse(
        ticketRow,
        firstSessionRow(
          await session.unsafe(
            `SELECT next.ticket::integer AS ticket,
                    pg_try_advisory_lock(($1::bigint << 32) | next.ticket) AS granted
               FROM (SELECT coalesce(max(t.objid::bigint), 0) + 1 AS ticket
                       FROM pg_catalog.pg_locks t
                      WHERE t.locktype = 'advisory'
                        AND t.granted
                        AND t.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
                        AND t.classid = $1::integer::oid
                        AND t.objsubid = 1) next`,
            [String(ADVISORY_LINE_TICKET_CLASS)],
          ),
        ),
      );
      if (drawn.granted) {
        return drawn.ticket;
      }
    }
    return panic(
      `No line ticket after ${String(MAX_TICKET_DRAWS)} draws; another session holds tickets out of order`,
    );
  };
  return {
    tryBehindLine: async () => {
      const values: string[] = [];
      const inLine = pairLockedBy("l", line, values);
      const target = pairExpression(lock, values);
      return await grantedRow(
        session,
        `SELECT CASE WHEN EXISTS (
             SELECT 1 FROM pg_catalog.pg_locks l
              WHERE ${inLine}
                AND l.pid <> pg_backend_pid())
           THEN false
           ELSE pg_try_advisory_lock(${target})
           END AS granted`,
        values,
      );
    },
    tryInLine: async () => {
      const ticket =
        state.ticket ?? panic("A line try needs the ticket drawn on entry");
      const pid =
        state.pid ?? panic("A line try needs the backend that joined");
      const values: string[] = [];
      const inLine = pairLockedBy("l", line, values);
      const target = pairExpression(lock, values);
      values.push(String(ADVISORY_LINE_TICKET_CLASS), String(ticket));
      const classParam = `$${String(values.length - 1)}`;
      const ticketParam = `$${String(values.length)}`;
      values.push(String(pid));
      const pidParam = `$${String(values.length)}`;
      // A session in a transaction holds its virtualxid. The timeout is local
      // to this statement; nested CASE sets it before the lock is asked for.
      let queueBranch = "";
      if (queueBehindTransactionsMs !== undefined) {
        const heldByHolder = pairLockedBy("h", lock, values);
        const setLockTimeout = sharedLocalLockTimeoutExpression(
          queueBehindTransactionsMs,
          values,
        );
        queueBranch = `WHEN EXISTS (
                 SELECT 1 FROM held h
                   JOIN held x ON x.pid = h.pid
                  WHERE ${heldByHolder}
                    AND x.locktype = 'virtualxid'
                    AND x.granted)
               THEN CASE WHEN ${setLockTimeout} IS NULL
                    THEN false
                    ELSE pg_advisory_lock(${target}) IS NOT NULL
                    END`;
      }
      // One read of pg_locks; CASE tries the lock only from the backend that
      // joined, and only when nobody in this line holds a lower ticket.
      const answer = await Result.tryPromise(
        async () =>
          await session.unsafe(
            `WITH held AS MATERIALIZED (
                 SELECT * FROM pg_catalog.pg_locks)
             SELECT pg_backend_pid() = ${pidParam}::integer AS same_backend,
                    CASE WHEN pg_backend_pid() <> ${pidParam}::integer
                    THEN false
                    WHEN EXISTS (
                 SELECT 1 FROM held l
                   JOIN held t ON t.pid = l.pid
                  WHERE ${inLine}
                    AND l.pid <> pg_backend_pid()
                    AND t.locktype = 'advisory'
                    AND t.granted
                    AND t.database = l.database
                    AND t.classid = ${classParam}::integer::oid
                    AND t.objsubid = 1
                    AND t.objid::bigint < ${ticketParam}::bigint)
               THEN false
               ${queueBranch}
               ELSE pg_try_advisory_lock(${target})
               END AS granted`,
            values,
          ),
      );
      if (answer.isErr()) {
        const { cause } = answer.error;
        // Its turn in Postgres's queue did not come in time; the waiter keeps
        // its place in this line and tries again.
        return queueBehindTransactionsMs !== undefined &&
          getPgErrorCode(cause) === PG_ERROR.LOCK_NOT_AVAILABLE
          ? false
          : await Promise.reject(cause instanceof Error ? cause : answer.error);
      }
      const tried = v.parse(lineTryRow, firstSessionRow(answer.value));
      return tried.same_backend ? tried.granted : await lineSessionReplaced();
    },
    enter: async () => {
      const values: string[] = [];
      const joined = v.parse(
        joinedRow,
        firstSessionRow(
          await session.unsafe(
            `SELECT pg_try_advisory_lock_shared(${pairExpression(line, values)}) AS granted,
                    pg_backend_pid() AS pid`,
            values,
          ),
        ),
      );
      state.pid = joined.pid;
      // Arrival is the ticket: drawn after joining, so a waiter counted in
      // the line always holds a ticket above every waiter already there. A
      // ticket drawn on a replaced backend is refused at the first try.
      state.ticket = await drawTicket();
      return joined.granted;
    },
    leave: async () => {
      const ticket = state.ticket;
      state.ticket = null;
      // On a replaced backend these unlocks find nothing and return false:
      // the keys already ended with the backend that held them.
      state.pid = null;
      if (ticket !== null) {
        await session.unsafe(
          "SELECT pg_advisory_unlock(($1::bigint << 32) | $2::bigint)",
          [String(ADVISORY_LINE_TICKET_CLASS), String(ticket)],
        );
      }
      const values: string[] = [];
      await session.unsafe(
        `SELECT pg_advisory_unlock_shared(${pairExpression(line, values)})`,
        values,
      );
    },
    retire: async () => {
      state.ticket = null;
      state.pid = null;
      await retire();
    },
  };
};

const MAINTENANCE_LANE_PAIR: AdvisoryPairKey = [
  { hashOf: CASE_LAW_MAINTENANCE_LANE.domain },
  { hashOf: CASE_LAW_MAINTENANCE_LANE.lane },
];

/**
 * The maintenance lane's line. Session-level: a holder keeps the lane until
 * `releaseCaseLawMaintenanceLane` or until its session ends. Nobody waits
 * inside Postgres for either key, so a waiting session stays idle and the
 * load brakes never count it.
 */
export const caseLawMaintenanceLaneLine = (
  session: CaseLawMaintenanceLaneSession,
  retire: () => Promise<void>,
): AdvisoryLockLine =>
  advisoryLockLine(session, {
    lock: MAINTENANCE_LANE_PAIR,
    line: [
      { hashOf: CASE_LAW_MAINTENANCE_LANE_LINE.domain },
      { hashOf: CASE_LAW_MAINTENANCE_LANE_LINE.lane },
    ],
    retire,
  });

/** Where a release of the maintenance lane is announced to its line. */
export const CASE_LAW_MAINTENANCE_LANE_CHANNEL = advisoryLineChannel(
  "case_law",
  `${CASE_LAW_MAINTENANCE_LANE.domain}:${CASE_LAW_MAINTENANCE_LANE.lane}`,
);

/**
 * Releases the maintenance lane; false when this session did not hold it.
 * A waiter in line hears of the release at once: the statement announces it
 * on the lane's channel, only while somebody stands in line.
 */
export const releaseCaseLawMaintenanceLane = async (
  session: CaseLawMaintenanceLaneSession,
) =>
  v.parse(
    v.object({ released: v.boolean() }),
    (
      await session.unsafe(
        `SELECT pg_advisory_unlock(hashtext($1), hashtext($2)) AS released,
                (SELECT count(pg_notify($5, ''))
                   FROM pg_catalog.pg_locks l
                  WHERE l.locktype = 'advisory'
                    AND l.granted
                    AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
                    AND l.classid = hashtext($3)::oid
                    AND l.objid = hashtext($4)::oid
                    AND l.objsubid = 2) AS announced`,
        [
          CASE_LAW_MAINTENANCE_LANE.domain,
          CASE_LAW_MAINTENANCE_LANE.lane,
          CASE_LAW_MAINTENANCE_LANE_LINE.domain,
          CASE_LAW_MAINTENANCE_LANE_LINE.lane,
          CASE_LAW_MAINTENANCE_LANE_CHANNEL,
        ],
      )
    ).at(0),
  ).released;

/** Releases every session-level advisory lock the borrower left behind. */
export const RELEASE_SESSION_ADVISORY_LOCKS_SQL =
  "SELECT pg_catalog.pg_advisory_unlock_all()";

const BULK_LOAD_RUN_KEY = [
  CASE_LAW_BULK_LOAD_RUN.domain,
  CASE_LAW_BULK_LOAD_RUN.lane,
] as const;

/** A bulk load marks its run, shared, on a session it keeps for the whole run
 * (see `CASE_LAW_BULK_LOAD_RUN`); false while a rebuild fences loads off.
 * The caller closes the connection to release it. */
export const tryHoldCaseLawBulkLoadRun = async (
  connection: Pick<OnlineMigrationConnection, "query">,
) =>
  v.parse(
    grantedLock,
    (
      await connection.query(
        "SELECT pg_try_advisory_lock_shared(hashtext($1), hashtext($2)) AS granted",
        BULK_LOAD_RUN_KEY,
      )
    ).at(0),
  ).granted;

/** Index maintenance fences bulk loads off for one rebuild; false while a
 * load runs. Release it with `releaseCaseLawBulkLoadFence` on the same session. */
export const tryFenceCaseLawBulkLoads = async (
  connection: Pick<OnlineMigrationConnection, "query">,
) =>
  v.parse(
    grantedLock,
    (
      await connection.query(
        "SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS granted",
        BULK_LOAD_RUN_KEY,
      )
    ).at(0),
  ).granted;

/**
 * A bulk load's write handle whose every transaction holds the load's key,
 * shared, for its own life. The run mark lives on a separate session; if that
 * session dies mid-load, this still keeps a rebuild from starting during a
 * write, and a write from starting during a rebuild.
 */
export const fenceCaseLawBulkLoadWrites =
  (
    ingestionDb: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>,
  ): (<T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>) =>
  async (fn) =>
    await ingestionDb(async (tx) => {
      const { granted } = v.parse(
        grantedLock,
        executedRows(
          await tx.execute(
            sql`SELECT pg_try_advisory_xact_lock_shared(hashtext(${CASE_LAW_BULK_LOAD_RUN.domain}), hashtext(${CASE_LAW_BULK_LOAD_RUN.lane})) AS granted`,
          ),
        ).at(0),
      );
      if (!granted) {
        panic(
          "An index rebuild holds the bulk load key, so this write did not run. Stop the load, then run the part again once the rebuild has finished: it resumes from its ledger.",
        );
      }
      return await fn(tx);
    });

export const releaseCaseLawBulkLoadFence = async (
  connection: Pick<OnlineMigrationConnection, "query">,
) => {
  const { released } = v.parse(
    v.object({ released: v.boolean() }),
    (
      await connection.query(
        "SELECT pg_advisory_unlock(hashtext($1), hashtext($2)) AS released",
        BULK_LOAD_RUN_KEY,
      )
    ).at(0),
  );
  if (!released) {
    panic("The bulk load fence was not held at release");
  }
};

type OrganizationFencedRepairBatchOptions = {
  connection: Pick<OnlineMigrationConnection, "query">;
  query: string;
  params: readonly OnlineMigrationParam[];
};

/**
 * Online repairs own native transactions instead of Drizzle transactions.
 * Their batch query joins organization as tenant; key-share fencing preserves
 * that parent until dependent metadata commits without locking source rows.
 */
export const queryOrganizationFencedRepairBatch = async ({
  connection,
  query,
  params,
}: OrganizationFencedRepairBatchOptions) =>
  await connection.query(`${query} FOR KEY SHARE OF tenant`, params);

export const SEARCH_HISTORY_LEGACY_DOCUMENT_SQL =
  "country IS NULL AND kind <> 'search'";
export const SEARCH_HISTORY_PENDING_DOCUMENT_SQL = `${SEARCH_HISTORY_LEGACY_DOCUMENT_SQL} AND country_repair_failed_at IS NULL`;

type SearchHistoryCountryRepairBatchOptions = {
  connection: Pick<OnlineMigrationConnection, "query">;
  cursor: string | null;
  size: number;
};

/** Locks at most one repair page; a country clear observes pending rows under its owner lock. */
export const querySearchHistoryCountryRepairBatch = async ({
  connection,
  cursor,
  size,
}: SearchHistoryCountryRepairBatchOptions) => {
  const keyset = cursor === null ? "" : "AND id > $1::uuid";
  const limit = cursor === null ? "$1" : "$2";
  return await connection.query(
    `SELECT id, organization_id, ciphertext, iv
       FROM public.search_history_entries
      WHERE ${SEARCH_HISTORY_PENDING_DOCUMENT_SQL}
        ${keyset}
      ORDER BY id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED`,
    cursor === null ? [size] : [cursor, size],
  );
};

/** Native online repairs serialize a maintenance checkpoint inside their batch transaction. */
export const lockBackfillCheckpoint = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  name: string,
) =>
  await connection.query(
    "SELECT cursor AS last_country FROM public.database_backfill_states WHERE name = $1 FOR UPDATE",
    [name],
  );

type InvoiceRepairBatchOptions = {
  connection: Pick<OnlineMigrationConnection, "query">;
  predicate: string;
  limit: number;
  afterId?: string;
};

/** Online invoice repairs hold their candidates through the batch transaction. */
export const lockInvoiceRepairBatch = async ({
  connection,
  predicate,
  limit,
  afterId,
}: InvoiceRepairBatchOptions) =>
  afterId === undefined
    ? await connection.query(
        `SELECT i.id FROM public.invoices i WHERE ${predicate} ORDER BY i.id LIMIT $1 FOR UPDATE OF i`,
        [limit],
      )
    : await connection.query(
        `SELECT i.id FROM public.invoices i WHERE i.id > $1::uuid AND (${predicate}) ORDER BY i.id LIMIT $2 FOR UPDATE OF i`,
        [afterId, limit],
      );

/**
 * The chat turn numbering repair takes each thread's row lock, the one a send
 * holds while it stores a turn, in id order, and reads the threads' turns in
 * later statements of its batch transaction. `threadIds` is one joined
 * string: the migrate connection binds no arrays.
 */
export const lockChatThreadsForTurnNumbering = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  threadIds: string,
) =>
  await connection.query(
    `SELECT id FROM public.chat_threads
      WHERE id = ANY(string_to_array($1, ',')::uuid[])
      ORDER BY id
        FOR UPDATE`,
    [threadIds],
  );

/** Derive rank proofs from the same registry used for acquisitions. */
export const AGGREGATE_CHAINS = { ...aggregateChains } as const;

export const ROW_LOCK_MODES = [
  "key share",
  "share",
  "no key update",
  "update",
] as const satisfies readonly LockStrength[];
export type RowLockMode = (typeof ROW_LOCK_MODES)[number];
export const ADVISORY_LOCK_MODES = ["shared", "exclusive"] as const;
type AdvisoryLockMode = (typeof ADVISORY_LOCK_MODES)[number];
// Coverage follows PostgreSQL row-lock conflict sets; requested SQL still executes.
const MODE_COVERS = {
  "key share": ["key share"],
  share: ["key share", "share"],
  "no key update": ["key share", "share", "no key update"],
  update: ROW_LOCK_MODES,
} as const satisfies Record<RowLockMode, readonly RowLockMode[]>;
const modeCovers = (
  held: HeldLock["mode"],
  requested: HeldLock["mode"],
): boolean => {
  if (held === "advisory shared") {
    return requested === "advisory shared";
  }
  if (held === "advisory exclusive") {
    return (
      requested === "advisory shared" || requested === "advisory exclusive"
    );
  }
  if (requested === "advisory shared" || requested === "advisory exclusive") {
    return false;
  }
  return MODE_COVERS[held].some((mode) => mode === requested);
};

// Advisory first-key namespaces are a deployed contract: old and new workers
// must take the same lock for the same work during a rolling deployment.
// aggregate-lock-namespaces.json beside this file records each one, and
// scripts/check-aggregate-locks.ts holds it to the base revision.
const CHAT_STORED_CONTENT_EGRESS_LOCK_NAMESPACE = 0x0f_10_cc_b3;
const CHAT_OWNER_STORED_CONTENT_EGRESS_LOCK_NAMESPACE = 0x0f_10_cc_b4;
// The lines of session waiters beside the two egress fences, same second key
// as the fence they queue for. Only the session fence takes them, so they are
// not aggregates and have no row in the namespace ledger.
const CHAT_STORED_CONTENT_EGRESS_LINE_NAMESPACE = 0x0f_10_cd_b3;
const CHAT_OWNER_STORED_CONTENT_EGRESS_LINE_NAMESPACE = 0x0f_10_cd_b4;
const ORGANIZATION_OBJECT_INTENT_LOCK_NAMESPACE = 0x0f_10_cc_b0;
const READER_ANNOTATION_LOCK_NAMESPACE = 0x0f_10_cc_af;
// Legal-hold organization fences: a plain two-key namespace taken outside the
// aggregate history, in organization ID order (see lockLegalHoldOrganizations).
const LEGAL_HOLD_ORGANIZATION_LOCK_NAMESPACE = 19_054;
const BILLING_DRAFT_SETTINGS_LOCK_NAMESPACE = 0x0f_10_cc_b6;
// The corpus projection offline request aggregate's namespace.
const OFFLINE_REQUEST = 0x0f_10_cc_b7;
// The dictation words capacity aggregate's namespace.
const DICT_NS = 0x0f_10_cc_b8;
// The chat search rebuild aggregate's namespace.
const CHAT_SEARCH_NS = 0x0f_10_cc_bb;

const chatOwnerStoredContentEgressKey = ({
  organizationId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) => `${organizationId}\u001f${userId}`;

export type ExecuteTransaction = {
  execute: (statement: SQL) => PromiseLike<unknown>;
};
type SavepointTransaction = Pick<Transaction, "execute" | "transaction">;
type AggregateIdentityOptions = {
  [Name in AggregateName]: { aggregate: Name; id: AggregateIdentities[Name] };
}[AggregateName];
type RowIdentityOptions = {
  [Name in AggregateName]: (typeof AGGREGATE_LOCKS)[Name]["kind"] extends "row"
    ? { aggregate: Name; id: AggregateIdentities[Name] }
    : never;
}[AggregateName];
type AdvisoryIdentityOptions = Exclude<
  AggregateIdentityOptions,
  RowIdentityOptions
>;
type WaitingOptions =
  | { wait?: "block"; tx: ExecuteTransaction }
  | { wait: "nowait"; tx: SavepointTransaction };
type AggregateLockOptions =
  | (RowIdentityOptions & { mode: RowLockMode } & WaitingOptions)
  | (AdvisoryIdentityOptions & {
      mode?: AdvisoryLockMode;
      wait?: "block" | "nowait";
      tx: ExecuteTransaction;
    });

type RowLockOptions = Extract<AggregateLockOptions, { mode: RowLockMode }>;
const isRowLockOptions = (
  options: AggregateLockOptions,
): options is RowLockOptions =>
  AGGREGATE_LOCKS[options.aggregate].kind === "row";

export class AggregateLockBusy extends TaggedError("AggregateLockBusy")<{
  message: string;
  aggregate: AggregateName;
}> {}
export class AggregateLockUpgradeRefused extends TaggedError(
  "AggregateLockUpgradeRefused",
)<{
  message: string;
  aggregate: AggregateName;
}> {}
type AggregateLockResult =
  | { status: "locked" }
  | { status: "missing" }
  | { status: "busy"; error: AggregateLockBusy };
type HeldLock = {
  rank: number;
  key: string;
  orderKey: string;
  mode: RowLockMode | `advisory ${AdvisoryLockMode}`;
  /** Who can take the row; advisory keys are open to every role. */
  holder?: AggregateLockHolder;
};
type OrderingReservation = Pick<HeldLock, "rank" | "key" | "orderKey">;
/** Stands for matter keys a query chose, whose matters the caller never names. */
const QUERIED_MATTERS: unique symbol = Symbol("stella.queriedMatters");
type LockHistory = {
  status: "idle" | "acquiring" | "closed";
  reservations: Map<string, OrderingReservation>;
  held: Map<string, HeldLock>;
  aliases: Map<string, string>;
  matterKeys: Set<string | typeof QUERIED_MATTERS>;
  /** Chats whose row a statement of their own locked. */
  chatRows: Set<SafeId<"chatThread">>;
  /** Organizations whose time policy a caller took, or found without a row. */
  timePolicies: Set<SafeId<"organization">>;
  /** Organizations in which a member's timers are locked. */
  timerOwners: Set<SafeId<"organization">>;
  /** The role the level switched to; the parent's while it switched to none. */
  role: string | undefined;
  parent: LockHistory | undefined;
  children: Set<LockHistory>;
};

// Each level records its reservations and confirmed locks; ancestor history
// survives child rollback until the physical transaction ends.
const histories = new WeakMap<object, LockHistory>();
const lockHistory = (tx: object): LockHistory => {
  const existing = histories.get(tx);
  if (existing !== undefined) {
    return existing;
  }
  const history: LockHistory = {
    status: "idle",
    reservations: new Map(),
    held: new Map(),
    aliases: new Map(),
    matterKeys: new Set(),
    chatRows: new Set(),
    timePolicies: new Set(),
    timerOwners: new Set(),
    role: undefined,
    parent: undefined,
    children: new Set(),
  };
  histories.set(tx, history);
  return history;
};

/**
 * The setting that moves `tx` to `role`, for the statement that installs it
 * with the settings of its scope. It records the role, so a row only the owner
 * can lock is refused before PostgreSQL is asked. Like `SET LOCAL`, a switch
 * outlives a released savepoint and ends with one rolled back.
 */
export const transactionRole = (tx: object, role: string): SQL => {
  lockHistory(tx).role = role;
  return role === stella.name
    ? sql`set_config('role', '${sql.raw(stella.name)}', true)`
    : sql`set_config('role', ${role}, true)`;
};

const runsOnApplicationRole = (history: LockHistory): boolean => {
  for (
    let level: LockHistory | undefined = history;
    level !== undefined;
    level = level.parent
  ) {
    if (level.role !== undefined) {
      return level.role === stella.name;
    }
  }
  return false;
};
const assertIdleHistory = (history: LockHistory): void => {
  switch (history.status) {
    case "idle":
      return;
    case "acquiring":
      return panic(
        "Await each aggregate lock acquisition before starting another",
      );
    case "closed":
      return panic("Aggregate savepoint transaction is closed");
    default:
      history.status satisfies never;
      return panic("Unknown aggregate transaction state");
  }
};
const assertAggregateLevelAvailable = (history: LockHistory): void => {
  assertIdleHistory(history);
  if (history.children.size > 0) {
    panic(
      "Await the aggregate savepoint before reusing its parent transaction",
    );
  }
  let child = history;
  for (
    let parent = history.parent;
    parent !== undefined;
    parent = parent.parent
  ) {
    assertIdleHistory(parent);
    if (parent.children.size !== 1 || !parent.children.has(child)) {
      panic(
        "Await the aggregate savepoint before reusing its parent transaction",
      );
    }
    child = parent;
  }
};
const transactionHasAggregateLocks = (history: LockHistory): boolean => {
  let root = history;
  while (root.parent !== undefined) {
    root = root.parent;
  }
  const levels = [root];
  for (const level of levels) {
    if (level.reservations.size > 0 || level.status === "acquiring") {
      return true;
    }
    pushEach(levels, level.children);
  }
  return false;
};
const completeAcquisition = (history: LockHistory): void => {
  if (history.status !== "acquiring") {
    panic("Aggregate lock acquisition outlived its transaction level");
  }
  history.status = "idle";
};
const allHeldLocks = (history: LockHistory): HeldLock[] => {
  const held: HeldLock[] = [];
  for (
    let level: LockHistory | undefined = history;
    level !== undefined;
    level = level.parent
  ) {
    pushEach(held, level.held.values());
  }
  return held;
};
const allOrderingReservations = (
  history: LockHistory,
): OrderingReservation[] => {
  const reservations: OrderingReservation[] = [];
  for (
    let level: LockHistory | undefined = history;
    level !== undefined;
    level = level.parent
  ) {
    pushEach(reservations, level.reservations.values());
  }
  return reservations;
};
/** Whether the transaction holds the lock already; a weaker one is refused. */
const assertNoUpgrade = (
  history: LockHistory,
  lock: HeldLock,
): "covered" | "new" => {
  const held = allHeldLocks(history).filter(
    (previous) => previous.key === lock.key,
  );
  if (held.some((previous) => modeCovers(previous.mode, lock.mode))) {
    return "covered";
  }
  if (held.length > 0) {
    panic(
      "Take the strongest aggregate row mode first; use NOWAIT for upgrades",
    );
  }
  return "new";
};
const assertLockOrder = (
  history: LockHistory,
  lock: HeldLock,
  wait: "block" | "nowait",
): void => {
  // PostgreSQL refuses the lock, or its policies leave the row out, which
  // reads as "no such row".
  if (lock.holder === "owner" && runsOnApplicationRole(history)) {
    panic("Take a row only the owner can lock in an owner transaction");
  }
  if (wait === "nowait") {
    return;
  }
  if (assertNoUpgrade(history, lock) === "covered") {
    return;
  }
  if (
    allOrderingReservations(history).some(
      (previous) =>
        lock.rank < previous.rank ||
        (lock.rank === previous.rank &&
          compareCodeUnit(lock.orderKey, previous.orderKey) < 0),
    )
  ) {
    panic("Aggregate lock rank inversion");
  }
};
const retainReservation = (
  history: LockHistory,
  reservation: OrderingReservation,
): void => {
  const previous = history.reservations.get(reservation.key);
  history.reservations.set(reservation.key, {
    key: reservation.key,
    rank: Math.max(previous?.rank ?? reservation.rank, reservation.rank),
    orderKey:
      previous !== undefined &&
      compareCodeUnit(previous.orderKey, reservation.orderKey) > 0
        ? previous.orderKey
        : reservation.orderKey,
  });
};
const retainHeldLock = (history: LockHistory, lock: HeldLock): void => {
  const previous = history.held.get(lock.key);
  history.held.set(
    lock.key,
    previous === undefined
      ? lock
      : {
          ...lock,
          rank: Math.max(previous.rank, lock.rank),
          orderKey:
            compareCodeUnit(previous.orderKey, lock.orderKey) > 0
              ? previous.orderKey
              : lock.orderKey,
          mode: modeCovers(previous.mode, lock.mode)
            ? previous.mode
            : lock.mode,
        },
  );
};
const retainLock = (history: LockHistory, lock: HeldLock): void => {
  retainReservation(history, lock);
  retainHeldLock(history, lock);
};

/** The `chatThread` aggregate is the chat's row, whichever call locks it. */
const retainAggregateChatRow = (
  history: LockHistory,
  options: RowLockOptions,
): void => {
  if (options.aggregate === "chatThread" && options.mode === "update") {
    history.chatRows.add(options.id.id);
  }
};

/**
 * A chat's stored-content fence comes before its row. The provider call that
 * holds the fence locks the row on a session of its own, so Postgres sees no
 * cycle when a transaction waits for the fence with the row held.
 */
const assertContentFenceBeforeChatRow = (
  history: LockHistory,
  threadId: SafeId<"chatThread">,
): void => {
  for (
    let level: LockHistory | undefined = history;
    level !== undefined;
    level = level.parent
  ) {
    if (level.chatRows.has(threadId)) {
      panic("Take the chat's stored-content fence before its row");
    }
  }
};

const WORKSPACE_ROW_KEY_PREFIX = `${JSON.stringify(["row", getTableName(workspaces)]).slice(0, -1)},`;

/**
 * One order for a chat: its row, then its messages, then the matter's row.
 *
 * Every write of a turn, a revision or a queue change holds the chat's row
 * before it writes a message, and a stored message references its matter, so
 * its insert waits for a transaction that holds the matter `FOR UPDATE`. A
 * transaction that needs both a matter and a chat therefore takes the chat
 * first. `NO KEY UPDATE` lets that reference through and is not refused.
 */
export const assertChatRowBeforeMatterRows = (
  tx: object,
  threadId: SafeId<"chatThread">,
): void => {
  const history = histories.get(tx);
  if (history === undefined) {
    return;
  }
  for (
    let level: LockHistory | undefined = history;
    level !== undefined;
    level = level.parent
  ) {
    if (level.chatRows.has(threadId)) {
      return;
    }
  }
  if (
    allHeldLocks(history).some(
      ({ key, mode }) =>
        mode === "update" && key.startsWith(WORKSPACE_ROW_KEY_PREFIX),
    )
  ) {
    panic("Take the chat's row before the matter row");
  }
};

/** Postgres prints a uuid in lower case; the key hashes that text. */
const matterKeyId = (workspaceId: SafeId<"workspace">): string =>
  workspaceId.toLowerCase();

/**
 * A matter's key comes before its row: a holder of both waits for neither.
 * Waiting for the key while holding the row deadlocks with every transaction
 * that takes them in that order.
 */
const assertMatterKeysBeforeRows = (
  tx: object,
  workspaceIds: readonly SafeId<"workspace">[],
): void => {
  const history = histories.get(tx);
  if (history === undefined) {
    return;
  }
  const keyed = new Set<string | typeof QUERIED_MATTERS>();
  for (
    let level: LockHistory | undefined = history;
    level !== undefined;
    level = level.parent
  ) {
    for (const matter of level.matterKeys) {
      keyed.add(matter);
    }
  }
  if (keyed.has(QUERIED_MATTERS)) {
    return;
  }
  const heldRows = new Set(
    allHeldLocks(history).map(({ key }) => key.toLowerCase()),
  );
  const inverted = workspaceIds.map(matterKeyId).some(
    (id) =>
      !keyed.has(id) &&
      heldRows.has(
        physicalRowLock({
          aggregate: "workspace",
          table: getTableName(workspaces),
          values: [id],
          mode: "update",
        }).key,
      ),
  );
  if (inverted) {
    panic("Take the matter key before the matter row");
  }
};
const retainMatterKeys = (
  tx: object,
  matters: readonly (SafeId<"workspace"> | typeof QUERIED_MATTERS)[],
): void => {
  const { matterKeys } = lockHistory(tx);
  for (const matter of matters) {
    matterKeys.add(
      matter === QUERIED_MATTERS ? QUERIED_MATTERS : matterKeyId(matter),
    );
  }
};

/**
 * The matter's key: one fence for its deletion, archive, property writes,
 * timers and billing. Take it before the matter row, and the keys of several
 * matters together through `lockWorkspaceLifecycles`.
 */
export const lockWorkspaceLifecycle = async (
  tx: ExecuteTransaction,
  workspaceId: SafeId<"workspace">,
): Promise<void> => {
  assertMatterKeysBeforeRows(tx, [workspaceId]);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${matterKeyId(workspaceId)}))`,
  );
  retainMatterKeys(tx, [workspaceId]);
};

/**
 * Record matters whose key and row a statement of the caller's own locked
 * `FOR UPDATE`, so the rules on this order see them as any other lock.
 */
export const retainMatterRows = (
  tx: object,
  workspaceIds: readonly SafeId<"workspace">[],
): void => {
  const history = lockHistory(tx);
  for (const id of workspaceIds) {
    retainLock(
      history,
      physicalRowLock({
        aggregate: "workspace",
        table: getTableName(workspaces),
        values: [id],
        mode: "update",
      }),
    );
  }
  retainMatterKeys(tx, workspaceIds);
};

/**
 * A write of the matter's row locks it `FOR NO KEY UPDATE`, which no lock
 * history records. The row ranks before everything in the matter, so the
 * transaction takes it, at least that strong, before the rows below it.
 */
export const assertMatterRowHeld = (
  tx: object,
  workspaceId: SafeId<"workspace">,
): void => {
  const { key } = physicalRowLock({
    aggregate: "workspace",
    table: getTableName(workspaces),
    values: [matterKeyId(workspaceId)],
    mode: "no key update",
  });
  const history = histories.get(tx);
  if (
    history === undefined ||
    !allHeldLocks(history).some(
      (held) =>
        held.key.toLowerCase() === key &&
        modeCovers(held.mode, "no key update"),
    )
  ) {
    panic("Lock the matter row before the rows below it, then write it");
  }
};

const AGGREGATE_SAVEPOINT_PARENT: unique symbol = Symbol(
  "stella.aggregateSavepointParent",
);
const aggregateSavepointDatabases = new WeakSet<object>();

type AggregateDatabase<Tx extends object> = {
  transaction: <Value>(run: (tx: Tx) => Promise<Value>) => Promise<Value>;
  readonly [AGGREGATE_SAVEPOINT_PARENT]?: {
    transaction: <Value>(run: (tx: Tx) => Promise<Value>) => Promise<Value>;
  };
};

/** Lend transaction-owning operations a tracked savepoint of an existing transaction. */
export const createAggregateSavepointDatabase = <Tx extends object>(parent: {
  transaction: <Value>(run: (tx: Tx) => Promise<Value>) => Promise<Value>;
}) => {
  const database = {
    [AGGREGATE_SAVEPOINT_PARENT]: parent,
    transaction: async <Value>(run: (tx: Tx) => Promise<Value>) =>
      await withAggregateSavepoint(parent, run),
  };
  aggregateSavepointDatabases.add(database);
  return database;
};

/** A fresh physical transaction owns a fresh history, including failure/commit cleanup. */
export const withAggregateTransaction = async <Tx extends object, T>(
  database: AggregateDatabase<Tx>,
  run: (tx: Tx) => Promise<T>,
): Promise<T> => {
  if (aggregateSavepointDatabases.has(database)) {
    const parent =
      database[AGGREGATE_SAVEPOINT_PARENT] ??
      panic("Owned savepoint database requires its parent");
    return await withAggregateSavepoint(parent, run);
  }
  if (histories.has(database) || "rollback" in database) {
    panic("Use the aggregate savepoint owner for nested transactions");
  }
  return await database.transaction(async (tx) => {
    const history = lockHistory(tx);
    assertAggregateLevelAvailable(history);
    try {
      const value = await run(tx);
      assertAggregateLevelAvailable(history);
      return value;
    } finally {
      history.status = "closed";
    }
  });
};

type SkipLockedBatchClaim<Row> = {
  limit: (limit: number) => {
    for: (mode: RowLockMode, config: LockConfig) => PromiseLike<Row[]>;
  };
};

type SkipLockedBatchOptions<Tx extends object, Row, T> = {
  database: {
    transaction: <Value>(run: (tx: Tx) => Promise<Value>) => Promise<Value>;
  };
  limit: number;
  /** The order the batch claims rows in, ahead of its limit; any order
   *  when absent. */
  order?: SQL;
  prepare?: (tx: Tx) => Promise<void>;
  select: (tx: Tx) => SkipLockedBatchClaim<Row> & {
    toSQL: () => { sql: string };
    orderBy: (order: SQL) => SkipLockedBatchClaim<Row>;
  };
  run: (tx: Tx, rows: Row[]) => T | Promise<T>;
};

/** Nonblocking batches own a fresh transaction and forbid later aggregate acquisitions. */
export const withSkipLockedBatch = async <Tx extends object, Row, T>({
  database,
  limit,
  order,
  prepare,
  select,
  run,
}: SkipLockedBatchOptions<Tx, Row, T>): Promise<T> => {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    panic("Skip-locked batches require a bounded positive limit");
  }
  return await withAggregateTransaction(database, async (tx) => {
    const history = lockHistory(tx);
    await prepare?.(tx);
    const query = select(tx);
    const target = aggregateSelectTarget(query.toSQL().sql);
    if (target.joined || !target.filtered) {
      panic("Skip-locked batches require a filtered single-table query");
    }
    // These locks never wait, but holding them while acquiring a blocking
    // aggregate would reintroduce an unordered chain. Keep that path closed.
    history.status = "acquiring";
    const rows = await (
      order === undefined
        ? query.limit(limit)
        : query.orderBy(order).limit(limit)
    ).for("update", { skipLocked: true });
    const value = await run(tx, rows);
    completeAcquisition(history);
    return value;
  });
};

const executorSavepoints = new WeakSet<object>();

type ExecutorSavepointDecision<T> = {
  type: "commit" | "rollback";
  value: T;
};

export class ExecutorSavepointError extends TaggedError(
  "ExecutorSavepointError",
)<{
  message: string;
  cause: unknown;
  phase: "setup" | "callback" | "cleanup";
}> {
  static {
    declareFingerprintFields(this, ["phase"]);
  }
}

/**
 * A savepoint for execute-only callbacks. The callback must not acquire typed
 * aggregate handles: those require withAggregateSavepoint and its lock history.
 * One executor cannot own overlapping or nested scopes. Admission covers timeout
 * capture through restoration, including savepoint cleanup.
 */
export const withExecutorSavepoint = async <T>(
  tx: { execute: (statement: SQL) => Promise<unknown> },
  run: (previous: {
    statementTimeoutMs: number;
    lockTimeoutMs: number;
  }) => Promise<ExecutorSavepointDecision<T>>,
): Promise<Result<T, ExecutorSavepointError>> => {
  if (executorSavepoints.has(tx)) {
    return panic("Await the executor savepoint before reusing its transaction");
  }
  executorSavepoints.add(tx);
  // Effects requested inside wait for the enclosing COMMIT and drop when the
  // savepoint rolls back, as a driver savepoint's do.
  const effects = openTransactionCommitEffects({ independent: false });
  const roleBefore = histories.get(tx)?.role;
  let released = false;
  const name = sql.identifier(
    `stella_scope_${Bun.randomUUIDv7().replaceAll("-", "")}`,
  );
  let phase: ExecutorSavepointError["phase"] = "setup";
  try {
    const scope = await Result.tryPromise({
      try: async () =>
        await withSharedTransactionTimeoutRestoration(tx, async (previous) => {
          await tx.execute(sql`SAVEPOINT ${name}`);
          const outcome = await Result.tryPromise({
            try: async () => await effects.run(async () => await run(previous)),
            catch: (cause) =>
              new ExecutorSavepointError({
                message: "Executor savepoint callback failed",
                cause,
                phase: "callback",
              }),
          });
          phase = "cleanup";
          if (outcome.isErr() || outcome.value.type === "rollback") {
            await tx.execute(sql`ROLLBACK TO SAVEPOINT ${name}`);
            // The scope shares its handle, so its record goes back by hand.
            const history = histories.get(tx);
            if (history !== undefined) {
              history.role = roleBefore;
            }
          }
          await tx.execute(sql`RELEASE SAVEPOINT ${name}`);
          if (outcome.isErr()) {
            return abortTransaction(outcome.error);
          }
          released = outcome.value.type === "commit";
          return outcome.value.value;
        }),
      catch: (cause) =>
        cause instanceof ExecutorSavepointError
          ? cause
          : new ExecutorSavepointError({
              message: `Executor savepoint ${phase} failed`,
              cause,
              phase,
            }),
    });
    return scope;
  } finally {
    executorSavepoints.delete(tx);
    effects.settle(released);
  }
};

/** Own a fresh database transaction or track a native nested savepoint. */
export const withAggregateSavepoint = async <Tx extends object, T>(
  tx: {
    transaction: <Value>(
      run: (savepoint: Tx) => Promise<Value>,
    ) => Promise<Value>;
  },
  run: (savepoint: Tx) => Promise<T>,
): Promise<T> => {
  // Only native transaction handles expose rollback. A reusable database
  // must never enter the per-transaction history registry.
  if (!("rollback" in tx)) {
    return await withAggregateTransaction(tx, run);
  }
  const parent = lockHistory(tx);
  // Non-locking callers retain the driver's existing savepoint behavior.
  if (transactionHasAggregateLocks(parent)) {
    assertAggregateLevelAvailable(parent);
  }
  const history: LockHistory = {
    status: "idle",
    reservations: new Map(),
    held: new Map(),
    aliases: new Map(),
    matterKeys: new Set(),
    chatRows: new Set(),
    timePolicies: new Set(),
    timerOwners: new Set(),
    role: undefined,
    parent,
    children: new Set(),
  };
  parent.children.add(history);
  try {
    const committed = await tx.transaction(async (savepoint) => {
      histories.set(savepoint, history);
      try {
        const value = await run(savepoint);
        if (transactionHasAggregateLocks(history)) {
          assertAggregateLevelAvailable(history);
        }
        return {
          value,
          reservations: history.reservations,
          held: history.held,
          aliases: history.aliases,
          matterKeys: history.matterKeys,
          chatRows: history.chatRows,
          timePolicies: history.timePolicies,
          timerOwners: history.timerOwners,
          role: history.role,
        };
      } finally {
        history.status = "closed";
      }
    });
    for (const reservation of committed.reservations.values()) {
      retainReservation(parent, reservation);
    }
    // Only the reservations above carry an order; a shared access hold has none.
    for (const lock of committed.held.values()) {
      retainHeldLock(parent, lock);
    }
    for (const [logical, physical] of committed.aliases) {
      parent.aliases.set(logical, physical);
    }
    for (const matter of committed.matterKeys) {
      parent.matterKeys.add(matter);
    }
    for (const threadId of committed.chatRows) {
      parent.chatRows.add(threadId);
    }
    for (const organizationId of committed.timePolicies) {
      parent.timePolicies.add(organizationId);
    }
    for (const organizationId of committed.timerOwners) {
      parent.timerOwners.add(organizationId);
    }
    if (committed.role !== undefined) {
      parent.role = committed.role;
    }
    return committed.value;
  } finally {
    history.status = "closed";
    parent.children.delete(history);
  }
};

type RowResource = {
  table: string;
  columns: readonly string[];
  values: readonly (string | number)[];
  scopeColumns: readonly string[];
  scopeValues: readonly (string | number)[];
};
// Most row aggregates are one row found by id inside a single owning scope.
const byIdWithin = (
  table: string,
  id: string,
  scopeColumn: string,
  scopeValue: string,
): RowResource => ({
  table,
  columns: ["id"],
  values: [id],
  scopeColumns: [scopeColumn],
  scopeValues: [scopeValue],
});
type ByIdWithinPrincipalOptions = {
  table: string;
  id: string;
  organizationId: string;
  userId: string;
};
const byIdWithinPrincipal = ({
  table,
  id,
  organizationId,
  userId,
}: ByIdWithinPrincipalOptions): RowResource => ({
  table,
  columns: ["id"],
  values: [id],
  scopeColumns: ["organization_id", "user_id"],
  scopeValues: [organizationId, userId],
});
type PrincipalRowOptions = Extract<
  RowIdentityOptions,
  { aggregate: "chatThread" | "readerAnswer" | "outboundAction" }
>;
const principalRowResource = (options: PrincipalRowOptions): RowResource => {
  const tables = {
    chatThread: "chat_threads",
    readerAnswer: "legal_reader_answers",
    outboundAction: "outbound_actions",
  } as const;
  return byIdWithinPrincipal({
    table: tables[options.aggregate],
    id: options.id.id,
    organizationId: options.id.organizationId,
    userId: options.id.userId,
  });
};
// A root row found by its own key, with no owning scope to check.
const byUnscopedKey = (
  table: string,
  column: string,
  value: string | number,
): RowResource => ({
  table,
  columns: [column],
  values: [value],
  scopeColumns: [],
  scopeValues: [],
});
const memberCleanupRowResource = (
  id: AggregateIdentities["memberCleanup"],
): RowResource => {
  switch (id.type) {
    case "organization-member":
      return byIdWithin("member", id.id, "organization_id", id.organizationId);
    case "workspace-member":
      return byIdWithin(
        "workspace_members",
        id.id,
        "workspace_id",
        id.workspaceId,
      );
    default:
      id satisfies never;
      return panic("Unknown member cleanup resource");
  }
};
type AuxiliaryRowIdentityOptions = Extract<
  RowIdentityOptions,
  {
    aggregate:
      | "accountDeletionRequest"
      | "contact"
      | "organizationSettings"
      | "sharepointConnection"
      | "mcpConnector"
      | "correspondence"
      | "desktopMembership"
      | "memory"
      | "searchProjectionRepair"
      | "searchHistory"
      | "agentSkill"
      | "agentSkillProposal"
      | "savedSearch"
      | "skillBuild";
  }
>;

const auxiliaryRowResource = (
  options: AuxiliaryRowIdentityOptions,
): RowResource => {
  switch (options.aggregate) {
    case "agentSkill":
      return byIdWithin(
        "agent_skills",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "agentSkillProposal":
      return {
        table: "agent_skill_proposals",
        columns: ["id"],
        values: [options.id.id],
        scopeColumns: ["organization_id", "skill_id"],
        scopeValues: [options.id.organizationId, options.id.skillId],
      };
    case "savedSearch":
      return {
        table: "saved_searches",
        columns: ["id"],
        values: [options.id.id],
        scopeColumns: ["organization_id", "user_id"],
        scopeValues: [options.id.organizationId, options.id.userId],
      };
    case "skillBuild":
      return {
        table: "skill_builds",
        columns: ["id"],
        values: [options.id.id],
        scopeColumns: ["organization_id", "user_id"],
        scopeValues: [options.id.organizationId, options.id.userId],
      };
    case "correspondence":
      return byIdWithin(
        "correspondence",
        options.id.id,
        "workspace_id",
        options.id.workspaceId,
      );
    case "accountDeletionRequest":
      return {
        table: "account_deletion_requests",
        columns: ["id"],
        values: [options.id],
        scopeColumns: [],
        scopeValues: [],
      };
    case "contact":
      return byIdWithin(
        "contacts",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "organizationSettings":
      return byUnscopedKey(
        "organization_settings",
        "organization_id",
        options.id,
      );
    case "mcpConnector":
      return byIdWithin(
        "mcp_connectors",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "sharepointConnection":
      return byIdWithin(
        "sharepoint_connections",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "desktopMembership":
      return {
        table: "member",
        columns: ["user_id", "organization_id"],
        values: [options.id.userId, options.id.organizationId],
        scopeColumns: [],
        scopeValues: [],
      };
    case "memory":
      return byIdWithin(
        "ai_memories",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "searchHistory":
      return {
        table: "search_history_owners",
        columns: ["organization_id", "user_id"],
        values: [options.id.organizationId, options.id.userId],
        scopeColumns: [],
        scopeValues: [],
      };
    case "searchProjectionRepair":
      return {
        table: "search_projection_repair_queue",
        columns: ["kind", "source_id", "revision"],
        values: [options.id.kind, options.id.sourceId, options.id.revision],
        scopeColumns: [],
        scopeValues: [],
      };
    default:
      options satisfies never;
      return panic("Unknown auxiliary row aggregate");
  }
};

const rowResource = (options: RowIdentityOptions): RowResource => {
  switch (options.aggregate) {
    case "requestReceipt":
      return {
        table: "request_idempotency_receipts",
        columns: ["id"],
        values: [options.id.id],
        scopeColumns: ["organization_id", "user_id"],
        scopeValues: [options.id.organizationId, options.id.userId],
      };
    case "account":
    case "organization":
      return byUnscopedKey(
        options.aggregate === "account" ? "user" : "organization",
        "id",
        options.id,
      );
    case "accountExport":
      return byIdWithin(
        "account_exports",
        options.id.id,
        "user_id",
        options.id.userId,
      );
    case "accountDeletionRequest":
    case "contact":
    case "organizationSettings":
    case "sharepointConnection":
    case "mcpConnector":
    case "correspondence":
    case "desktopMembership":
    case "memory":
    case "searchProjectionRepair":
    case "agentSkill":
    case "agentSkillProposal":
    case "savedSearch":
    case "skillBuild":
    case "searchHistory":
      return auxiliaryRowResource(options);
    case "desktopCredential":
      return byIdWithin(
        "apikey",
        options.id.id,
        "reference_id",
        options.id.userId,
      );
    case "chatMessage":
      return byIdWithin(
        "chat_messages",
        options.id.id,
        "thread_id",
        options.id.threadId,
      );
    case "workspace":
      return byIdWithin(
        "workspaces",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "run":
      return byIdWithin(
        "flow_runs",
        options.id.id,
        "workspace_id",
        options.id.workspaceId,
      );
    case "currentStep":
      return byIdWithin(
        "flow_run_steps",
        options.id.id,
        "workspace_id",
        options.id.workspaceId,
      );
    case "obligation":
      return {
        table: "work_obligations",
        columns: ["entity_id"],
        values: [options.id.id],
        scopeColumns: ["workspace_id"],
        scopeValues: [options.id.workspaceId],
      };
    case "folioCollabRoom":
      return byIdWithin(
        "folio_collab_rooms",
        options.id.id,
        "workspace_id",
        options.id.workspaceId,
      );
    case "entity":
      return byIdWithin(
        "entities",
        options.id.id,
        "workspace_id",
        options.id.workspaceId,
      );
    case "entityVersion":
      return {
        table: "entity_versions",
        columns: ["id"],
        values: [options.id.id],
        scopeColumns: ["workspace_id"],
        scopeValues: [options.id.workspaceId],
      };
    case "field":
      return {
        table: "fields",
        columns: ["id"],
        values: [options.id.id],
        scopeColumns: ["workspace_id"],
        scopeValues: [options.id.workspaceId],
      };
    case "signal":
      return byIdWithin(
        "signals",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "schedulerClaim":
      return byUnscopedKey("scheduler_jobs", "id", options.id.id);
    case "definition":
      return byIdWithin(
        "flow_definitions",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "processingClaim":
      return byIdWithin(
        "document_processing_runs",
        options.id.id,
        "workspace_id",
        options.id.workspaceId,
      );
    case "scoutCensus":
      return byIdWithin(
        "scout_runs",
        options.id.id,
        "organization_id",
        options.id.organizationId,
      );
    case "chatThread":
    case "readerAnswer":
    case "outboundAction":
      return principalRowResource(options);
    case "readerAnswerMessage":
      return byIdWithin(
        "legal_reader_answer_messages",
        options.id.id,
        "answer_id",
        options.id.answerId,
      );
    case "chatTurn":
      return {
        table: "chat_turns",
        columns: ["thread_id", "interaction_tool_call_id"],
        values: [options.id.threadId, options.id.toolCallId],
        scopeColumns: ["organization_id", "user_id"],
        scopeValues: [options.id.organizationId, options.id.userId],
      };
    case "chatSecret":
      return {
        table: "chat_secrets",
        columns: ["id"],
        values: [options.id.id],
        scopeColumns: ["thread_id", "organization_id", "user_id"],
        scopeValues: [
          options.id.threadId,
          options.id.organizationId,
          options.id.userId,
        ],
      };
    case "signingSession":
      return byIdWithin(
        "pdf_signing_sessions",
        options.id.id,
        "workspace_id",
        options.id.workspaceId,
      );
    case "memberCleanup":
      return memberCleanupRowResource(options.id);
    default:
      options satisfies never;
      return panic("Unknown row aggregate");
  }
};
type PhysicalRowLockOptions = {
  aggregate: RowIdentityOptions["aggregate"];
  table: string;
  values: readonly (string | number)[];
  mode: RowLockMode;
};
const physicalRowLock = ({
  aggregate,
  table,
  values,
  mode,
}: PhysicalRowLockOptions): HeldLock => {
  const key = JSON.stringify(["row", table, ...values]);
  return {
    rank: AGGREGATE_LOCKS[aggregate].rank,
    key,
    orderKey: JSON.stringify([aggregate, table, ...values]),
    mode,
    holder: AGGREGATE_LOCKS[aggregate].holder,
  };
};
const rowLock = (options: RowIdentityOptions, mode: RowLockMode): HeldLock => {
  const { table, values } = rowResource(options);
  const lock = physicalRowLock({
    aggregate: options.aggregate,
    table,
    values,
    mode,
  });
  return options.aggregate === "signingSession"
    ? {
        ...lock,
        orderKey: JSON.stringify([
          options.aggregate,
          table,
          options.id.organizationId,
          ...values,
        ]),
      }
    : lock;
};

// A batch is ordered twice: by SQL (COLLATE "C", byte order) and by the
// history (code-unit order). The two agree on the ASCII ID alphabet, so batch
// IDs outside it are refused. Single-row locks have no SQL ordering.
const assertBatchIdAlphabet = (id: string): void => {
  if (!/^[A-Za-z0-9_-]+$/u.test(id)) {
    panic("Aggregate parent batch IDs must use the ASCII ID alphabet");
  }
};

const parentRowSchema = v.object({ id: v.string() });
type AggregateParentBatchOptions = {
  tx: ExecuteTransaction;
  organizationIds: readonly SafeId<"organization">[];
  workspaceIds?: readonly SafeId<"workspace">[];
  mode: RowLockMode;
};

/**
 * Parent batches ascend by registered rank, then immutable primary key.
 * Workspace batches need no organization ID: rank decides lock order, while
 * the transaction's RLS scope decides which rows are visible.
 */
export const withAggregateParentBatch = async ({
  tx,
  organizationIds,
  workspaceIds = [],
  mode,
}: AggregateParentBatchOptions) => {
  const history = lockHistory(tx);
  assertAggregateLevelAvailable(history);
  for (const id of [...organizationIds, ...workspaceIds]) {
    assertBatchIdAlphabet(id);
  }
  const acquire = async (
    aggregate: "organization" | "workspace",
    requestedIds: readonly string[],
  ) => {
    // PostgreSQL returns UUIDs in canonical lowercase; normalize first so the
    // returned rows match their declared lock identities.
    const canonicalIds =
      aggregate === "workspace"
        ? requestedIds.map((id) => id.toLowerCase())
        : requestedIds;
    const ids = [...new Set(canonicalIds)].toSorted(compareCodeUnit);
    if (ids.length === 0) {
      return [];
    }
    assertAggregateLevelAvailable(history);
    const table = aggregate === "organization" ? organization : workspaces;
    // UUID columns cannot carry a collation; their canonical text is ASCII.
    const orderedId =
      aggregate === "organization" ? sql`${table.id}` : sql`${table.id}::text`;
    const locks = new Map(
      ids.map((id) => [
        id,
        physicalRowLock({
          aggregate,
          table: getTableName(table),
          values: [id],
          mode,
        }),
      ]),
    );
    for (const lock of locks.values()) {
      assertLockOrder(history, lock, "block");
    }
    history.status = "acquiring";
    const rows = executedRows(
      await tx.execute(sql`
    SELECT id FROM ${table}
    WHERE ${table.id} IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )})
    ORDER BY ${orderedId} COLLATE "C" ${sql.raw(`FOR ${mode.toUpperCase()}`)}
  `),
    );
    const returnedIds = rows.map((row) => v.parse(parentRowSchema, row).id);
    for (const id of returnedIds) {
      retainLock(
        history,
        locks.get(id) ?? panic("Parent batch returned an undeclared row"),
      );
    }
    completeAcquisition(history);
    return returnedIds;
  };
  const organizations = await acquire("organization", organizationIds);
  const matters = await acquire("workspace", workspaceIds);
  return {
    organizationIds: new Set(organizations.map(brandPersistedOrganizationId)),
    workspaceIds: new Set(matters.map(brandPersistedWorkspaceId)),
  };
};

/** Read the matter lifecycle in the same row lock that fences entity creation. */
export const lockWorkspaceCreationStatus = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
) => {
  const id = brandPersistedWorkspaceId(workspaceId.toLowerCase());
  assertBatchIdAlphabet(id);
  const history = lockHistory(tx);
  assertAggregateLevelAvailable(history);
  const lock = physicalRowLock({
    aggregate: "workspace",
    table: getTableName(workspaces),
    values: [id],
    mode: "update",
  });
  assertLockOrder(history, lock, "block");
  history.status = "acquiring";
  const rows = await tx
    .select({ status: workspaces.status })
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1)
    .for("update");
  if (rows.length > 0) {
    retainLock(history, lock);
  }
  completeAcquisition(history);
  return rows.at(0)?.status;
};

const leasedDispatchRows = v.pipe(
  v.array(
    v.object({
      status: v.picklist(WORKSPACE_STATUSES),
      versionCurrent: v.boolean(),
      generation: v.pipe(v.string(), v.uuid()),
      zipPage: v.picklist(["ibm437", "ibm852"]),
    }),
  ),
  v.maxLength(1),
);

/** The assignment function takes the same three locks as direct dispatch.
 * A missing assignment ends the transaction without falling back to direct reads.
 */
export const lockLeasedDispatchSource = async (
  tx: Transaction,
  runId: SafeId<"documentProcessingRun">,
  {
    organizationId,
    workspaceId,
    entityId,
  }: {
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
    entityId: SafeId<"entity">;
  },
) => {
  const history = lockHistory(tx);
  assertAggregateLevelAvailable(history);
  const locks = [
    rowLock({ aggregate: "organization", id: organizationId }, "key share"),
    rowLock(
      { aggregate: "workspace", id: { id: workspaceId, organizationId } },
      "no key update",
    ),
    rowLock(
      { aggregate: "entity", id: { id: entityId, workspaceId } },
      "update",
    ),
  ];
  for (const lock of locks) {
    assertLockOrder(history, lock, "block");
  }
  history.status = "acquiring";
  const rows = executedRows(
    await tx.execute(sql`
      SELECT workspace_status AS status, version_current AS "versionCurrent", generation, zip_page AS "zipPage"
      FROM extraction_dispatch.lock_source(${runId}::uuid)
    `),
  );
  const source = v.parse(leasedDispatchRows, rows).at(0);
  if (source) {
    for (const lock of locks) {
      retainLock(history, lock);
    }
  }
  completeAcquisition(history);
  return source;
};

type AggregateEntityBatchOptions = {
  /** Recheck a filtered selection under the same lock as the snapshot. */
  eligibility?: SQL | undefined;
  tx: Transaction;
  ids: readonly AggregateIdentities["entity"][];
  mode: RowLockMode;
  limit: number;
};

type WorkspaceRowIdentity = { id: string; workspaceId: string };

type WorkspaceRowBatchOptions<
  Identity extends WorkspaceRowIdentity,
  Row extends WorkspaceRowIdentity,
> = {
  tx: Transaction;
  /** The batch's name in its panics, e.g. "Aggregate entity batch". */
  label: string;
  ids: readonly Identity[];
  lockOf: (id: Identity) => HeldLock;
  /** One statement that locks the ordered rows. */
  select: (ordered: readonly Identity[]) => Promise<Row[]>;
};

/**
 * One ordered acquisition of tenant-scoped aggregate rows: every declared
 * lock is checked against the history first, the rows are locked by one
 * statement in id order, and each returned row retains its declared lock.
 */
const withWorkspaceRowBatch = async <
  Identity extends WorkspaceRowIdentity,
  Row extends WorkspaceRowIdentity,
>({
  tx,
  label,
  ids,
  lockOf,
  select,
}: WorkspaceRowBatchOptions<Identity, Row>) => {
  const identities = new Map<string, Identity>();
  for (const id of ids) {
    const previous = identities.get(id.id);
    if (previous !== undefined && previous.workspaceId !== id.workspaceId) {
      panic(`${label} declares conflicting tenant identities`);
    }
    identities.set(id.id, id);
  }
  const ordered = [...identities.values()].toSorted((left, right) =>
    compareCodeUnit(left.id, right.id),
  );
  if (ordered.length === 0) {
    return [];
  }
  const history = lockHistory(tx);
  assertAggregateLevelAvailable(history);
  const locks = new Map(ordered.map((id) => [id.id, lockOf(id)]));
  for (const lock of locks.values()) {
    assertLockOrder(history, lock, "block");
  }
  history.status = "acquiring";
  const rows = await select(ordered);
  for (const lock of locks.values()) {
    retainReservation(history, lock);
  }
  for (const row of rows) {
    const identity =
      identities.get(row.id) ?? panic(`${label} returned an undeclared row`);
    if (row.workspaceId !== identity.workspaceId) {
      panic(`${label} returned an undeclared tenant`);
    }
    retainLock(
      history,
      locks.get(row.id) ?? panic("Missing aggregate batch lock"),
    );
  }
  completeAcquisition(history);
  return rows;
};

/** Bounded entity snapshots keep one ordered acquisition for a repair batch. */
export const withAggregateEntityBatch = async ({
  eligibility,
  tx,
  ids,
  mode,
  limit,
}: AggregateEntityBatchOptions) => {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    panic("Aggregate entity batch requires a positive integer limit");
  }
  return await withWorkspaceRowBatch({
    tx,
    label: "Aggregate entity batch",
    ids,
    lockOf: (id) => rowLock({ aggregate: "entity", id }, mode),
    select: async (ordered) =>
      await tx
        .select({
          id: entities.id,
          workspaceId: entities.workspaceId,
          currentVersionId: entities.currentVersionId,
          readOnly: entities.readOnly,
        })
        .from(entities)
        .where(
          and(
            eligibility,
            anyOf(
              ordered.map((id) =>
                and(
                  eq(entities.id, id.id),
                  eq(entities.workspaceId, id.workspaceId),
                ),
              ),
            ),
          ),
        )
        .orderBy(sql`${entities.id}::text COLLATE "C"`)
        .limit(limit)
        .for(mode),
  });
};

type AggregateFolioCollabRoomBatchOptions = {
  tx: Transaction;
  ids: readonly AggregateIdentities["folioCollabRoom"][];
  mode: RowLockMode;
};

/**
 * Lock a set of collaboration rooms in one ordered statement, recorded in the
 * lock history like one `withAggregateLock` per room, and read the stored
 * snapshot pointers the deletion records.
 */
export const withAggregateFolioCollabRoomBatch = async ({
  tx,
  ids,
  mode,
}: AggregateFolioCollabRoomBatchOptions) =>
  await withWorkspaceRowBatch({
    tx,
    label: "Aggregate room batch",
    ids,
    lockOf: (id) => rowLock({ aggregate: "folioCollabRoom", id }, mode),
    select: async (ordered) =>
      await tx
        .select({
          docxCheckpointFileId: folioCollabRooms.docxCheckpointFileId,
          docxCheckpointUpdatedAt: folioCollabRooms.docxCheckpointUpdatedAt,
          id: folioCollabRooms.id,
          workspaceId: folioCollabRooms.workspaceId,
          yjsSnapshotFileId: folioCollabRooms.yjsSnapshotFileId,
          yjsSnapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
        })
        .from(folioCollabRooms)
        .where(
          anyOf(
            ordered.map((id) =>
              and(
                eq(folioCollabRooms.id, id.id),
                eq(folioCollabRooms.workspaceId, id.workspaceId),
              ),
            ),
          ),
        )
        .orderBy(sql`${folioCollabRooms.id}::text COLLATE "C"`)
        .limit(ordered.length)
        .for(mode),
  });

const rowStatement = (
  options: RowIdentityOptions,
  mode: RowLockMode,
  wait: "block" | "nowait",
) => {
  const resource = rowResource(options);
  const columns = [...resource.columns, ...resource.scopeColumns];
  const values = [...resource.values, ...resource.scopeValues];
  const keys = columns.map(
    (column, index) =>
      sql`${sql.identifier(column)} = ${values.at(index) ?? panic("Missing aggregate row key")}`,
  );
  return sql`SELECT ${sql.join(
    resource.columns.map((column) => sql.identifier(column)),
    sql`, `,
  )} FROM ${sql.identifier("public")}.${sql.identifier(resource.table)} WHERE ${sql.join(keys, sql` AND `)} ${sql.raw(`FOR ${mode.toUpperCase()}`)} ${wait === "nowait" ? sql`NOWAIT` : sql``}`;
};
/** The second key and lock order of an aggregate one string identifies. */
const hashedId = ({
  aggregate,
  id,
}: {
  aggregate: AggregateName;
  id: string;
}) => ({
  second: sql`hashtext(${id})`,
  order: [aggregate, id],
});
/** The second key and lock order of an aggregate one organization identifies. */
const organizationKeyed = ({
  aggregate,
  id,
}: {
  aggregate: AggregateName;
  id: { organizationId: string };
}) => ({
  second: sql`hashtext(${id.organizationId})`,
  order: [aggregate, id.organizationId],
});
const organizationUserKeyed = ({
  aggregate,
  id,
}: {
  aggregate: AggregateName;
  id: { organizationId: string; userId: string };
}) => ({
  second: sql`hashtext(${JSON.stringify([id.organizationId, id.userId])})`,
  order: [aggregate, id.organizationId, id.userId],
});
const workspaceKeyed = ({
  aggregate,
  id,
}: {
  aggregate: AggregateName;
  id: { workspaceId: string };
}) => ({
  second: sql`hashtext(${id.workspaceId})`,
  order: [aggregate, id.workspaceId],
});
/** The second key and lock order of an aggregate several strings identify. */
const partsKeyed = (aggregate: AggregateName, parts: readonly string[]) => ({
  second: sql`hashtext(${JSON.stringify(parts)})`,
  order: [aggregate, ...parts],
});
const LEGISLATION_ADDRESS_NAMESPACE = 0x0f_10_cc_ba;
const LEGISLATION_WORK_NAMESPACE = 0x0f_10_cc_ad;
const advisoryResource = (options: AdvisoryIdentityOptions) => {
  switch (options.aggregate) {
    case "organizationObjectIntent":
      return {
        first: sql`${ORGANIZATION_OBJECT_INTENT_LOCK_NAMESPACE}::integer`,
        ...hashedId(options),
      };
    case "legislationAddress":
      return {
        first: sql`${LEGISLATION_ADDRESS_NAMESPACE}::integer`,
        second: sql`hashtext(${JSON.stringify([options.id.country, options.id.slug])})`,
        order: [options.aggregate, options.id.country, options.id.slug],
      };
    case "legislationAmendmentWork":
      return {
        first: sql`${LEGISLATION_WORK_NAMESPACE}::integer`,
        ...partsKeyed(options.aggregate, [
          options.id.sourceId,
          options.id.eli,
          options.id.language,
        ]),
      };
    case "chatOwnerStoredContentEgress": {
      const key = chatOwnerStoredContentEgressKey(options.id);
      return {
        first: sql`${CHAT_OWNER_STORED_CONTENT_EGRESS_LOCK_NAMESPACE}::integer`,
        second: sql`hashtext(${key})`,
        order: [options.aggregate, key],
      };
    }
    case "chatStoredContentEgress":
      return {
        first: sql`${CHAT_STORED_CONTENT_EGRESS_LOCK_NAMESPACE}::integer`,
        ...hashedId(options),
      };
    case "fileChatStart":
      return {
        first: sql`${0x0f_10_cc_bc}::integer`,
        ...partsKeyed(options.aggregate, [
          options.id.userId,
          options.id.entityId,
          options.id.propertyId,
        ]),
      };
    case "desktopBatch":
      return {
        first: sql`${0x0f_10_cc_ac}::integer`,
        ...partsKeyed(options.aggregate, [
          options.id.organizationId,
          options.id.userId,
          options.id.idempotencyKey,
        ]),
      };
    case "organizationDataBoxes":
      return {
        first: sql`hashtext('data-box-direction')`,
        ...organizationKeyed(options),
      };
    case "sampleCase":
      return {
        first: sql`hashtext('lists.sample-case')`,
        ...workspaceKeyed(options),
      };
    case "professionalUseAcceptance":
      return {
        first: sql`hashtext('professional-use')`,
        second: sql`hashtext(${options.id.userId})`,
        order: [options.aggregate, options.id.userId],
      };
    case "chatThreadSearchRebuild":
      return { first: sql`${CHAT_SEARCH_NS}::integer`, ...hashedId(options) };
    case "invoiceSendCapacity":
      return {
        first: sql`hashtext('invoice-send-capacity')`,
        ...organizationKeyed(options),
      };
    case "contactCapacity":
      return {
        first: sql`hashtext('contact_capacity')`,
        ...organizationKeyed(options),
      };
    case "dictationVocabularyCapacity":
      return { first: sql`${DICT_NS}::integer`, ...organizationKeyed(options) };
    case "chatToolGrants":
      return {
        first: sql`hashtext('chat.tool-grants')`,
        ...organizationUserKeyed(options),
      };
    case "billingDraftSettings":
      return {
        first: sql`${BILLING_DRAFT_SETTINGS_LOCK_NAMESPACE}::integer`,
        ...organizationKeyed(options),
      };
    case "fileComparisonCapacity":
      return {
        first: sql`${0x0f_10_cc_b2}::integer`,
        ...organizationKeyed(options),
      };
    case "rateCardOrganization":
      return {
        first: sql`${0x0f_10_cc_b9}::integer`,
        ...organizationKeyed(options),
      };
    case "desktopRunnerCapacity":
      return {
        first: sql`hashtext('desktop-runner-capacity')`,
        ...organizationUserKeyed(options),
      };
    case "billingCodeCapacity":
      return {
        first: sql`hashtext('billing-code-capacity')`,
        ...workspaceKeyed(options),
      };
    case "expenseCapacity":
      return {
        first: sql`hashtext('expense-capacity')`,
        ...workspaceKeyed(options),
      };
    case "rateTableWorkspace":
      return {
        first: sql`hashtext('rate-table-workspace')`,
        ...workspaceKeyed(options),
      };
    case "mcpOAuthState":
      return {
        first: sql`${0x4d_43_50_4f}::integer`,
        // A JSON array keeps the three ids apart without a separator they
        // could contain; PostgreSQL text parameters cannot carry NUL.
        second: sql`hashtext(${JSON.stringify([
          options.id.organizationId,
          options.id.connectorId,
          options.id.userId,
        ])})`,
        order: [
          options.aggregate,
          options.id.organizationId,
          options.id.connectorId,
          options.id.userId,
        ],
      };
    case "personalCatalog":
      return {
        first: sql`hashtext(${options.id.organizationId})`,
        second: sql`hashtext(${options.id.userId})`,
        order: [
          options.aggregate,
          options.id.organizationId,
          options.id.userId,
        ],
      };
    case "readerAnnotation":
      return {
        first: sql`${READER_ANNOTATION_LOCK_NAMESPACE}::integer`,
        second: sql`hashtext(${JSON.stringify([options.id.userId, options.id.id])})`,
        order: [
          options.aggregate,
          options.id.organizationId,
          options.id.userId,
          options.id.id,
        ],
      };
    case "orgFeatureAdmission":
      return {
        first: sql`${0x0f_10_cc_aa}::integer`,
        second: sql`hashtext(${`${options.id.featureId}:${options.id.organizationId}`})`,
        order: [
          options.aggregate,
          options.id.organizationId,
          options.id.featureId,
        ],
      };
    case "definitionCap":
      return {
        first: sql`${0x0f_10_cc_ab}::integer`,
        second: sql`hashtext(${options.id.definitionId})`,
        order: [options.aggregate, options.id.definitionId],
      };
    case "caseLawRepublication":
      return {
        first: sql`${0x0f_10_cc_ae}::integer`,
        second: sql`0::integer`,
        order: [options.aggregate, options.id],
      };
    case "caseLawSitemapMonth":
      return {
        first: sql`${0x0f_10_cc_b5}::integer`,
        second: sql`hashtext(${JSON.stringify([options.id.country, options.id.year, options.id.month])})`,
        order: [
          options.aggregate,
          options.id.country,
          options.id.year,
          options.id.month,
        ],
      };
    case "corpusProjectionOfflineRequest":
      return { first: sql`${OFFLINE_REQUEST}::integer`, ...hashedId(options) };
    default:
      options satisfies never;
      return panic("Unknown advisory aggregate");
  }
};

type AggregateSessionConnection = {
  unsafe: (query: string, params?: unknown[]) => PromiseLike<unknown>;
};

const firstSessionRow = (rows: unknown): unknown => {
  if (!Array.isArray(rows)) {
    return undefined;
  }
  const values: unknown[] = rows;
  return values.at(0);
};

/**
 * How long a waiting egress queues in Postgres behind writers' transactions
 * per try. Those are short, so its turn comes well within this; a wait can
 * outlast its budget by at most this much.
 */
const EGRESS_QUEUE_BEHIND_WRITERS_MS = 1000;

/** What a holder of the stored-content egress fence may do beside its work. */
export type ChatStoredContentEgressHold = {
  /**
   * Runs the provider call and stops it once a transaction, such as a member's
   * removal or the thread's deletion, waits for the owner's fence or the
   * thread's. Another egress is no reason to stop.
   */
  giveWay: <V>(
    call: (stop: AbortSignal) => Promise<V>,
  ) => Promise<GiveWayOutcome<V>>;
};

const waitingRow = v.object({ waiting: v.boolean() });

type ChatEgressFenceKeys = {
  ownerKey: string;
  threadId: SafeId<"chatThread">;
};

/**
 * Whether a transaction is queued in Postgres for the owner's fence or the
 * thread's. Another egress can queue there too, but only from its place in
 * that fence's line, whose key it holds.
 */
const chatEgressFenceWaitedFor = async (
  session: AdvisoryLineSession,
  { ownerKey, threadId }: ChatEgressFenceKeys,
): Promise<boolean> => {
  const values: string[] = [];
  const waiters = [
    {
      key: ownerKey,
      line: CHAT_OWNER_STORED_CONTENT_EGRESS_LINE_NAMESPACE,
      lock: CHAT_OWNER_STORED_CONTENT_EGRESS_LOCK_NAMESPACE,
    },
    {
      key: threadId,
      line: CHAT_STORED_CONTENT_EGRESS_LINE_NAMESPACE,
      lock: CHAT_STORED_CONTENT_EGRESS_LOCK_NAMESPACE,
    },
  ].map(
    ({ key, line, lock }) => `
         SELECT 1 FROM held w
          WHERE ${pairKeyIs("w", [{ integer: lock }, { hashOf: key }], values)}
            AND NOT w.granted
            AND NOT EXISTS (
              SELECT 1 FROM held l
               WHERE ${pairLockedBy("l", [{ integer: line }, { hashOf: key }], values)}
                 AND l.pid = w.pid)`,
  );
  const row = firstSessionRow(
    await session.unsafe(
      `WITH held AS MATERIALIZED (
           SELECT * FROM pg_catalog.pg_locks)
       SELECT EXISTS (${waiters.join(" UNION ALL ")}) AS waiting`,
      values,
    ),
  );
  return v.parse(waitingRow, row).waiting;
};

/**
 * Hold the thread's stored-content egress fence on one physical session.
 * Transaction writers use the same key through `withAggregateLock`; holding
 * this session lock across provider I/O linearizes raw egress with a thread's
 * irreversible switch to anonymized mode without keeping a transaction open.
 *
 * The holder keeps the fence across a provider call, so a second egress may
 * wait for a while. It waits with non-blocking tries and sleeps in the
 * process between them, so its session stays idle. Owner key first, then the
 * thread's, as every holder takes them; each key gets its own `waitMs`, as
 * the blocking form's `lock_timeout` gave each statement, and past it the
 * wait returns `AggregateLockBusy` without running `work`.
 *
 * Polling gives up the server's arrival order, so each key keeps a line of
 * session waiters: a later egress's first try is refused while one waits, and
 * cannot overtake it by arriving between two of its tries. Transaction
 * writers still block in `withAggregateLock`; they queue inside the server
 * and hold the key only for their transaction. While one of them holds it,
 * the first egress in line queues there too, briefly, so writes that overlap
 * without a gap cannot keep it out until its budget ends.
 *
 * A provider call can outlast what such a writer should wait, so `work` makes
 * it through `giveWay`. The writer is already queued when the fence is let
 * go, so Postgres hands it over, and this holder's next try comes after it.
 */
export const withChatStoredContentEgressSessionLock = async <T>({
  connection,
  organizationId,
  threadId,
  userId,
  waitMs,
  signal,
  now = () => Temporal.Now.instant().epochMilliseconds,
  sleep = async (milliseconds) => {
    await sleepFor(milliseconds, signal === undefined ? {} : { signal });
  },
  captureLineFailure,
  work,
}: {
  /** A reserved session: one that cannot leave a line is closed, never released. */
  connection: AggregateSessionConnection &
    Pick<ReservedSQL, "close" | "release">;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  /** How long each key may take to come free. */
  waitMs: number;
  /** Ends the wait between tries. */
  signal?: AbortSignal | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** See `AdvisoryLockLinePollOptions.captureLineFailure`. */
  captureLineFailure: (error: unknown) => Promise<void>;
  work: (hold: ChatStoredContentEgressHold) => Promise<T>;
}): Promise<Result<T, AggregateLockBusy>> => {
  const ownerKey = chatOwnerStoredContentEgressKey({ organizationId, userId });
  // Once retired, the session holds no key, and nothing is unlocked on it.
  const session = { retired: false };
  const hold = async (
    aggregate: "chatOwnerStoredContentEgress" | "chatStoredContentEgress",
    namespace: number,
    lineNamespace: number,
    key: string,
  ) => {
    const outcome = await pollAdvisoryLockInLine({
      waitMs,
      now,
      sleep,
      captureLineFailure,
      line: advisoryLockLine(connection, {
        lock: [{ integer: namespace }, { hashOf: key }],
        line: [{ integer: lineNamespace }, { hashOf: key }],
        queueBehindTransactionsMs: EGRESS_QUEUE_BEHIND_WRITERS_MS,
        retire: async () => {
          session.retired = true;
          await terminateReserved(connection);
        },
      }),
    });
    return outcome.status === "timed-out"
      ? Result.err(
          new AggregateLockBusy({
            aggregate,
            message: `Chat stored-content egress fence stayed held for ${String(outcome.waitedMs)} ms`,
          }),
        )
      : Result.ok(undefined);
  };
  let ownerAcquired = false;
  let threadAcquired = false;
  try {
    const owner = await hold(
      "chatOwnerStoredContentEgress",
      CHAT_OWNER_STORED_CONTENT_EGRESS_LOCK_NAMESPACE,
      CHAT_OWNER_STORED_CONTENT_EGRESS_LINE_NAMESPACE,
      ownerKey,
    );
    if (owner.isErr()) {
      return Result.err(owner.error);
    }
    ownerAcquired = true;
    const thread = await hold(
      "chatStoredContentEgress",
      CHAT_STORED_CONTENT_EGRESS_LOCK_NAMESPACE,
      CHAT_STORED_CONTENT_EGRESS_LINE_NAMESPACE,
      threadId,
    );
    if (thread.isErr()) {
      return Result.err(thread.error);
    }
    threadAcquired = true;
    return Result.ok(
      await work({
        giveWay: async (call) =>
          await callGivingWay({
            isWaitedFor: async () =>
              await chatEgressFenceWaitedFor(connection, {
                ownerKey,
                threadId,
              }),
            call,
            pause: async (milliseconds, ended) => {
              await sleepFor(milliseconds, { signal: ended });
            },
            captureQuestionFailure: captureLineFailure,
          }),
      }),
    );
  } finally {
    if (threadAcquired && !session.retired) {
      const rows = await connection.unsafe(
        "SELECT pg_advisory_unlock($1::integer, hashtext($2::text)) AS released",
        [CHAT_STORED_CONTENT_EGRESS_LOCK_NAMESPACE, threadId],
      );
      let released: unknown;
      if (Array.isArray(rows)) {
        const values: unknown[] = rows;
        released = values.at(0);
      }
      if (!isRecord(released) || released["released"] !== true) {
        panic("Chat stored-content egress lock was not held at release");
      }
    }
    if (ownerAcquired && !session.retired) {
      const rows = await connection.unsafe(
        "SELECT pg_advisory_unlock($1::integer, hashtext($2::text)) AS released",
        [CHAT_OWNER_STORED_CONTENT_EGRESS_LOCK_NAMESPACE, ownerKey],
      );
      let released: unknown;
      if (Array.isArray(rows)) {
        const values: unknown[] = rows;
        released = values.at(0);
      }
      if (!isRecord(released) || released["released"] !== true) {
        panic("Chat owner stored-content egress lock was not held at release");
      }
    }
  }
};
const busy = (aggregate: AggregateName): AggregateLockResult => ({
  status: "busy",
  error: new AggregateLockBusy({
    aggregate,
    message: "The requested aggregate lock is busy",
  }),
});
const knownAdvisoryKey = (history: LockHistory, logical: string): string => {
  for (
    let level: LockHistory | undefined = history;
    level !== undefined;
    level = level.parent
  ) {
    const key = level.aliases.get(logical);
    if (key !== undefined) {
      return key;
    }
  }
  return logical;
};
const physicalAdvisoryKey = (row: unknown): string => {
  if (
    !isRecord(row) ||
    typeof row["key1"] !== "number" ||
    typeof row["key2"] !== "number"
  ) {
    return panic("Missing physical advisory lock identity");
  }
  return JSON.stringify(["advisory", row["key1"], row["key2"]]);
};

/** Blocking acquisitions ascend; explicit nonblocking requests retain the high-water on success. */
export const withAggregateLock = async (
  options: AggregateLockOptions,
): Promise<AggregateLockResult> => await acquireAggregateLock(options);

type AdvisoryBatchOptions = {
  [Name in "legislationAmendmentWork" | "legislationAddress"]: {
    aggregate: Name;
    ids: readonly AggregateIdentities[Name][];
    tx: ExecuteTransaction;
  };
}["legislationAmendmentWork" | "legislationAddress"];

/** Blocking exclusive locks for one typed identity set, in canonical order.
 * One statement retains each physical alias, lock and ordering reservation in
 * the same transaction/savepoint ledger as individual acquisitions. */
export const withAggregateAdvisoryBatch = async (
  options: AdvisoryBatchOptions,
): Promise<void> => {
  const history = lockHistory(options.tx);
  assertAggregateLevelAvailable(history);
  const resources =
    options.aggregate === "legislationAddress"
      ? options.ids.map((id) =>
          advisoryResource({ aggregate: "legislationAddress", id }),
        )
      : options.ids.map((id) =>
          advisoryResource({ aggregate: "legislationAmendmentWork", id }),
        );
  const planned = [
    ...new Map(
      resources.map((resource) => [JSON.stringify(resource.order), resource]),
    ).entries(),
  ]
    .toSorted(([a], [b]) => compareCodeUnit(a, b))
    .map(([orderKey, resource]) => ({
      resource,
      lock: {
        rank: AGGREGATE_LOCKS[options.aggregate].rank,
        orderKey,
        key: knownAdvisoryKey(history, orderKey),
        mode: "advisory exclusive" as const,
      },
    }));
  if (planned.length === 0) {
    return;
  }
  const namespace =
    options.aggregate === "legislationAddress"
      ? LEGISLATION_ADDRESS_NAMESPACE
      : LEGISLATION_WORK_NAMESPACE;
  const payload = JSON.stringify(
    planned.map(({ resource }, ordinal) => ({
      ordinal,
      identity: JSON.stringify(resource.order.slice(1)),
    })),
  );
  const keys = sql`SELECT ordinal, ${namespace}::integer AS key1, hashtext(identity) AS key2
    FROM jsonb_to_recordset(${payload}::text::jsonb) AS batch(ordinal integer, identity text)`;
  const sharedKeys = new Set(
    allHeldLocks(history)
      .filter((lock) => lock.mode === "advisory shared")
      .map((lock) => lock.key),
  );
  // Match individual acquisitions: resolve physical aliases before checking
  // shared-to-exclusive upgrades or canonical order. This conditional read
  // acquires no advisory lock and changes no ledger entry.
  if (sharedKeys.size > 0) {
    history.status = "acquiring";
    const metadata = executedRows(
      await options.tx.execute(sql`
      SELECT ordinal, key1, key2 FROM (${keys}) AS keys ORDER BY ordinal
    `),
    );
    completeAcquisition(history);
    if (metadata.length !== planned.length) {
      panic("Aggregate batch key resolution is incomplete");
    }
    for (const [ordinal, { lock }] of planned.entries()) {
      const row = metadata.at(ordinal);
      if (!isRecord(row) || row["ordinal"] !== ordinal) {
        panic("Missing ordered aggregate batch key");
      }
      lock.key = physicalAdvisoryKey(row);
    }
    if (planned.some(({ lock }) => sharedKeys.has(lock.key))) {
      abortTransaction(
        new AggregateLockUpgradeRefused({
          aggregate: options.aggregate,
          message:
            "Take the exclusive advisory mode before holding the shared mode",
        }),
      );
    }
  }
  for (const { lock } of planned) {
    assertLockOrder(history, lock, "block");
  }
  history.status = "acquiring";
  const rows = executedRows(
    await options.tx.execute(sql`
    WITH ordered AS MATERIALIZED (
      SELECT * FROM (${keys}) AS keys ORDER BY ordinal
    )
    SELECT ordinal, key1, key2, pg_advisory_xact_lock(key1,key2) AS acquired
    FROM ordered ORDER BY ordinal
  `),
  );
  if (rows.length !== planned.length) {
    panic("Aggregate batch acquisition is incomplete");
  }
  for (const [ordinal, { lock }] of planned.entries()) {
    const row = rows.at(ordinal);
    if (!isRecord(row) || row["ordinal"] !== ordinal) {
      panic("Missing ordered aggregate batch acquisition outcome");
    }
    const key = physicalAdvisoryKey(row);
    history.aliases.set(lock.orderKey, key);
    retainLock(history, { ...lock, key });
  }
  completeAcquisition(history);
};

/**
 * `alongside` is one further blocking transaction-scoped advisory lock this
 * module owns, evaluated in the same statement right after the aggregate's
 * own lock, so a pair that is always taken together costs one round trip.
 */
const acquireAggregateLock = async (
  options: AggregateLockOptions,
  alongside?: SQL,
): Promise<AggregateLockResult> => {
  const { tx, aggregate } = options;
  const wait = options.wait ?? "block";
  if (alongside !== undefined && wait !== "block") {
    return panic("A companion advisory lock only blocks");
  }
  const history = lockHistory(tx);
  assertAggregateLevelAvailable(history);
  if (!isRowLockOptions(options)) {
    const resource = advisoryResource(options);
    const logicalKey = JSON.stringify(resource.order);
    const mode = options.mode ?? "exclusive";
    const held = allHeldLocks(history);
    let key = knownAdvisoryKey(history, logicalKey);
    // Resolve hash aliases before deciding shared coverage or refusing an upgrade.
    if (
      key === logicalKey &&
      held.some(
        (previous) =>
          previous.mode === "advisory shared" ||
          (mode === "shared" && previous.mode === "advisory exclusive"),
      )
    ) {
      history.status = "acquiring";
      const metadata = executedRows(
        await tx.execute(
          sql`SELECT ${resource.first} AS key1, ${resource.second} AS key2`,
        ),
      );
      key = physicalAdvisoryKey(metadata.at(0));
      completeAcquisition(history);
    }
    const lock = {
      rank: AGGREGATE_LOCKS[aggregate].rank,
      key,
      orderKey: logicalKey,
      mode: `advisory ${mode}`,
    } as const;
    if (
      mode === "shared" &&
      held.some(
        (previous) =>
          previous.key === key && modeCovers(previous.mode, lock.mode),
      )
    ) {
      history.aliases.set(logicalKey, key);
      retainReservation(history, lock);
      if (alongside !== undefined) {
        await tx.execute(sql`SELECT ${alongside}`);
      }
      return { status: "locked" };
    }
    if (
      mode === "exclusive" &&
      held.some(
        (previous) =>
          previous.key === key && previous.mode === "advisory shared",
      )
    ) {
      return abortTransaction(
        new AggregateLockUpgradeRefused({
          aggregate,
          message:
            "Take the exclusive advisory mode before holding the shared mode",
        }),
      );
    }
    assertLockOrder(history, lock, wait);
    if (
      options.aggregate === "chatStoredContentEgress" &&
      !held.some((previous) => previous.key === key)
    ) {
      assertContentFenceBeforeChatRow(history, options.id);
    }
    const statements = {
      shared: {
        block: sql`pg_advisory_xact_lock_shared(${resource.first}, ${resource.second})`,
        nowait: sql`pg_try_advisory_xact_lock_shared(${resource.first}, ${resource.second})`,
      },
      exclusive: {
        block: sql`pg_advisory_xact_lock(${resource.first}, ${resource.second})`,
        nowait: sql`pg_try_advisory_xact_lock(${resource.first}, ${resource.second})`,
      },
    } as const satisfies Record<
      AdvisoryLockMode,
      Record<"block" | "nowait", SQL>
    >;
    history.status = "acquiring";
    const rows = executedRows(
      await tx.execute(
        alongside === undefined
          ? sql`SELECT ${resource.first} AS key1, ${resource.second} AS key2, ${statements[mode][wait]} AS acquired`
          : sql`SELECT ${resource.first} AS key1, ${resource.second} AS key2, ${statements[mode][wait]} AS acquired, ${alongside} AS alongside`,
      ),
    );
    const row = rows.at(0);
    const physicalKey = physicalAdvisoryKey(row);
    if (
      wait === "nowait" &&
      (!isRecord(row) || typeof row["acquired"] !== "boolean")
    ) {
      panic("Missing advisory acquisition outcome");
    }
    const acquired =
      wait === "block" || (isRecord(row) && row["acquired"] === true);
    if (acquired) {
      history.aliases.set(logicalKey, physicalKey);
      retainLock(history, { ...lock, key: physicalKey });
    }
    completeAcquisition(history);
    return acquired ? { status: "locked" } : busy(aggregate);
  }
  if (alongside !== undefined) {
    return panic("A companion advisory lock accompanies an advisory aggregate");
  }
  const mode = options.mode;
  const lock = rowLock(options, mode);
  assertLockOrder(history, lock, wait);
  if (options.wait === "nowait") {
    const result = await Result.tryPromise(
      async () =>
        await withAggregateSavepoint(options.tx, async (child) => {
          const childHistory = lockHistory(child);
          assertAggregateLevelAvailable(childHistory);
          childHistory.status = "acquiring";
          const rows = executedRows(
            await child.execute(rowStatement(options, mode, "nowait")),
          );
          if (rows.length > 0) {
            retainLock(childHistory, lock);
            retainAggregateChatRow(childHistory, options);
          }
          completeAcquisition(childHistory);
          return rows.length === 0
            ? ({ status: "missing" } as const)
            : ({ status: "locked" } as const);
        }),
    );
    if (result.isOk()) {
      return result.value;
    }
    if (getPgErrorCode(result.error) === PG_ERROR.LOCK_NOT_AVAILABLE) {
      return busy(aggregate);
    }
    return abortTransaction(result.error.cause);
  }
  history.status = "acquiring";
  const rows = executedRows(
    await tx.execute(rowStatement(options, mode, "block")),
  );
  if (rows.length > 0) {
    retainLock(history, lock);
    retainAggregateChatRow(history, options);
  }
  completeAcquisition(history);
  return rows.length > 0 ? { status: "locked" } : { status: "missing" };
};

/** Pin the queued run and lease only for the input insert. A concurrent
 * claim or reassignment leaves this invocation with no input to deliver. */
export const assignedSourceInsertLock = () =>
  sql`FOR SHARE OF j, l SKIP LOCKED`;

/** The queue claim owns this nonblocking row-lock clause. */
export const chatCompactionQueueClaimLock = () => sql`FOR UPDATE SKIP LOCKED`;

/** The memory extraction queue claim owns this nonblocking row-lock clause. */
export const memoryExtractionQueueClaimLock = () => sql`FOR UPDATE SKIP LOCKED`;

/**
 * A sitemap touch fold claims each queued decision with this clause on the
 * alias `claim`: a share lock that never waits, so a writer still in flight
 * keeps its touch queued and a later writer waits for the fold to commit.
 */
export const caseLawSitemapTouchClaimLock = () =>
  sql`FOR SHARE OF claim SKIP LOCKED`;

/**
 * The sitemap file renderer's write takes the shard row it rendered (alias
 * `shard`) with this clause, and only in that final statement: the shard read
 * before it holds no row lock. A row a recount, removal or touch fold is
 * writing is skipped rather than waited for, and the file is not written: a
 * fold re-versions a row without changing what the file compares, so the
 * share lock (not a key share) is what keeps a render read before the touched
 * write from storing past it. A writer that comes later waits only for that
 * statement's commit, then deletes the file.
 */
export const caseLawSitemapShardRenderLock = () =>
  sql`FOR SHARE OF shard SKIP LOCKED`;

/**
 * The sitemap file renderer claims files no listed shard names (alias
 * `file`) with this clause: a file a recount is deleting is skipped rather
 * than waited for, so a render batch never waits on a recount.
 */
export const caseLawSitemapShardFileOrphanClaimLock = () =>
  sql`FOR UPDATE OF file SKIP LOCKED`;

type OpenSigningPageOptions = {
  tx: Transaction;
  sessions: readonly AggregateIdentities["signingSession"][];
};

/** Lock and recheck a discovered page; a concurrently closed session is no longer eligible. */
export const lockOpenSigningPage = async ({
  tx,
  sessions,
}: OpenSigningPageOptions) => {
  if (sessions.length === 0) {
    return [];
  }
  const history = lockHistory(tx);
  assertAggregateLevelAvailable(history);
  const ordered = sessions.toSorted((left, right) =>
    compareCodeUnit(left.id, right.id),
  );
  const locks = new Map(
    ordered.map((session) => [
      session.id,
      rowLock({ aggregate: "signingSession", id: session }, "update"),
    ]),
  );
  for (const lock of locks.values()) {
    assertLockOrder(history, lock, "block");
  }
  history.status = "acquiring";
  const rows = await tx.execute(sql`
    SELECT id, workspace_id FROM ${pdfSigningSessions}
    WHERE (id, workspace_id) IN (${sql.join(
      ordered.map(
        (session) => sql`(${session.id}::uuid, ${session.workspaceId}::uuid)`,
      ),
      sql`, `,
    )})
      AND status = 'open'
    ORDER BY id FOR UPDATE
  `);
  const heldIds = new Set(
    executedRows(rows).map((row) => v.parse(parentRowSchema, row).id),
  );
  for (const session of ordered) {
    if (heldIds.has(session.id)) {
      retainLock(
        history,
        locks.get(session.id) ?? panic("Missing signing session lock"),
      );
    }
  }
  completeAcquisition(history);
  return ordered.filter(({ id }) => heldIds.has(id));
};

type AggregateLockableQuery<Row> = {
  for: (mode: RowLockMode, config?: LockConfig) => PromiseLike<Row[]>;
  toSQL: () => { sql: string };
  as: (alias: string) => Subquery;
};
type DocumentSourceChild = Extract<
  RowIdentityOptions,
  { aggregate: "entityVersion" | "field" }
>;
type AggregateQueryIdentity =
  | (Extract<RowIdentityOptions, { aggregate: "entity" }> & {
      children?: readonly DocumentSourceChild[];
    })
  | (Exclude<RowIdentityOptions, { aggregate: "entity" }> & {
      children?: undefined;
    });

type AggregateRowQueryOptions<Row> = AggregateQueryIdentity & {
  mode: RowLockMode;
  select: (tx: Transaction) => {
    where: (predicate: SQL) => AggregateLockableQuery<Row>;
    toSQL: () => { sql: string };
    as: (alias: string) => Subquery;
  };
  where?: SQL;
  lockConfig?: Omit<LockConfig, "noWait" | "skipLocked">;
} & ({ tx: Transaction; wait?: "block" } | { tx: Transaction; wait: "nowait" });
type AggregateRowsResult<Row> =
  | { status: "locked" | "missing"; rows: Row[] }
  | { status: "busy"; error: AggregateLockBusy };

type RequestReceiptPrincipalRowsOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** Membership cleanup may hold later-ranked matter locks, so this entire set must be nonblocking. */
export const lockRequestReceiptPrincipalRows = async ({
  tx,
  organizationId,
  userId,
}: RequestReceiptPrincipalRowsOptions): Promise<
  AggregateRowsResult<{ id: SafeId<"requestIdempotencyReceipt"> }>
> => {
  const result = await Result.tryPromise(
    async () =>
      await withAggregateSavepoint(tx, async (child) => {
        const history = lockHistory(child);
        assertAggregateLevelAvailable(history);
        history.status = "acquiring";
        const rows = await child
          .select({ id: requestIdempotencyReceipts.id })
          .from(requestIdempotencyReceipts)
          .where(
            and(
              eq(requestIdempotencyReceipts.organizationId, organizationId),
              eq(requestIdempotencyReceipts.userId, userId),
            ),
          )
          .for("update", { noWait: true });
        for (const { id } of rows) {
          const requested = rowLock(
            { aggregate: "requestReceipt", id: { id, organizationId, userId } },
            "update",
          );
          assertLockOrder(history, requested, "nowait");
          retainLock(history, requested);
        }
        completeAcquisition(history);
        return rows;
      }),
  );
  if (result.isOk()) {
    return {
      status: result.value.length === 0 ? "missing" : "locked",
      rows: result.value,
    };
  }
  if (getPgErrorCode(result.error) === PG_ERROR.LOCK_NOT_AVAILABLE) {
    return {
      status: "busy",
      error: new AggregateLockBusy({
        aggregate: "requestReceipt",
        message: "The requested receipt principal is busy",
      }),
    };
  }
  return abortTransaction(result.error.cause);
};

type SelectToken = {
  kind: "word" | "identifier" | "symbol";
  value: string;
  depth: number;
};
const dollarDelimiter = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/uy;

const quotedToken = (source: string, start: number) => {
  const quote = source[start];
  const escaped =
    quote === "'" &&
    /(?:^|[^A-Za-z0-9_])(?:E|U&)$/iu.test(
      source.slice(Math.max(0, start - 3), start),
    );
  let value = "";
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    if (escaped && character === "\\") {
      index += 1;
      continue;
    }
    if (character !== quote) {
      if (quote === '"') {
        value += character;
      }
      continue;
    }
    if (source[index + 1] === quote) {
      if (quote === '"') {
        value += quote;
      }
      index += 1;
      continue;
    }
    return { end: index + 1, value };
  }
  return panic("Unterminated aggregate query quote");
};

const blockCommentEnd = (source: string, start: number) => {
  let depth = 1;
  for (let index = start + 2; index < source.length; index += 1) {
    if (source.startsWith("/*", index)) {
      depth += 1;
      index += 1;
    } else if (source.startsWith("*/", index)) {
      depth -= 1;
      index += 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return panic("Unterminated aggregate query comment");
};

/** Nested syntax is retained only to reject untracked row-lock clauses. */
const outerSelectTokens = (source: string): SelectToken[] => {
  const tokens: SelectToken[] = [];
  let depth = 0;
  let index = 0;
  while (index < source.length) {
    const character =
      source[index] ?? panic("Missing aggregate query character");
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    if (source.startsWith("--", index)) {
      const end = source.indexOf("\n", index + 2);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith("/*", index)) {
      index = blockCommentEnd(source, index);
      continue;
    }
    if (character === "'" || character === '"') {
      const quoted = quotedToken(source, index);
      if (character === '"') {
        tokens.push({ kind: "identifier", value: quoted.value, depth });
      }
      index = quoted.end;
      continue;
    }
    if (character === "$") {
      dollarDelimiter.lastIndex = index;
      const delimiter = dollarDelimiter.exec(source)?.at(0);
      if (delimiter !== undefined) {
        const end = source.indexOf(delimiter, index + delimiter.length);
        if (end === -1) {
          return panic("Unterminated aggregate query dollar quote");
        }
        index = end + delimiter.length;
        continue;
      }
    }
    if (character === "(") {
      if (depth === 0) {
        tokens.push({ kind: "symbol", value: character, depth });
      }
      depth += 1;
      index += 1;
      continue;
    }
    if (character === ")") {
      depth -= 1;
      if (depth < 0) {
        return panic("Unbalanced aggregate query parentheses");
      }
      if (depth === 0) {
        tokens.push({ kind: "symbol", value: character, depth });
      }
      index += 1;
      continue;
    }
    if (/[A-Za-z_]/u.test(character)) {
      const start = index;
      do {
        index += 1;
      } while (
        index < source.length &&
        /[A-Za-z0-9_$]/u.test(source[index] ?? "")
      );
      tokens.push({
        kind: "word",
        value: source.slice(start, index).toLowerCase(),
        depth,
      });
      continue;
    }
    tokens.push({ kind: "symbol", value: character, depth });
    index += 1;
  }
  if (depth !== 0) {
    return panic("Unbalanced aggregate query parentheses");
  }
  return tokens;
};

const aggregateSelectTarget = (source: string) => {
  const allTokens = outerSelectTokens(source);
  for (const [index, token] of allTokens.entries()) {
    if (token.kind !== "word" || token.value !== "for") {
      continue;
    }
    if (token.depth === 0) {
      panic("Aggregate query must not include a locking clause");
    }
    const strength = allTokens.at(index + 1);
    if (
      strength?.kind === "word" &&
      strength.depth === token.depth &&
      ["update", "share", "key", "no"].includes(strength.value)
    ) {
      panic("Nested aggregate row locking clauses are not tracked");
    }
  }
  const tokens = allTokens.filter((token) => token.depth === 0);
  if (tokens.some((token) => token.kind === "word" && token.value === "of")) {
    panic("Aggregate query must not include a locking clause");
  }
  if (
    tokens.some((token) => token.kind === "word" && token.value === "offset")
  ) {
    panic("Aggregate query must not include an offset");
  }
  const first = tokens.at(0);
  const fromIndexes = tokens.flatMap((token, index) =>
    token.kind === "word" && token.value === "from" ? [index] : [],
  );
  const fromIndex = fromIndexes.at(0);
  if (
    first?.kind !== "word" ||
    first.value !== "select" ||
    fromIndexes.length !== 1 ||
    fromIndex === undefined ||
    tokens.some((token) => token.kind === "symbol" && token.value === ";") ||
    tokens.some(
      (token) =>
        token.kind === "word" &&
        ["union", "intersect", "except"].includes(token.value),
    )
  ) {
    return panic("Unsupported aggregate SELECT target");
  }
  const table = tokens.at(fromIndex + 1);
  const following = tokens.at(fromIndex + 2);
  const supportedClause =
    following === undefined ||
    (following.kind === "word" &&
      [
        "where",
        "join",
        "inner",
        "left",
        "right",
        "full",
        "cross",
        "natural",
        "order",
        "group",
        "limit",
        "offset",
        "for",
        "fetch",
        "having",
        "window",
      ].includes(following.value));
  if (table === undefined || table.kind === "symbol" || !supportedClause) {
    return panic("Unsupported aggregate SELECT target");
  }
  return {
    table: table.value,
    tables: [
      table.value,
      ...tokens.flatMap((token, index) => {
        if (token.kind !== "word" || token.value !== "join") {
          return [];
        }
        const joined = tokens.at(index + 1);
        if (joined === undefined || joined.kind === "symbol") {
          return panic("Unsupported aggregate JOIN target");
        }
        return [joined.value];
      }),
    ],
    joined: tokens.some(
      (token) => token.kind === "word" && token.value === "join",
    ),
    filtered: tokens.some(
      (token) => token.kind === "word" && token.value === "where",
    ),
  };
};

type ProjectedColumn = { path: readonly string[]; column: PgColumn };
type CollectProjectedColumnsOptions = {
  selection: Record<string, unknown>;
  path: readonly string[];
  output: ProjectedColumn[];
  ancestors: Set<object>;
};

const collectProjectedColumns = ({
  selection,
  path,
  output,
  ancestors,
}: CollectProjectedColumnsOptions): void => {
  if (ancestors.has(selection)) {
    panic("Cyclic aggregate query projection");
  }
  ancestors.add(selection);
  // Descriptor values avoid the public selection proxy's throw for unrelated raw SQL extras.
  for (const [key, descriptor] of Object.entries(
    Object.getOwnPropertyDescriptors(selection),
  )) {
    const field: unknown = descriptor.value;
    const fieldPath = path.concat(key);
    if (is(field, PgColumn)) {
      output.push({ path: fieldPath, column: field });
      continue;
    }
    if (is(field, PgTable)) {
      collectProjectedColumns({
        selection: getColumns(field),
        path: fieldPath,
        output,
        ancestors,
      });
      continue;
    }
    if (is(field, SQL) || is(field, SQL.Aliased)) {
      continue;
    }
    if (isRecord(field)) {
      collectProjectedColumns({
        selection: field,
        path: fieldPath,
        output,
        ancestors,
      });
    }
  }
  ancestors.delete(selection);
};

type RegisteredProjection = {
  path: readonly string[];
  expected: string | number;
  kind: "physical" | "tenant";
  position: number;
};
const registeredProjection = (
  selection: Record<string, unknown>,
  resource: RowResource,
): RegisteredProjection[] => {
  const columns: ProjectedColumn[] = [];
  collectProjectedColumns({
    selection,
    path: [],
    output: columns,
    ancestors: new Set(),
  });
  const names = resource.columns.concat(resource.scopeColumns);
  const values = resource.values.concat(resource.scopeValues);
  return names.flatMap((name, index) => {
    const matching = columns.filter(({ column }) => {
      if (column.name !== name) {
        return false;
      }
      const table = getColumnTable(column);
      if (!is(table, PgTable)) {
        return false;
      }
      const config = getTableConfig(table);
      return (
        config.name === resource.table &&
        (config.schema === undefined || config.schema === "public")
      );
    });
    if (matching.length === 0) {
      panic(
        "Aggregate query must project its registered physical and tenant columns",
      );
    }
    const expected =
      values.at(index) ??
      panic("Missing registered aggregate projection value");
    const kind = index < resource.columns.length ? "physical" : "tenant";
    return matching.map(
      ({ path }) =>
        ({
          path,
          expected,
          kind,
          position: index,
        }) satisfies RegisteredProjection,
    );
  });
};

type ProjectedValue = RegisteredProjection & { value: unknown };
const projectedRowValues = (
  row: unknown,
  projection: readonly RegisteredProjection[],
): ProjectedValue[] =>
  projection.map((column) => {
    let value: unknown = row;
    for (const key of column.path) {
      if (!isRecord(value)) {
        panic("Aggregate query returned an invalid registered projection");
      }
      value = value[key];
    }
    return { ...column, value };
  });

const projectedPhysicalIdentity = (
  row: readonly ProjectedValue[],
): (string | number)[] => {
  const physicalValues: (string | number)[] = [];
  for (const { value, kind, position } of row) {
    if (kind !== "physical") {
      continue;
    }
    if (typeof value !== "string" && typeof value !== "number") {
      panic("Aggregate query returned an invalid physical key");
    }
    physicalValues[position] = value;
  }
  return physicalValues;
};

const validateProjectedRows = (rows: readonly ProjectedValue[][]): void => {
  if (rows.length > 1) {
    panic("Aggregate query returned more than one physical row");
  }
  for (const row of rows) {
    for (const { value, expected } of row) {
      if (value !== expected) {
        panic(
          "Aggregate query returned an undeclared physical or tenant resource",
        );
      }
    }
  }
};

/** Apply the registered identity and tenant predicate before locking; extra predicates can only narrow it. */
export function withAggregateRowQuery<Row>(
  options: AggregateRowQueryOptions<Row> & { wait?: "block" },
): Promise<Exclude<AggregateRowsResult<Row>, { status: "busy" }>>;
export function withAggregateRowQuery<Row>(
  options: AggregateRowQueryOptions<Row>,
): Promise<AggregateRowsResult<Row>>;
export async function withAggregateRowQuery<Row>(
  options: AggregateRowQueryOptions<Row>,
): Promise<AggregateRowsResult<Row>> {
  const history = lockHistory(options.tx);
  assertAggregateLevelAvailable(history);
  const wait = options.wait ?? "block";
  const children = options.children;
  const identities: RowIdentityOptions[] = [options];
  if (children !== undefined) {
    pushEach(identities, children);
  }
  const requests = identities.map((identity) =>
    rowLock(identity, options.mode),
  );
  for (const [index, requested] of requests.entries()) {
    assertLockOrder(history, requested, wait);
    const previous = requests.at(index - 1);
    if (
      index > 0 &&
      previous !== undefined &&
      requested.rank <= previous.rank
    ) {
      panic("Aggregate child locks must ascend by registered rank");
    }
  }
  const acquire = async (
    tx: Transaction,
  ): Promise<AggregateRowsResult<Row>> => {
    const queryHistory = lockHistory(tx);
    assertAggregateLevelAvailable(queryHistory);
    const query = options.select(tx);
    const primaryResource = rowResource(options);
    const table = primaryResource.table;
    const target = aggregateSelectTarget(query.toSQL().sql);
    if (target.table !== table) {
      panic("Aggregate query target does not match its registered resource");
    }
    if (target.filtered) {
      panic("Pass additional aggregate predicates through the where option");
    }
    const resources = identities.map(rowResource);
    const of = options.lockConfig?.of;
    let lockConfig = options.lockConfig;
    if (children !== undefined && children.length > 0) {
      if (of !== undefined) {
        panic("Aggregate child query owns its lock targets");
      }
      const tables = [
        entities,
        ...children.map((child) => {
          switch (child.aggregate) {
            case "entityVersion":
              return entityVersions;
            case "field":
              return fields;
            default:
              return panic("Unknown aggregate source child");
          }
        }),
      ];
      const registeredTables = resources.map(
        ({ table: targetTable }) => targetTable,
      );
      const joinedTargets = target.tables.filter((name) =>
        registeredTables.includes(name),
      );
      if (JSON.stringify(joinedTargets) !== JSON.stringify(registeredTables)) {
        panic("Aggregate child query joins must follow registered rank");
      }
      lockConfig = { ...options.lockConfig, of: tables };
    } else if (of !== undefined) {
      const targets = Array.isArray(of) ? of : [of];
      if (
        targets.length !== 1 ||
        targets.some((lockTarget) => getTableName(lockTarget) !== table)
      ) {
        panic(
          "Aggregate query lock target does not match its registered resource",
        );
      }
    } else if (target.joined) {
      panic("Joined aggregate query requires an explicit registered OF target");
    }
    const selection = getColumns(query.as("aggregate_projection"));
    const projections = resources.map((resource) =>
      registeredProjection(selection, resource),
    );
    const predicate =
      allOf([
        ...resources.flatMap((resource) => {
          const columns = [...resource.columns, ...resource.scopeColumns];
          const values = [...resource.values, ...resource.scopeValues];
          return columns.map(
            (column, index) =>
              sql`${sql.identifier(resource.table)}.${sql.identifier(column)} = ${values.at(index) ?? panic("Missing aggregate row key")}`,
          );
        }),
        options.where,
      ]) ?? panic("Missing registered aggregate predicate");
    const scopedQuery = query.where(predicate);
    aggregateSelectTarget(scopedQuery.toSQL().sql);
    assertAggregateLevelAvailable(queryHistory);
    queryHistory.status = "acquiring";
    const rows = await scopedQuery.for(
      options.mode,
      wait === "nowait" ? { ...lockConfig, noWait: true } : lockConfig,
    );
    // PostgreSQL may lock a snapshot-matching row and omit it after rechecking
    // an updated predicate. Reserve its order, but only returned rows confirm
    // held coverage for later acquisitions of the same identity.
    // https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE
    for (const [index, requested] of requests.entries()) {
      retainReservation(queryHistory, requested);
      const resource =
        resources.at(index) ?? panic("Missing aggregate resource");
      const projection =
        projections.at(index) ?? panic("Missing aggregate projection");
      const projected = rows.map((row) => projectedRowValues(row, projection));
      // Record every locked target before validating the returned identities.
      for (const row of projected) {
        const physicalValues = projectedPhysicalIdentity(row);
        retainLock(queryHistory, {
          ...requested,
          key: JSON.stringify(["row", resource.table, ...physicalValues]),
          orderKey: JSON.stringify([
            identities.at(index)?.aggregate,
            resource.table,
            ...physicalValues,
          ]),
        });
      }
    }
    completeAcquisition(queryHistory);
    for (const projection of projections) {
      validateProjectedRows(
        rows.map((row) => projectedRowValues(row, projection)),
      );
    }
    return { status: rows.length === 0 ? "missing" : "locked", rows };
  };
  if (wait === "nowait") {
    const result = await Result.tryPromise(
      async () => await withAggregateSavepoint(options.tx, acquire),
    );
    if (result.isOk()) {
      return result.value;
    }
    if (getPgErrorCode(result.error) === PG_ERROR.LOCK_NOT_AVAILABLE) {
      return {
        status: "busy",
        error: new AggregateLockBusy({
          aggregate: options.aggregate,
          message: "The requested aggregate lock is busy",
        }),
      };
    }
    return abortTransaction(result.error.cause);
  }
  return await acquire(options.tx);
}

type DecisionCitationStatsLockOptions = {
  tx: ExecuteTransaction;
  decisionId: SafeId<"caseLawDecision">;
};

const lockedDecisionRowSchema = v.object({ id: v.string() });

/** Coordinate republication linking with alias discovery during erasure. */
export const lockCaseLawRepublication = async ({
  tx,
  mode,
}: {
  tx: ExecuteTransaction;
  mode: AdvisoryLockMode;
}): Promise<void> => {
  await withAggregateLock({
    aggregate: "caseLawRepublication",
    id: "global",
    mode,
    tx,
  });
};

/**
 * Hold one public sitemap month from its count to its write, without
 * waiting: false when an overlapping refresh holds it, whose count is then
 * at least as new as one taken now.
 */
export const tryLockCaseLawSitemapMonth = async ({
  tx,
  month,
}: {
  tx: ExecuteTransaction;
  month: AggregateIdentities["caseLawSitemapMonth"];
}): Promise<boolean> =>
  (
    await withAggregateLock({
      aggregate: "caseLawSitemapMonth",
      id: month,
      wait: "nowait",
      tx,
    })
  ).status === "locked";

/** Lock and read the singleton sitemap discovery cursor in its short transaction. */
export const lockCaseLawSitemapRefreshCursor = async (tx: ExecuteTransaction) =>
  executedRows(
    await tx.execute(sql`
      SELECT last_country, last_year, last_month
      FROM case_law_sitemap_refresh_cursor
      WHERE slot = 0
      FOR UPDATE
    `),
  );

/**
 * Reopen drains pass over a queue row another step holds.
 */
export const caseLawCitationReopenClaimLock = () => sql`FOR UPDATE SKIP LOCKED`;

/**
 * Lock and read a claimed citation host reopen row's cursor in the page
 * transaction; no row when the host was drained or dropped meanwhile.
 */
export const lockCaseLawCitationHostReopen = async ({
  tx,
  id,
}: {
  tx: ExecuteTransaction;
  /** The queue row's bigint identity as text. */
  id: string;
}) =>
  executedRows(
    await tx.execute(sql`
      SELECT cursor_citation_id::text AS cursor
      FROM case_law_citation_host_reopens
      WHERE id = ${id}::bigint
      FOR UPDATE
    `),
  ).at(0);

/**
 * The case-law corpus write locks, in the one order every transaction takes
 * them: the object-store addresses of a staged upload (`corpusAddress` keys),
 * the citation graph gate, case-law source rows, decision rows, then upload
 * reservations. A source row counts as held whoever took it and at any
 * strength: a lease fence, a proceeding fence, a projection's share lock or a
 * deferred document's ownership (`lockCaseLawSourceOwnership`).
 *
 * A stage reserves under its addresses before the graph, so it never holds
 * the graph while it waits for a cleanup deleting those addresses, and under
 * the graph before it reads which decisions have rows, so a row insert in
 * flight (every one runs admitted to the graph) is committed before it looks.
 * Cleanup takes the addresses before the decision rows it checks. A graph
 * writer holding the gate locks its source next, so a transaction that held
 * the source while it waited for the gate would wait on it in a cycle; a
 * runner that fences its source takes the gate first (`fenceTransactions`).
 *
 * The owners of the first four record them per transaction and refuse to
 * wait for one after a later one (`enterCaseLawCorpusLockStep`), or for
 * another address once they hold one: a transaction names all of them in one
 * call, which sorts them. Asking for the gate in a mode it is already held
 * in or for addresses already held, or taking a lock without waiting, is no
 * wait. A savepoint is its own transaction object here, so a lock its parent
 * holds is not seen from it.
 *
 * Reservations are written only by their owner module, each after its
 * decision rows, with one exception: a new row's insert takes its
 * decision's staged reservations first (its claim, which never waits, then
 * a release of any other still active), so no row commits beside an active
 * staged reservation. Both match only a decision with no committed row,
 * which no holder of decision rows can be waiting to change.
 */
const CASE_LAW_CORPUS_LOCK_ORDER = [
  "corpusAddress",
  "citationGraph",
  "sourceOwnership",
  "decisionRows",
  "uploadIntents",
] as const;

type CaseLawCorpusLockStep = (typeof CASE_LAW_CORPUS_LOCK_ORDER)[number];

type CaseLawCorpusLockState = {
  steps: Set<CaseLawCorpusLockStep>;
  /** The addresses held, as their keys were asked for. */
  addresses: Set<string>;
  /** The strongest mode the gate is held in, if it is. */
  graphMode: "shared" | "exclusive" | null;
};

const caseLawCorpusLockStates = new WeakMap<object, CaseLawCorpusLockState>();

type CaseLawCorpusLockRequest =
  | { step: Exclude<CaseLawCorpusLockStep, "corpusAddress" | "citationGraph"> }
  | { step: "corpusAddress"; keys: readonly string[] }
  | { step: "citationGraph"; mode: "shared" | "exclusive" };

const caseLawCorpusLockState = (tx: object): CaseLawCorpusLockState => {
  const state = caseLawCorpusLockStates.get(tx) ?? {
    steps: new Set(),
    addresses: new Set(),
    graphMode: null,
  };
  caseLawCorpusLockStates.set(tx, state);
  return state;
};

/** Refuse a request that would wait for a step ranked before a held one. */
const checkCaseLawCorpusLockStep = (
  tx: object,
  request: CaseLawCorpusLockRequest,
): void => {
  const state = caseLawCorpusLockState(tx);
  const { step } = request;
  // The gate is one lock: asking again in a mode it is held in is no wait,
  // but upgrading shared to exclusive waits for every other holder. The
  // other steps lock sets of keys or rows, so another call may wait, unless
  // every address it names is held.
  const reentry =
    (request.step === "citationGraph" &&
      (state.graphMode === "exclusive" ||
        (state.graphMode === "shared" && request.mode === "shared"))) ||
    (request.step === "corpusAddress" &&
      request.keys.every((key) => state.addresses.has(key)));
  if (reentry) {
    return;
  }
  const rank = CASE_LAW_CORPUS_LOCK_ORDER.indexOf(step);
  const sourceHeld = caseLawSourceLockState(tx).sources.size > 0;
  const later = CASE_LAW_CORPUS_LOCK_ORDER.find(
    (heldStep, heldRank) =>
      heldRank > rank &&
      (state.steps.has(heldStep) ||
        (heldStep === "sourceOwnership" && sourceHeld)),
  );
  if (later !== undefined) {
    panic(`Take the ${step} lock before the ${later} lock`);
  }
  // One call sorts its addresses; two calls wait in their callers' order.
  if (request.step === "corpusAddress" && state.addresses.size > 0) {
    panic("Take every corpusAddress lock of a transaction in one call");
  }
};

/** Record a step as held, for the requests after it. */
const recordCaseLawCorpusLockStep = (
  tx: object,
  request: CaseLawCorpusLockRequest,
): void => {
  const state = caseLawCorpusLockState(tx);
  state.steps.add(request.step);
  if (request.step === "corpusAddress") {
    for (const key of request.keys) {
      state.addresses.add(key);
    }
  }
  if (request.step === "citationGraph" && state.graphMode !== "exclusive") {
    state.graphMode = request.mode;
  }
};

const enterCaseLawCorpusLockStep = (
  tx: object,
  request: CaseLawCorpusLockRequest,
  wait: "block" | "nowait",
): void => {
  if (wait === "block") {
    checkCaseLawCorpusLockStep(tx, request);
  }
  recordCaseLawCorpusLockStep(tx, request);
};

const decisionRowsByIdSql = (
  decisionIds: readonly SafeId<"caseLawDecision">[],
): SQL => sql`
  SELECT id FROM case_law_decisions
  WHERE id IN (${sql.join(
    decisionIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;

/** Alias triggers update decisions before projection reconciliation reads their sources. */
export const lockCaseLawAliasSources = async (
  tx: ExecuteTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
) => {
  enterCaseLawCorpusLockStep(tx, { step: "sourceOwnership" }, "block");
  const rows = executedRows(
    await tx.execute(sql`
      SELECT source.id FROM case_law_sources source
      WHERE source.id IN (
        SELECT source_id FROM case_law_decisions
        WHERE id = ANY(string_to_array(${decisionIds.join(",")}, ',')::uuid[])
      )
      ORDER BY source.id FOR SHARE OF source
    `),
  );
  recordCaseLawSourceLocks(
    tx,
    rows.map((row) =>
      brandPersistedCaseLawSourceId(v.parse(lockedDecisionRowSchema, row).id),
    ),
    "share",
  );
};

const DECISION_ROW_LOCK = {
  update: sql`ORDER BY id FOR UPDATE`,
  "no key update": sql`ORDER BY id FOR NO KEY UPDATE`,
  share: sql`ORDER BY id FOR SHARE`,
} as const;

/** Lock decision rows in stable order before reading mutation preconditions. */
export const lockCaseLawDecisionRows = async ({
  tx,
  decisionIds,
  strength = "update",
}: {
  tx: ExecuteTransaction;
  decisionIds: readonly SafeId<"caseLawDecision">[];
  /**
   * `no key update` where the rows stay: others may still insert rows that
   * reference them. A precedent citation to one waits all the same, since the
   * statistics trigger takes the cited row, so a caller that locks several
   * without the citation graph can close a circle with a graph writer, and
   * takes `lockFreeCaseLawDecisionRows` instead. `share` for a caller that
   * only keeps what it reads from changing.
   */
  strength?: keyof typeof DECISION_ROW_LOCK;
}): Promise<void> => {
  if (decisionIds.length === 0) {
    return;
  }
  enterCaseLawCorpusLockStep(tx, { step: "decisionRows" }, "block");
  await tx.execute(
    sql`${decisionRowsByIdSql(decisionIds)} ${DECISION_ROW_LOCK[strength]}`,
  );
  // A removal source asked for after this would invert the source order.
  caseLawSourceLockState(tx).decisionRowsHeld = true;
};

/**
 * Lock, in id order, the decisions no other transaction holds, and answer
 * which. It never waits, so a transaction that locks many decisions outside
 * the citation graph cannot close a circle over decision rows with a graph
 * writer, which may hold some of them and still need a lower one its
 * citations move to. Rows that triggers on the decisions write are not
 * covered: `case_law_ranking_signal_changes` is still taken with a wait.
 */
export const lockFreeCaseLawDecisionRows = async ({
  tx,
  decisionIds,
}: {
  tx: ExecuteTransaction;
  decisionIds: readonly SafeId<"caseLawDecision">[];
}): Promise<ReadonlySet<string>> => {
  if (decisionIds.length === 0) {
    return new Set();
  }
  enterCaseLawCorpusLockStep(tx, { step: "decisionRows" }, "nowait");
  const rows = executedRows(
    await tx.execute(sql`
      SELECT id::text AS id FROM case_law_decisions
      WHERE id = ANY(string_to_array(${decisionIds.join(",")}, ',')::uuid[])
      ORDER BY case_law_decisions.id
      FOR NO KEY UPDATE SKIP LOCKED
    `),
  );
  caseLawSourceLockState(tx).decisionRowsHeld = true;
  return new Set(rows.map((row) => v.parse(lockedDecisionRowSchema, row).id));
};

/**
 * Lock what a walk over decisions in id order writes of its page, without
 * waiting (`lockFreeCaseLawDecisionRows`), and answer the page up to the first
 * of those rows another transaction holds. The walk moves its cursor over the
 * answer alone, so its next page begins at the held row and none is passed
 * over. A page whose first row is held is `held`: the walk made no progress,
 * and its caller bounds how long it looks again.
 */
export const lockCaseLawDecisionWalkPage = async <
  TRow extends { id: SafeId<"caseLawDecision"> },
>({
  tx,
  page,
  writes,
}: {
  tx: ExecuteTransaction;
  /** In id order. */
  page: readonly TRow[];
  /** Whether the walk writes this row, or only reads past it. */
  writes: (row: TRow) => boolean;
}): Promise<{ type: "held" } | { type: "walked"; rows: TRow[] }> => {
  const free = await lockFreeCaseLawDecisionRows({
    tx,
    decisionIds: page.filter(writes).map(({ id }) => id),
  });
  const held = page.findIndex((row) => writes(row) && !free.has(row.id));
  return held === 0
    ? { type: "held" }
    : {
        type: "walked",
        rows: page.slice(0, held === -1 ? page.length : held),
      };
};

/**
 * Lock decisions about to be removed together with every decision their
 * removal goes on to lock: their other versions, which their citations may
 * move to, the decisions that cite any of these, and every version of the
 * ones any of these cite, whose authority is counted again. Taken in one
 * statement, in id order, under the citation graph, which keeps the set as
 * read.
 *
 * A write that changes what the citation statistics count a decision by (its
 * publication, country, date or source) takes the same rows first: the
 * statistics trigger takes the neighbours' stripes while it holds the
 * decision's own row, and deciding their citations again then locks the
 * neighbours' rows. The neighbours are locked `FOR NO KEY UPDATE`, so a row
 * that references one can still be inserted. `writeDecisionResolution`
 * refuses such a write without it (`holdsDecisionNeighbourRows`).
 */
export const lockCaseLawDecisionRowsForRemoval = async ({
  tx,
  decisionIds,
}: {
  tx: ExecuteTransaction;
  decisionIds: readonly SafeId<"caseLawDecision">[];
}): Promise<void> => {
  if (decisionIds.length === 0) {
    return;
  }
  enterCaseLawCorpusLockStep(tx, { step: "decisionRows" }, "block");
  await tx.execute(sql`
    WITH removed AS MATERIALIZED (
      SELECT unnest(string_to_array(${decisionIds.join(",")}, ',')::uuid[]) AS id
    ),
    versions AS MATERIALIZED (
      SELECT id FROM removed
      UNION
      SELECT version.id
        FROM removed
        JOIN case_law_decisions decision ON decision.id = removed.id
        JOIN case_law_decisions version
          ON version.language_group_key = decision.language_group_key
         AND version.language_group_key IS NOT NULL
    ),
    cited AS MATERIALIZED (
      SELECT DISTINCT outgoing.cited_decision_id AS id
        FROM versions
        JOIN case_law_citations outgoing
          ON outgoing.citing_decision_id = versions.id
       WHERE outgoing.cited_decision_id IS NOT NULL
    ),
    touched AS MATERIALIZED (
      SELECT id FROM versions
      UNION
      SELECT incoming.citing_decision_id
        FROM versions
        JOIN case_law_citations incoming
          ON incoming.cited_decision_id = versions.id
         AND incoming.cited_decision_id IS NOT NULL
      UNION
      SELECT id FROM cited
      UNION
      SELECT version.id
        FROM cited
        JOIN case_law_decisions decision ON decision.id = cited.id
        JOIN case_law_decisions version
          ON version.language_group_key = decision.language_group_key
         AND version.language_group_key IS NOT NULL
    ),
    ordered AS MATERIALIZED (
      SELECT touched.id,
             touched.id IN (SELECT removed.id FROM removed) AS is_removed
        FROM touched
       ORDER BY touched.id
    )
    -- One row at a time in id order, each in its own mode: locking the
    -- removed ones again in the stronger mode would wait with the rest held.
    SELECT removed_row.id AS removed_id, neighbour_row.id AS neighbour_id
      FROM ordered
      LEFT JOIN LATERAL (
        SELECT decision.id FROM case_law_decisions decision
         WHERE decision.id = ordered.id AND ordered.is_removed
         LIMIT 1
           FOR UPDATE
      ) removed_row ON true
      LEFT JOIN LATERAL (
        SELECT decision.id FROM case_law_decisions decision
         WHERE decision.id = ordered.id AND NOT ordered.is_removed
         LIMIT 1
           FOR NO KEY UPDATE
      ) neighbour_row ON true
  `);
  caseLawSourceLockState(tx).decisionRowsHeld = true;
  const held = decisionsHeldWithNeighbours.get(tx) ?? new Set();
  decisionsHeldWithNeighbours.set(tx, held);
  for (const id of decisionIds) {
    held.add(id);
  }
};

const decisionsHeldWithNeighbours = new WeakMap<
  object,
  Set<SafeId<"caseLawDecision">>
>();

/** Match the search builder's parent upsert or delete before draining preview pages. */
export const lockCaseLawSearchDocument = async (
  tx: ExecuteTransaction,
  decisionId: SafeId<"caseLawDecision">,
) => {
  await tx.execute(sql`
    SELECT decision_id FROM case_law_search_documents
    WHERE decision_id = ${decisionId} FOR UPDATE
  `);
};

/** Whether `lockCaseLawDecisionRowsForRemoval` took this decision on `tx`. */
export const holdsDecisionNeighbourRows = (
  tx: object,
  decisionId: SafeId<"caseLawDecision">,
): boolean => decisionsHeldWithNeighbours.get(tx)?.has(decisionId) === true;

/** Hold both row types stable from the catalog check through restore. */
export const lockCaseLawOutgoingFormat = async (tx: ExecuteTransaction) => {
  await tx.execute(
    sql`LOCK TABLE case_law_citations, case_law_decision_reviews IN ACCESS SHARE MODE`,
  );
};

export const caseLawPolarityRuleLock = () =>
  sql`ORDER BY r.id FOR NO KEY UPDATE`;

/**
 * Lock the citation a pass is about to label, then the polarity rule its label
 * names.
 *
 * The share lock on a rule makes its retirement wait for this transaction's
 * commit, so the sweep that follows the retirement sees the label. The write
 * must still check the rule, in a statement after this one: a retirement that
 * committed first is only visible there.
 *
 * The citation comes first because ingestion removes a decision's citations
 * before it updates the rules of the new ones; the other order could
 * deadlock with it.
 */
export const lockCaseLawPolarityWrite = async ({
  tx,
  citationId,
  ruleId,
}: {
  tx: ExecuteTransaction;
  citationId: SafeId<"caseLawCitation">;
  ruleId: SafeId<"caseLawPolarityRule">;
}): Promise<void> => {
  await tx.execute(sql`
    SELECT id FROM case_law_citations
    WHERE id = ${citationId}::uuid
    FOR NO KEY UPDATE
  `);
  await tx.execute(sql`
    SELECT id FROM case_law_polarity_rules
    WHERE id = ${ruleId}::uuid
    FOR SHARE
  `);
};

const unredactedDecisionIdsSql = (decisionIds: readonly string[]): SQL => sql`
  SELECT id::text AS id FROM case_law_decisions
  WHERE redacted_at IS NULL
    AND id IN (${sql.join(
      decisionIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`;

/**
 * Hold these decisions against redaction, FOR SHARE in id order until the
 * caller commits, and return the unredacted ones. A redaction updates the
 * decision row, so it either waits for the caller's write and then erases
 * what it stored, or commits first and the decision is not returned.
 */
export const shareUnredactedCaseLawDecisionRows = async ({
  tx,
  decisionIds,
}: {
  tx: ExecuteTransaction;
  decisionIds: readonly string[];
}): Promise<Set<string>> => {
  if (decisionIds.length === 0) {
    return new Set();
  }
  enterCaseLawCorpusLockStep(tx, { step: "decisionRows" }, "block");
  const rows = executedRows(
    // Sorted by the column, not by its text alias, whose order is the
    // collation's.
    await tx.execute(
      sql`${unredactedDecisionIdsSql(decisionIds)} ORDER BY case_law_decisions.id FOR SHARE`,
    ),
  );
  caseLawSourceLockState(tx).decisionRowsHeld = true;
  return new Set(rows.map((row) => v.parse(lockedDecisionRowSchema, row).id));
};

/** Hold a decision against redaction while its raw sweep checks ownership. */
export const shareCaseLawDecisionRawPointers = async ({
  tx,
  decisions,
  decisionId,
}: {
  tx: Pick<Transaction, "select">;
  decisions: typeof caseLawDecisions;
  decisionId: SafeId<"caseLawDecision">;
}) => {
  enterCaseLawCorpusLockStep(tx, { step: "decisionRows" }, "block");
  const rows = await tx
    .select({
      raw: decisions.sourceRawS3Key,
      parsedRaw: decisions.parsedSourceRawS3Key,
    })
    .from(decisions)
    .where(eq(decisions.id, decisionId))
    .limit(1)
    .for("share");
  caseLawSourceLockState(tx).decisionRowsHeld = true;
  return rows.at(0);
};

/**
 * Lock staged upload reservations for the inserts that claim them, those
 * still active and naming exactly their claim's decision and addresses. The
 * cleanup worker claims with `SKIP LOCKED`, so it cannot reclaim a pack
 * before those inserts commit. Left out: a reservation that already lapsed
 * to cleanup, or that cleanup holds to lapse it now. One statement for any
 * number of claims, and it never waits: this is the reservation lock taken
 * before decision rows (`CASE_LAW_CORPUS_LOCK_ORDER`).
 */
export const lockActiveCaseLawCorpusUploadIntents = async ({
  tx,
  intents,
  claims,
}: {
  tx: Pick<Transaction, "select">;
  /** The reservation table, passed in like the other case-law tables locked here. */
  intents: typeof caseLawCorpusUploadIntents;
  claims: readonly {
    intentId: SafeId<"caseLawCorpusUploadIntent">;
    decisionId: SafeId<"caseLawDecision">;
    keys: { textKey: string; sectionsKey: string; astKey: string };
  }[];
}): Promise<ReadonlySet<SafeId<"caseLawCorpusUploadIntent">>> => {
  if (claims.length === 0) {
    return new Set();
  }
  const byIntent = new Map(claims.map((claim) => [claim.intentId, claim]));
  if (byIntent.size !== claims.length) {
    panic("Two staged claims name one reservation");
  }
  const locked = await tx
    .select({
      id: intents.id,
      decisionId: intents.decisionId,
      textKey: intents.textS3Key,
      sectionsKey: intents.normalizedS3Key,
      astKey: intents.astS3Key,
    })
    .from(intents)
    .where(
      and(
        inArray(intents.id, [...byIntent.keys()]),
        eq(intents.status, CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE),
      ),
    )
    .for("update", { skipLocked: true })
    // SAFETY: the primary key matches at most one row per claim.
    .limit(byIntent.size);
  // A reservation's decision and addresses never change after the stage
  // wrote them, and its id is never reused: one that differs from its claim
  // is a claim built wrong. Refused, which rolls back every lock taken here.
  for (const row of locked) {
    const claim = byIntent.get(row.id);
    if (
      claim === undefined ||
      row.decisionId !== claim.decisionId ||
      row.textKey !== claim.keys.textKey ||
      row.sectionsKey !== claim.keys.sectionsKey ||
      row.astKey !== claim.keys.astKey
    ) {
      panic("A staged claim names other addresses than its reservation");
    }
  }
  return new Set(locked.map(({ id }) => id));
};

/**
 * Lock the active upload reservations of these decisions, for the writer
 * that decides which of them it may take over. It waits for a claim or a
 * cleanup that holds one, in id order.
 */
export const lockCaseLawCorpusUploadReservationsOf = async ({
  tx,
  intents,
  decisionIds,
}: {
  tx: Pick<Transaction, "select">;
  intents: typeof caseLawCorpusUploadIntents;
  decisionIds: readonly SafeId<"caseLawDecision">[];
}) =>
  decisionIds.length === 0
    ? []
    : await tx
        .select({
          id: intents.id,
          decisionId: intents.decisionId,
          textKey: intents.textS3Key,
          sectionsKey: intents.normalizedS3Key,
          astKey: intents.astS3Key,
          reservedFor: intents.reservedFor,
          leaseRemainingMs: corpusUploadLeaseRemainingMs(
            intents.leaseExpiresAt,
          ),
        })
        .from(intents)
        .where(
          and(
            inArray(intents.decisionId, decisionIds),
            eq(intents.status, CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE),
          ),
        )
        .orderBy(asc(intents.id))
        .for("update")
        // SAFETY: a partial unique index admits one active reservation each.
        .limit(decisionIds.length);

/**
 * Lock the upload reservations `where` selects in id order, the order
 * `lockCaseLawCorpusUploadReservationsOf` waits in, before a statement that
 * writes several of them. Returns their ids; a row that no longer matches
 * once its holder committed is left out.
 */
export const lockCaseLawCorpusUploadIntentRows = async ({
  tx,
  intents,
  where,
  atMost,
}: {
  tx: Pick<Transaction, "select">;
  intents: typeof caseLawCorpusUploadIntents;
  where: SQL | undefined;
  /** How many rows `where` can match: one per id it names. */
  atMost: number;
}): Promise<SafeId<"caseLawCorpusUploadIntent">[]> =>
  (
    await tx
      .select({ id: intents.id })
      .from(intents)
      .where(where ?? panic("Reservations are locked by a condition"))
      .orderBy(asc(intents.id))
      .for("update")
      .limit(atMost)
  ).map(({ id }) => id);

/**
 * Claim reservations due for cleanup, the longest overdue first: cleanup work
 * whose time has come and active leases that have run out. One another worker
 * or a writer holds is passed over, so replicas share the work.
 */
export const claimCaseLawCorpusUploadIntentCleanups = async ({
  tx,
  intents,
  limit,
}: {
  tx: Pick<Transaction, "select">;
  intents: typeof caseLawCorpusUploadIntents;
  limit: number;
}) =>
  await tx
    .select({
      id: intents.id,
      decisionId: intents.decisionId,
      textKey: intents.textS3Key,
      sectionsKey: intents.normalizedS3Key,
      astKey: intents.astS3Key,
      packKey: intents.packKey,
      cleanupAttemptCount: intents.cleanupAttemptCount,
    })
    .from(intents)
    .where(
      or(
        and(
          eq(intents.status, CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP),
          corpusUploadTimeHasCome(intents.nextCleanupAt),
        ),
        and(
          eq(intents.status, CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE),
          corpusUploadTimeHasCome(intents.leaseExpiresAt),
        ),
      ),
    )
    .orderBy(
      asc(sql`COALESCE(${intents.nextCleanupAt}, ${intents.leaseExpiresAt})`),
      asc(intents.id),
    )
    .limit(limit)
    .for("update", { skipLocked: true });

/**
 * Read a source's redistribution policy under a share lock on its row, so a
 * policy change waits for the write that read it to commit.
 */
export const shareCaseLawSourcePolicy = async ({
  tx,
  sourceId,
}: {
  tx: Pick<Transaction, "select">;
  sourceId: SafeId<"caseLawSource">;
}) => {
  const policy = (
    await tx
      .select({ descriptor: caseLawSources.descriptor })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
      .for("share")
      .limit(1)
  ).at(0);
  recordCaseLawSourceLocks(tx, policy === undefined ? [] : [sourceId], "share");
  return policy;
};

/**
 * Lock and read a source's attachments that still declare identifiers on the
 * given hosts, after the hosts' rows are locked.
 */
export const lockCaseLawHeldAttachmentDeclarations = async ({
  tx,
  attachments,
  declaring,
  limit,
}: {
  tx: Pick<Transaction, "select">;
  /** The attachment table, passed in like the other case-law tables locked here. */
  attachments: typeof caseLawHeldDecisionAttachments;
  declaring: SQL;
  /** The batch the caller selected, which bounds the locked rows. */
  limit: number;
}) =>
  await tx
    .select({
      sourceDocumentId: attachments.sourceDocumentId,
      hostDecisionId: attachments.hostDecisionId,
      declaredIdentifiers: attachments.declaredIdentifiers,
    })
    .from(attachments)
    .where(declaring)
    .orderBy(attachments.sourceDocumentId)
    .limit(limit)
    .for("update");

/** Lock the lifetime retry record before acquiring any observation tuple. */
export const lockCaseLawFailureEvidenceRetryBudget = async ({
  tx,
  records,
  key,
}: {
  tx: Pick<Transaction, "select">;
  records: typeof caseLawFailureEvidenceRetryRecords;
  key: SQL;
}) => (await tx.select().from(records).where(key).for("update").limit(1)).at(0);

/** Lock the exact retained observation so erasure and replacement serialize with its write. */
export const lockCaseLawFailureEvidenceClaim = async ({
  tx,
  evidence,
  claim,
}: {
  tx: Pick<Transaction, "select">;
  evidence: typeof caseLawIngestionFailureEvidence;
  claim: SQL;
}): Promise<boolean> => {
  const match = await tx
    .select({ order: evidence.observationOrder })
    .from(evidence)
    .where(claim)
    .for("update")
    .limit(1);
  return match.length !== 0;
};
/** Lock the source's decision before completion reads its stored payload. */
export const lockCaseLawCompletionDecision = async ({
  tx,
  decisions,
  decisionId,
  sourceId,
}: {
  tx: Pick<Transaction, "select">;
  decisions: typeof caseLawDecisions;
  decisionId: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
}) =>
  (
    await tx
      .select()
      .from(decisions)
      .where(
        and(eq(decisions.id, decisionId), eq(decisions.sourceId, sourceId)),
      )
      .for("update")
      .limit(1)
  ).at(0);

type CaseLawDecisionSnapshotOptions = {
  tx: Pick<Transaction, "select">;
  /** The base table, passed in so this owner names no case-law relation itself. */
  decisions: typeof caseLawDecisions;
  decisionId: SafeId<"caseLawDecision">;
  /** The storage slice supplies its document-presence policy without a dependency cycle. */
  holdsDocument: SQL<boolean>;
};

/** Lock and read a decision's pre-refresh identity and payload state together. */
export const lockCaseLawDecisionSnapshot = async ({
  tx,
  decisions,
  decisionId,
  holdsDocument,
}: CaseLawDecisionSnapshotOptions) =>
  await tx
    .select({
      citationKey: decisions.citationKey,
      country: decisions.country,
      court: decisions.court,
      courtId: decisions.courtId,
      storedCaseNumber: decisions.caseNumber,
      ecli: decisions.ecli,
      docketFamilyKey: decisions.docketFamilyKey,
      language: decisions.language,
      decisionDate: decisions.decisionDate,
      holdsDocument,
      metadata: decisions.metadata,
      textWithdrawnAt: decisions.textWithdrawnAt,
      textS3Key: decisions.textS3Key,
      normalizedS3Key: decisions.normalizedS3Key,
      astS3Key: decisions.astS3Key,
    })
    .from(decisions)
    .where(eq(decisions.id, decisionId))
    .for("update")
    .limit(1);
/** Lock the exact retry item before recording its next attempt. */
export const lockCaseLawReconciliationItem = async ({
  tx,
  items,
  sourceId,
  identityKey,
  currentHashPrefix,
}: {
  tx: Pick<Transaction, "select">;
  items: typeof caseLawReconciliationItems;
  sourceId: SafeId<"caseLawSource">;
  identityKey: string;
  currentHashPrefix: string | null;
}) =>
  (
    await tx
      .select({
        attempts: items.attempts,
        status: items.status,
        slice: items.slice,
        revivalCount: items.revivalCount,
        lastError: items.lastError,
        waitingOnPartHold: items.waitingOnPartHold,
        parserBrakeReason: items.parserBrakeReason,
        parserBrakeAttempts: items.parserBrakeAttempts,
        parserBrakeVersion: items.parserBrakeVersion,
        parserBrakeSha256: items.parserBrakeSha256,
        payload: sql<unknown>`CASE WHEN ${items.payloadHash} IS NULL OR NOT starts_with(${items.payloadHash}, ${currentHashPrefix}) THEN ${items.payload} ELSE NULL END`,
        payloadHash: items.payloadHash,
        listingObservedAt: items.listingObservedAt,
      })
      .from(items)
      .where(
        and(eq(items.sourceId, sourceId), eq(items.identityKey, identityKey)),
      )
      .for("update")
      .limit(1)
  ).at(0);

/** Lock one source's tracked listing revisions before comparing or reviving them. */
export const lockCaseLawReconciliationListings = async ({
  tx,
  items,
  sourceId,
  incoming,
  eligibleErrors,
  currentHashPrefix,
}: {
  tx: Pick<Transaction, "select">;
  items: typeof caseLawReconciliationItems;
  sourceId: SafeId<"caseLawSource">;
  incoming: readonly { identityKey: string; payload: unknown }[];
  eligibleErrors?: readonly string[];
  currentHashPrefix: string | null;
}) =>
  await tx
    .select({
      id: items.id,
      identityKey: items.identityKey,
      slice: items.slice,
      status: items.status,
      attempts: items.attempts,
      listingObservedAt: items.listingObservedAt,
      lastError: items.lastError,
      revivalCount: items.revivalCount,
      payloadHash: items.payloadHash,
      rawPayloadChanged: sql<boolean>`${items.payload} IS DISTINCT FROM incoming.payload`,
      payload: sql<unknown>`CASE WHEN ${items.payloadHash} IS NULL OR NOT starts_with(${items.payloadHash}, ${currentHashPrefix}) THEN ${items.payload} ELSE NULL END`,
    })
    .from(items)
    .innerJoin(
      sql`jsonb_to_recordset(${JSON.stringify(incoming)}::text::jsonb) AS incoming("identityKey" text, payload jsonb)`,
      sql`${items.identityKey} = incoming."identityKey"`,
    )
    .where(
      and(
        eq(items.sourceId, sourceId),
        eligibleErrors === undefined
          ? undefined
          : inArray(items.lastError, eligibleErrors),
        inArray(
          items.identityKey,
          incoming.map(({ identityKey }) => identityKey),
        ),
      ),
    )
    .for("update", { of: items })
    .limit(incoming.length);

/** Hold every summary endpoint in one ordered batch before checking revisions. */
export const lockLegislationVersionRows = async (
  tx: Transaction,
  documentIds: readonly SafeId<"legislationDocument">[],
): Promise<void> => {
  if (documentIds.length === 0) {
    return;
  }
  await tx
    .select({ id: legislationDocuments.id })
    .from(legislationDocuments)
    .where(inArray(legislationDocuments.id, documentIds))
    .orderBy(asc(legislationDocuments.id))
    .limit(documentIds.length)
    .for("update");
};

/**
 * Hold one act's corrections in one language, as the triggers on its versions
 * do, and its corrigenda as they stand. Take the source and the version rows
 * first.
 */
export const lockLegislationCorrections = async (
  tx: Transaction,
  {
    eli,
    language,
    sourceId,
  }: {
    eli: string;
    language: string;
    sourceId: SafeId<"legislationSource">;
  },
): Promise<void> => {
  await tx.execute(
    sql`SELECT public.lock_legislation_corrections(${sourceId}::uuid, ${eli}, ${language})`,
  );
  // In any order: whoever locks several holds the act's lock.
  await tx
    .select({ corrigendum: legislationCorrigenda.corrigendum })
    .from(legislationCorrigenda)
    .where(
      and(
        eq(legislationCorrigenda.sourceId, sourceId),
        eq(legislationCorrigenda.eli, eli),
        eq(legislationCorrigenda.language, language),
      ),
    )
    .for("update");
};

/**
 * Fence replay's shared source/day ledgers after the generation checkpoint
 * and before any reservation row, decision lock, or allowance read.
 */
export const lockCaseLawReplayDailyBudget = async (
  tx: ExecuteTransaction,
  { sourceId, utcDay }: { sourceId: SafeId<"caseLawSource">; utcDay: string },
): Promise<void> => {
  const identity = `case-law-replay-daily-budget:${sourceId}:${utcDay}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))`,
  );
};

/**
 * Serialize one member's two-factor refusal audit on one surface: two first
 * refusals in a window then cannot both find no recent entry and both log.
 * Other members and surfaces keep their own windows and never wait.
 */
/**
 * Account erasure takes the usage row of every library item the person used,
 * in key order, before it counts and erases their uses in a later statement:
 * the recount claims rows with SKIP LOCKED, so it counts none of the uses
 * being erased, and a use recorded meanwhile waits.
 */
export const lockLibraryUsageItemsUsedBy = async (
  tx: ExecuteTransaction,
  userId: SafeId<"user">,
): Promise<void> => {
  await tx.execute(sql`
    SELECT 1 FROM public.library_usage_items AS item
    WHERE EXISTS (
      SELECT 1 FROM public.library_usage_events AS used
      WHERE used.user_id = ${userId}
        AND used.organization_id = item.organization_id
        AND used.item_kind = item.item_kind
        AND used.item_id = item.item_id)
    ORDER BY item.organization_id, item.item_kind, item.item_id
    FOR UPDATE`);
};

export const lockOrganizationRefusalAudit = async (
  tx: ExecuteTransaction,
  {
    policy,
    organizationId,
    userId,
    surface,
  }: {
    policy: string;
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    surface: string;
  },
): Promise<void> => {
  const identity = `organization-refusal-audit:${policy}:${organizationId}:${userId}:${surface}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))`,
  );
};

/**
 * One write at a time for a task or signal of the Inbox, whoever sends it.
 * Take it before any row of the item: what a person did with it and when it
 * was passed on to them then have an order.
 */
export const lockInboxItem = async (
  tx: ExecuteTransaction,
  itemId: SafeId<"entity"> | SafeId<"signal">,
): Promise<void> => {
  const identity = `inbox-item:${itemId}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))`,
  );
};

/** Acquire one replay reservation after its checkpoint and before its decision. */
export const lockCaseLawReplayBatch = async ({
  tx,
  id,
  predicate,
}: {
  tx: Transaction;
  id: string;
  predicate: SQL | undefined;
}) =>
  (
    await tx
      .select()
      .from(caseLawReplayBatches)
      .where(and(eq(caseLawReplayBatches.id, id), predicate))
      .for("update")
      .limit(1)
  ).at(0);

type ReplayPendingBatchLockOptions = {
  tx: Transaction;
  sourceId: SafeId<"caseLawSource">;
  now: Date;
  cursor: string | null;
};

/** Select one due batch while retaining the checkpoint's deterministic order. */
export const lockCaseLawReplayPendingBatch = async (
  options: ReplayPendingBatchLockOptions,
) => (await buildCaseLawReplayPendingBatchQuery(options).for("update")).at(0);

/** The due batch {@link lockCaseLawReplayPendingBatch} locks, read unlocked. */
export const buildCaseLawReplayPendingBatchQuery = ({
  tx,
  sourceId,
  now,
  cursor,
}: ReplayPendingBatchLockOptions) =>
  tx
    .select()
    .from(caseLawReplayBatches)
    .where(
      and(
        eq(caseLawReplayBatches.sourceId, sourceId),
        inArray(caseLawReplayBatches.status, ["reserved", "retry-exhausted"]),
        or(
          isNull(caseLawReplayBatches.retryAt),
          lte(caseLawReplayBatches.retryAt, sql`${now}::timestamptz`),
        ),
      ),
    )
    .orderBy(() => [
      ...(cursor === null
        ? []
        : [
            sql`CASE WHEN ${caseLawReplayBatches.firstDecisionId} > ${cursor}::uuid THEN 0 ELSE 1 END`,
          ]),
      asc(caseLawReplayBatches.firstDecisionId),
      asc(caseLawReplayBatches.id),
    ])
    .limit(1);

type ReplayCompactionQueryOptions = { cutoff: Date; limit: number };
export const buildCaseLawReplayCompactionQuery = (
  tx: Transaction,
  { cutoff, limit }: ReplayCompactionQueryOptions,
) =>
  tx
    .select({
      id: caseLawReplayBatches.id,
    })
    .from(caseLawReplayBatches)
    .where(
      and(
        isNotNull(caseLawReplayBatches.supersededAt),
        lte(caseLawReplayBatches.supersededAt, sql`${cutoff}::timestamptz`),
      ),
    )
    .orderBy(
      asc(caseLawReplayBatches.supersededAt),
      asc(caseLawReplayBatches.id),
    )
    .limit(limit)
    .for("update");

/**
 * The citing decisions a reviewed-label run admits: the unredacted ones among
 * `decisionIds`. A write (`lock: true`) holds them against redaction
 * ({@link shareUnredactedCaseLawDecisionRows}). A plan writes nothing and may
 * run read-only, so it reads them without a lock.
 */
export const lockUnredactedCitingDecisions = async ({
  tx,
  decisionIds,
  lock,
}: {
  tx: ExecuteTransaction;
  decisionIds: readonly string[];
  lock: boolean;
}): Promise<Set<string>> => {
  if (lock) {
    return await shareUnredactedCaseLawDecisionRows({ tx, decisionIds });
  }
  if (decisionIds.length === 0) {
    return new Set();
  }
  const rows = executedRows(
    await tx.execute(unredactedDecisionIdsSql(decisionIds)),
  );
  return new Set(rows.map((row) => v.parse(lockedDecisionRowSchema, row).id));
};

/**
 * Lock one decision's citation statistics before reading or rebuilding them,
 * so a concurrent writer cannot create false drift. The row is taken as the
 * statistics' foreign keys take it, which none of the statistics triggers
 * waits for, and before the stripe: a writer that holds the row for update
 * takes the stripe next.
 */
export const lockDecisionCitationStats = async ({
  tx,
  decisionId,
}: DecisionCitationStatsLockOptions) => {
  enterCaseLawCorpusLockStep(tx, { step: "decisionRows" }, "block");
  await tx.execute(
    sql`SELECT id FROM case_law_decisions WHERE id = ${decisionId}::uuid LIMIT 1 FOR KEY SHARE`,
  );
  caseLawSourceLockState(tx).decisionRowsHeld = true;
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(19053, (hashtextextended('decision-citation-stats:' || ${decisionId}::text, 0) & 127)::integer)
  `);
};

type LockBillingCapArrangementsOptions<
  Usage extends Record<string, SQL<string>>,
> = {
  workspaceIds: readonly SafeId<"workspace">[];
  usageProjection: Usage;
};

/** Fence matter keys together before locking capped arrangements and their usage snapshot. */
export const lockBillingCapArrangements = async <
  Usage extends Record<string, SQL<string>>,
>(
  tx: Transaction,
  { workspaceIds, usageProjection }: LockBillingCapArrangementsOptions<Usage>,
) => {
  await withBillingMatterAdvisoryLocks(
    tx,
    sql`
    SELECT DISTINCT hashtext(workspace_id) AS lock_key
    FROM unnest(ARRAY[${sql.join(
      workspaceIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]) AS matters(workspace_id)
  `,
  );
  return await tx
    .select({
      arrangement: getColumns(billingArrangements),
      ...usageProjection,
    })
    .from(billingArrangements)
    .where(
      and(
        inArray(billingArrangements.workspaceId, workspaceIds),
        eq(billingArrangements.mode, "hourly"),
        or(
          isNotNull(billingArrangements.capAmount),
          isNotNull(billingArrangements.capMinutes),
        ),
        isNotNull(billingArrangements.alertThresholdBps),
      ),
    )
    .orderBy(asc(billingArrangements.workspaceId))
    .limit(workspaceIds.length)
    .for("update");
};

export const lockBillingArrangement = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
) => {
  // Same matter lock as timer/invoice guards; it also serializes first-row creation.
  await lockWorkspaceLifecycle(tx, workspaceId);
  const rows = await tx
    .select()
    .from(billingArrangements)
    .where(eq(billingArrangements.workspaceId, workspaceId))
    .limit(1)
    .for("update");
  return rows.at(0);
};

/** One statement, in key order, so holders of several matter locks cannot deadlock. */
export const lockWorkspaceLifecycles = async (
  tx: ExecuteTransaction,
  workspaceIds: readonly SafeId<"workspace">[],
): Promise<void> => {
  if (workspaceIds.length === 0) {
    return;
  }
  assertMatterKeysBeforeRows(tx, workspaceIds);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(keys.key) FROM (SELECT DISTINCT hashtext(matter_id::text) AS key FROM unnest(ARRAY[${sql.join(
      workspaceIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]) AS matter_id ORDER BY key) keys ORDER BY keys.key`,
  );
  retainMatterKeys(tx, workspaceIds);
};

/** Timer guards use the same advisory key order before any matter row lock. */
export const withInvoiceMatterLocks = async (
  tx: Transaction,
  workspaceIds: readonly SafeId<"workspace">[],
) => {
  const ids = [...new Set(workspaceIds)].toSorted();
  if (ids.length === 0) {
    panic("Invoice matter locks require at least one matter");
  }
  await lockWorkspaceLifecycles(tx, ids);
  await withAggregateParentBatch({
    tx,
    organizationIds: [],
    workspaceIds: ids,
    mode: "no key update",
  });
  for (const id of ids) {
    // db-await-in-loop: bounded invoice matter set, advisory locks already acquired together
    await lockBillingArrangement(tx, id);
  }
};

export type AcquiredInvoiceMatterLocks = {
  type: "acquired";
  invoiceId: SafeId<"invoice">;
  workspaceIds: ReadonlySet<SafeId<"workspace">>;
};
export type InvoiceMatterLocks =
  { type: "acquire" } | AcquiredInvoiceMatterLocks;

type LockInvoiceOptions = {
  invoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
  status: InvoiceStatus | readonly InvoiceStatus[];
  matterLocks: InvoiceMatterLocks;
};

/**
 * Locks the invoice row with `SELECT ... FOR UPDATE` and returns the columns
 * every mutation handler (update, transition, delete, add-entries,
 * remove-entries) needs to make its status-conditional decision. Callers
 * must re-check `status` (or the relevant precondition) inside the same
 * transaction before mutating, and repeat the identical status filter on the
 * mutating statement itself: the lock alone does not stop a concurrent
 * transaction from having already committed a status change before this one
 * started.
 *
 * Call this BEFORE any child-row writes (`time_entries`, `expenses`) inside
 * the transaction, never after. Every invoice mutation handler in this
 * module locks the invoice row first and mutates children second; a handler
 * that mutates children first and only touches the invoice row later (e.g.
 * via an `UPDATE invoices ...` at the end of the transaction) acquires its
 * locks in the opposite order and can deadlock against a concurrent
 * transaction that follows the invoice-first order.
 */
export const lockInvoiceInStatus = async (
  tx: Transaction,
  { invoiceId, workspaceId, status, matterLocks }: LockInvoiceOptions,
) => {
  const lineMattersRead = await readBounded(
    tx
      .selectDistinct({ workspaceId: invoiceLines.workspaceId })
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, invoiceId)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (lineMattersRead.type === "overflow") {
    return undefined;
  }
  const lineMatters = lineMattersRead.rows;
  const matterIds = [
    ...new Set([workspaceId, ...lineMatters.map((line) => line.workspaceId)]),
  ].toSorted();
  switch (matterLocks.type) {
    case "acquire":
      break;
    case "acquired":
      if (matterLocks.invoiceId !== invoiceId) {
        return panic("Invoice matter locks belong to another invoice");
      }
      if (matterIds.some((id) => !matterLocks.workspaceIds.has(id))) {
        return undefined;
      }
      break;
    default:
      matterLocks satisfies never;
      return panic("Unknown invoice matter lock scope");
  }
  await withInvoiceMatterLocks(tx, matterIds);
  const statusFilter =
    typeof status === "string"
      ? eq(invoices.status, status)
      : inArray(invoices.status, [...status]);

  const rows = await tx
    .select({
      id: invoices.id,
      workspaceId: invoices.workspaceId,
      status: invoices.status,
      documentType: invoices.documentType,
      billingMode: invoices.billingMode,
      buyerCountry: invoices.buyerCountry,
      buyerVatId: invoices.buyerVatId,
      flatFeeAmount: invoices.flatFeeAmount,
      originalInvoiceId: invoices.originalInvoiceId,
      correctsInvoiceId: invoices.correctsInvoiceId,
      paymentInstruction: invoices.paymentInstruction,
      finalizedAt: invoices.finalizedAt,
      currency: invoices.currency,
      language: invoices.language,
      vatAmount: invoices.vatAmount,
      dueDate: invoices.dueDate,
      invoiceDate: invoices.invoiceDate,
      invoiceNumber: invoices.invoiceNumber,
      notes: invoices.notes,
      reference: invoices.reference,
      sentAt: invoices.sentAt,
      sellerProfileId: invoices.sellerProfileId,
      settlementAccountId: invoices.settlementAccountId,
      issuedSellerVatPayer: invoices.issuedSellerVatPayer,
      taxableSupplyDate: invoices.taxableSupplyDate,
      totalAmount: invoices.totalAmount,
      updatedAt: invoices.updatedAt,
      vatExchangeRate: invoices.vatExchangeRate,
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.id, invoiceId),
        invoiceInMatter(invoices, workspaceId),
        statusFilter,
      ),
    )
    .limit(1)
    .for("update");

  const invoice = rows.at(0);
  if (invoice === undefined) {
    return undefined;
  }
  // A concurrent writer can add a participating matter while this acquisition
  // waits. The invoice row now fences new participation; refuse a stale
  // lock set before callers mutate or acquire missing matter locks out of order.
  const currentMattersRead = await readBounded(
    tx
      .selectDistinct({ workspaceId: invoiceLines.workspaceId })
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, invoiceId)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (currentMattersRead.type === "overflow") {
    return undefined;
  }
  const currentMatters = currentMattersRead.rows;
  const lockedMatterIds = new Set(matterIds);
  if (currentMatters.some((line) => !lockedMatterIds.has(line.workspaceId))) {
    return undefined;
  }
  return invoice;
};

type LockInvoiceSendDeliveryOptions = {
  invoiceId: SafeId<"invoice">;
  organizationId: SafeId<"organization">;
  sendId: SafeId<"invoiceSend">;
};

/** Lock the child only after its invoice and complete matter set are held. */
export const lockInvoiceSendDelivery = async (
  tx: Transaction,
  { invoiceId, organizationId, sendId }: LockInvoiceSendDeliveryOptions,
) => {
  const rows = await tx
    .select({
      deliveryStatus: invoiceSends.deliveryStatus,
      revokedAt: invoiceSends.revokedAt,
    })
    .from(invoiceSends)
    .where(
      and(
        eq(invoiceSends.id, sendId),
        eq(invoiceSends.invoiceId, invoiceId),
        eq(invoiceSends.organizationId, organizationId),
      ),
    )
    .limit(1)
    .for("update");
  return rows.at(0);
};

/** Caller holds the timer-owner and complete matter advisory set. */
export const lockBillingTimeEntrySources = async (
  tx: Pick<PgAsyncDatabase<PgQueryResultHKT>, "select">,
  condition: SQL | undefined,
) =>
  await readBounded(
    {
      limit: (cap) =>
        tx
          .select({ id: timeEntries.id })
          .from(timeEntries)
          .where(condition)
          .orderBy(asc(timeEntries.id))
          .limit(cap)
          .for("update"),
    },
    LIMITS.timeEntriesPerWorkspace,
  );

/** Caller holds timer-owner locks; all selected matter advisory keys are acquired together. */
export const withBillingMatterAdvisoryLocks = async (
  tx: ExecuteTransaction,
  keys: SQL,
) => {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(matter_locks.lock_key) FROM (${keys} ORDER BY lock_key) matter_locks ORDER BY matter_locks.lock_key`,
  );
  retainMatterKeys(tx, [QUERIED_MATTERS]);
};

type LockOriginalInvoiceOptions = {
  invoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
};
export const lockOriginalInvoice = async (
  tx: Transaction,
  { invoiceId, workspaceId }: LockOriginalInvoiceOptions,
) =>
  await tx
    .select({
      status: invoices.status,
      documentType: invoices.documentType,
      currency: invoices.currency,
      totalAmount: invoices.totalAmount,
      sentAt: invoices.sentAt,
    })
    .from(invoices)
    .where(
      and(eq(invoices.id, invoiceId), invoiceInMatter(invoices, workspaceId)),
    )
    .limit(1)
    .for("update");

type LockInvoiceCreditNotesOptions = {
  originalInvoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
};

/**
 * Locks and returns every credit note of an original, in id order. Issuing or
 * voiding a credit note locks the note and then its original, so a caller
 * that needs both calls this before `lockOriginalInvoice`.
 */
export const lockInvoiceCreditNotes = async (
  tx: Transaction,
  { originalInvoiceId, workspaceId }: LockInvoiceCreditNotesOptions,
) => {
  const read = await readBounded(
    {
      limit: (cap) =>
        tx
          .select({ id: invoices.id, status: invoices.status })
          .from(invoices)
          .where(
            and(
              eq(invoices.originalInvoiceId, originalInvoiceId),
              invoiceInMatter(invoices, workspaceId),
            ),
          )
          .orderBy(asc(invoices.id))
          .limit(cap)
          .for("update"),
    },
    LIMITS.invoicesPerWorkspace,
  );
  return read.type === "overflow"
    ? panic("An invoice has more credit notes than a matter holds invoices")
    : read.rows;
};

type LockDeductedAdvancesOptions = {
  advanceInvoiceIds: readonly SafeId<"invoice">[];
  workspaceId: SafeId<"workspace">;
};

/**
 * Locks the advances a final invoice deducts, in id order, after the caller
 * holds the final invoice's own lock, and returns the ids it locked. The
 * payment owner locks an advance's row before it reads the paid sum, so a
 * deduction and a payment void of one advance are serialized and each sees
 * the other's committed amounts. The caller reads what it checks about the
 * locked rows itself.
 */
export const lockDeductedAdvances = async (
  tx: Transaction,
  { advanceInvoiceIds, workspaceId }: LockDeductedAdvancesOptions,
) =>
  advanceInvoiceIds.length === 0
    ? []
    : await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            inArray(invoices.id, [...advanceInvoiceIds]),
            invoiceInMatter(invoices, workspaceId),
          ),
        )
        .orderBy(asc(invoices.id))
        .limit(advanceInvoiceIds.length)
        .for("update");

type StaleDataExportRunLockOptions = {
  tx: Transaction;
  exportId: SafeId<"dataExport">;
  organizationId: SafeId<"organization">;
  attempt: number;
  staleBefore: Date;
};

/** Recheck the heartbeat after the worker's competing row lock is released. */
export const lockStaleDataExportRun = async ({
  tx,
  exportId,
  organizationId,
  attempt,
  staleBefore,
}: StaleDataExportRunLockOptions) => {
  const [stale] = await tx
    .select({ id: organizationDataExports.id })
    .from(organizationDataExports)
    .where(
      and(
        eq(organizationDataExports.id, exportId),
        eq(organizationDataExports.organizationId, organizationId),
        eq(organizationDataExports.status, "running"),
        eq(organizationDataExports.attempt, attempt),
        sql<boolean>`${organizationDataExports.heartbeatAt} < ${staleBefore.toISOString()}::timestamptz`,
      ),
    )
    .limit(1)
    .for("update");
  return stale !== undefined;
};

type MemberAccessRowLockOptions = {
  purpose?: "actor" | "target";
  tx: Transaction;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  mode: "share" | "no key update" | "update";
};

declare const ORGANIZATION_REFERENCE_HELD: unique symbol;

/**
 * A transaction that holds its organization's row `FOR KEY SHARE` since it
 * opened (`holdOrganizationReference`).
 */
export type OrganizationReferenceTransaction<TTx extends object = Transaction> =
  TTx & {
    readonly [ORGANIZATION_REFERENCE_HELD]: true;
  };

const organizationReferenceTransactions = new WeakSet<object>();

const holdsOrganizationReference = <TTx extends object>(
  tx: TTx,
): tx is OrganizationReferenceTransaction<TTx> =>
  organizationReferenceTransactions.has(tx);

type HoldOrganizationReferenceOptions = {
  tx: object;
  organizationId: SafeId<"organization">;
  /** Run the statement that opens the transaction, with the lock as a column. */
  open: (lock: SQL) => Promise<unknown>;
};

/**
 * Hold an organization's row `FOR KEY SHARE` from the statement that opens a
 * background transaction. Every tenant row written later takes this same lock
 * to check its foreign key, and work on a whole organization
 * (`lockOrganizationRowWithLegalHoldFence`) takes the row `FOR UPDATE` before
 * any of its contacts. A transaction that locked a contact first would wait
 * for that work at its next insert while that work waits for the contact.
 * The statement runs as the connection owner: the application role reads the
 * organization but may not lock it.
 */
export const holdOrganizationReference = async ({
  tx,
  organizationId,
  open,
}: HoldOrganizationReferenceOptions): Promise<void> => {
  await open(
    sql`(SELECT ${organization.id} FROM ${organization} WHERE ${organization.id} = ${organizationId} FOR KEY SHARE)`,
  );
  organizationReferenceTransactions.add(tx);
};

export const organizationReferenceTransaction = <TTx extends object>(
  tx: TTx,
): OrganizationReferenceTransaction<TTx> =>
  holdsOrganizationReference(tx)
    ? tx
    : panic("The transaction opened without holding its organization");

type MonitoredContactsLockOptions = {
  tx: OrganizationReferenceTransaction;
  organizationId: SafeId<"organization">;
  /** Distinct, and bounded by the caller's batch. */
  contactIds: readonly SafeId<"contact">[];
};

/**
 * The contacts a monitoring batch screens, in ID order and before their marks.
 * Only a transaction that holds the organization may take them: the batch
 * then writes rows that reference it.
 */
export const lockMonitoredContacts = async ({
  tx,
  organizationId,
  contactIds,
}: MonitoredContactsLockOptions) =>
  await tx
    .select()
    .from(contacts)
    .where(
      and(
        eq(contacts.organizationId, organizationId),
        inArray(contacts.id, [...contactIds]),
      ),
    )
    .orderBy(asc(contacts.id))
    .limit(contactIds.length)
    .for("no key update");

const contactRowsSchema = v.array(v.object({ id: v.string() }));

type ContactsForSearchLockOptions = {
  /** Distinct, and bounded by the caller's batch. */
  contactIds: readonly SafeId<"contact">[];
  organizationId: SafeId<"organization">;
  /** Runs inside `withOwnerOrganizationScope` with `organizationId`. */
  tx: Pick<Transaction, "execute">;
};

/**
 * Keep the contacts of a batch while their search documents are written, in
 * the ID order a bulk deletion takes them. A deletion holds the contact before
 * its cascade reaches those documents, so a writer that starts here meets it
 * at the contact and never at a document. Answers the contacts that remain.
 */
export const lockContactsForSearchOnTx = async ({
  contactIds,
  organizationId,
  tx,
}: ContactsForSearchLockOptions): Promise<ReadonlySet<string>> => {
  const rows = v.parse(
    contactRowsSchema,
    executedRows(
      await tx.execute(sql`
        SELECT id FROM ${contacts}
        WHERE ${contacts.organizationId} = ${organizationId}
          AND ${inArray(contacts.id, [...contactIds])}
        ORDER BY ${contacts.id}
        FOR KEY SHARE
      `),
    ),
  );
  return new Set(rows.map(({ id }) => id));
};

type MatterCreationClientLockOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  contactId: SafeId<"contact">;
};

/**
 * Keep the selected client attached until matter creation commits.
 * `FOR KEY SHARE` blocks concurrent contact deletion (`FOR UPDATE`) without
 * conflicting with foreign-key `FOR KEY SHARE` locks taken by child inserts
 * (such as `sanctions_contact_screenings`).
 */
export const lockMatterCreationClient = async ({
  tx,
  organizationId,
  contactId,
}: MatterCreationClientLockOptions) =>
  (
    await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(
        and(
          eq(contacts.id, contactId),
          eq(contacts.organizationId, organizationId),
        ),
      )
      .for("key share")
      .limit(1)
  ).at(0) ?? null;

type MatterCreationMembersLockOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  userIds: readonly string[];
};

/** Organization removal takes the same membership rows in user ID order. */
export const lockMatterCreationMembers = async ({
  tx,
  organizationId,
  userIds,
}: MatterCreationMembersLockOptions) =>
  await tx
    .select({ userId: member.userId })
    .from(member)
    .where(
      and(
        eq(member.organizationId, organizationId),
        inArray(member.userId, [...userIds]),
      ),
    )
    .orderBy(member.userId)
    .limit(userIds.length)
    .for("update");

type HoldOrganizationMembersOptions = {
  tx: Transaction;
  organizationIds: readonly SafeId<"organization">[];
  userIds: readonly string[];
  /** Fail with a lock error instead of waiting for a membership being changed. */
  noWait?: boolean;
};

/**
 * Keep these memberships from ending until the transaction commits, without
 * blocking other writes that refer to them. Taken after the matter, before
 * its own memberships, in the order removal locks them.
 */
export const holdOrganizationMembers = async ({
  tx,
  organizationIds,
  userIds,
  noWait = false,
}: HoldOrganizationMembersOptions) =>
  await tx
    .select({ userId: member.userId })
    .from(member)
    .where(
      and(
        inArray(member.organizationId, [...organizationIds]),
        inArray(member.userId, [...userIds]),
      ),
    )
    .orderBy(member.userId, member.organizationId)
    .limit(userIds.length * organizationIds.length)
    .for("key share", noWait ? { noWait } : {});

/** Capture the value the next settings change will replace, including after a wait. */
export const lockChatThreadSettings = async (
  tx: Transaction,
  predicate: SQL,
) => {
  const locked = (
    await tx
      .select({
        id: chatThreads.id,
        userId: chatThreads.userId,
        titleSource: chatThreads.titleSource,
        webSearchEnabled: chatThreads.webSearchEnabled,
        chatModel: chatThreads.chatModel,
        chatReasoningEffort: chatThreads.chatReasoningEffort,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
        chatCloudApprovals: chatThreads.chatCloudApprovals,
        contextMatterIds: chatThreads.contextMatterIds,
        activeSkill: chatThreads.activeSkill,
        dataWorkspaceIds: chatThreads.dataWorkspaceIds,
        subjectDecisionId: chatThreads.subjectDecisionId,
        title: chatThreads.title,
      })
      .from(chatThreads)
      .where(predicate)
      .for("update")
  ).at(0);
  if (locked !== undefined) {
    // The predicate may name the chat by more than its id, so the row says it.
    assertChatRowBeforeMatterRows(tx, locked.id);
    lockHistory(tx).chatRows.add(locked.id);
  }
  return locked;
};

type RetainChatRowOptions = {
  /** What the locking statement returned: the row, or none. */
  rows: readonly unknown[];
  threadId: SafeId<"chatThread">;
  tx: Transaction;
};

const retainChatRow = ({
  rows,
  threadId,
  tx,
}: RetainChatRowOptions): boolean => {
  const locked = rows.length === 1;
  if (locked) {
    lockHistory(tx).chatRows.add(threadId);
  }
  return locked;
};

/**
 * Lock the chat thread every write of its turns and its queue serializes on:
 * acceptance, settlement, a stop and every queue change. False when the
 * caller cannot see the thread.
 */
export const lockChatThreadForTurnOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<boolean> => {
  assertChatRowBeforeMatterRows(tx, threadId);
  const rows = await tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId))
    .for("update");
  return retainChatRow({ rows, threadId, tx });
};

/**
 * Lock a turn that `executionId` still runs, for a write that goes with the
 * turn's end: the turn cannot end before the transaction does. False once it
 * ended or another execution runs it. A caller that also locks the thread
 * locks it first.
 */
export const lockRunningChatTurnOnTx = async ({
  executionId,
  turnId,
  tx,
}: {
  executionId: string;
  turnId: SafeId<"chatTurn">;
  tx: Transaction;
}): Promise<boolean> => {
  const running = await tx
    .select({ id: chatTurns.id })
    .from(chatTurns)
    .where(
      and(eq(chatTurns.id, turnId), eq(chatTurns.executionId, executionId)),
    )
    .for("update");
  return running.length === 1;
};

type LockChatThreadsOptions = {
  threadIds: readonly SafeId<"chatThread">[];
  tx: Transaction;
};

/**
 * Lock the chats a write to a matter also changes, in one order for every
 * caller. Call it before the matter's row (`assertChatRowBeforeMatterRows`).
 * A chat the caller cannot see is not locked; the caller's own read of it
 * decides what that means.
 */
export const lockChatThreadsBeforeMatterOnTx = async ({
  threadIds,
  tx,
}: LockChatThreadsOptions): Promise<void> => {
  const ids = [...new Set(threadIds)];
  if (ids.length === 0) {
    return;
  }
  for (const threadId of ids) {
    assertChatRowBeforeMatterRows(tx, threadId);
  }
  const locked = await tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(inArray(chatThreads.id, ids))
    .orderBy(asc(chatThreads.id))
    .limit(ids.length)
    .for("update");
  const { chatRows } = lockHistory(tx);
  for (const { id } of locked) {
    chatRows.add(id);
  }
};

type LockDocumentEditsOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityIds: readonly SafeId<"entity">[];
};

/**
 * Hold every edit of these documents as it is, so none stores more text until
 * the transaction ends. The caller locks the documents first, which keeps new
 * edits out. Rejects with lock-not-available when another transaction holds
 * one: nothing here waits, so no order can close a cycle.
 */
export const lockDocumentEditsNoWaitOnTx = async ({
  tx,
  workspaceId,
  entityIds,
}: LockDocumentEditsOptions): Promise<void> => {
  // SAFETY: both locks cover only the documents one transfer names, and an
  // edit left out by a cap could still store text the transfer would drop.
  await tx
    .select({ id: desktopEditSessions.id })
    .from(desktopEditSessions)
    .where(
      and(
        eq(desktopEditSessions.workspaceId, workspaceId),
        inArray(desktopEditSessions.entityId, entityIds),
      ),
    )
    // oxlint-disable-next-line require-query-limit/require-query-limit -- every edit of the named documents must be held; see SAFETY above
    .orderBy(asc(desktopEditSessions.id))
    .for("update", { noWait: true });
  await tx
    .select({ id: folioCollabRooms.id })
    .from(folioCollabRooms)
    .where(
      and(
        eq(folioCollabRooms.workspaceId, workspaceId),
        inArray(folioCollabRooms.entityId, entityIds),
      ),
    )
    // oxlint-disable-next-line require-query-limit/require-query-limit -- every edit of the named documents must be held; see SAFETY above
    .orderBy(asc(folioCollabRooms.id))
    .for("update", { noWait: true });
};

type LockChatThreadsNoWaitOptions = {
  /** The chats, by id or as a select of ids. */
  threadIds: readonly SafeId<"chatThread">[] | SQLWrapper;
  tx: Transaction;
};

/**
 * {@link lockChatThreadsBeforeMatterOnTx} for a transaction that refuses
 * rather than waits, with the subagent runs in the chats: a run records what
 * it read on its own row, without the chat's. Rejects with lock-not-available
 * when another transaction holds one. Nothing here waits, so neither the order
 * of the rows nor a matter the transaction already holds can close a cycle.
 */
export const lockChatThreadsNoWaitOnTx = async ({
  threadIds,
  tx,
}: LockChatThreadsNoWaitOptions): Promise<void> => {
  const locked = await tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(inArray(chatThreads.id, threadIds))
    .for("update", { noWait: true });
  if (locked.length === 0) {
    return;
  }
  await tx
    .select({ id: chatSubagentRuns.id })
    .from(chatSubagentRuns)
    .where(inArray(chatSubagentRuns.threadId, threadIds))
    .for("update", { noWait: true });
  const { chatRows } = lockHistory(tx);
  for (const { id } of locked) {
    chatRows.add(id);
  }
};

/**
 * Lock those of the chats no other transaction holds, and answer with them.
 * For a sweep: a chat in use is left for its next run, so the sweep neither
 * waits nor fails.
 */
export const lockIdleChatThreadsOnTx = async ({
  threadIds,
  tx,
}: LockChatThreadsOptions): Promise<SafeId<"chatThread">[]> => {
  const ids = [...new Set(threadIds)];
  for (const threadId of ids) {
    assertChatRowBeforeMatterRows(tx, threadId);
  }
  const locked = await tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(inArray(chatThreads.id, ids))
    .orderBy(asc(chatThreads.id))
    .limit(ids.length)
    .for("update", { skipLocked: true });
  const { chatRows } = lockHistory(tx);
  for (const { id } of locked) {
    chatRows.add(id);
  }
  return locked.map(({ id }) => id);
};

/** Whether this transaction locked the row of each of the chats. */
export const holdsChatThreadRows = (
  tx: object,
  threadIds: readonly SafeId<"chatThread">[],
): boolean => {
  const held = new Set<SafeId<"chatThread">>();
  for (
    let level = histories.get(tx);
    level !== undefined;
    level = level.parent
  ) {
    for (const id of level.chatRows) {
      held.add(id);
    }
  }
  return threadIds.every((id) => held.has(id));
};

/**
 * For a step of a caller's transaction that reads what a hold keeps of the
 * chat and then deletes: the caller holds the chat's row by then.
 */
export const requireChatThreadRow = (
  tx: object,
  threadId: SafeId<"chatThread">,
): void => {
  if (!holdsChatThreadRows(tx, [threadId])) {
    panic("Lock the chat's row before reading what a hold keeps of it");
  }
};

/**
 * Keep a chat while something in it is written: its search documents, or a
 * subagent run. A deletion holds the chat's row before it reads the legal
 * holds and before its cascade, and an edit that removes messages holds it
 * too, so a writer that starts here meets them at the row. `FOR KEY SHARE`
 * lets a plain update of the chat through. False when the chat is gone, or
 * the caller may no longer write it.
 */
export const lockChatThreadAgainstDeletionOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Pick<Transaction, "select">;
}): Promise<boolean> => {
  assertChatRowBeforeMatterRows(tx, threadId);
  const rows = await tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId))
    .for("key share");
  return rows.length === 1;
};

/**
 * Hold those of the connections that still exist until the transaction ends,
 * and answer with them. A removal that comes later waits, then takes what the
 * transaction stored for its connection. One that came first is waited for,
 * and its connection is not in the answer. Taken after a chat's row and its
 * placeholders.
 */
export const holdMcpUserConnectionsOnTx = async ({
  connectionIds,
  tx,
}: {
  connectionIds: readonly SafeId<"mcpUserConnection">[];
  tx: Pick<Transaction, "select">;
}): Promise<SafeId<"mcpUserConnection">[]> => {
  const held = await tx
    .select({ id: mcpUserConnections.id })
    .from(mcpUserConnections)
    .where(inArray(mcpUserConnections.id, connectionIds))
    .orderBy(asc(mcpUserConnections.id))
    .limit(connectionIds.length)
    .for("key share");
  return held.map(({ id }) => id);
};

/** Lock the member within the caller's lifecycle or access-hold sequence. */
export const lockMemberAccessRow = async ({
  purpose = "actor",
  tx,
  organizationId,
  userId,
  mode,
}: MemberAccessRowLockOptions) =>
  (
    await tx
      .select({ role: member.role, billingAccess: member.billingAccess })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
          purpose === "actor" ? accountAllowsAccess(member) : undefined,
        ),
      )
      .limit(1)
      .for(mode)
  ).at(0);

type OrganizationFileCounterLockOptions = {
  tx: Pick<Transaction, "select">;
  organizationIds: readonly SafeId<"organization">[];
};

/**
 * Lock file accounting counters before their organization rows.
 *
 * Rolling-deploy fence: the previous release serializes every file byte and
 * object transition on these counter rows alone (FOR UPDATE, then a foreign
 * key share of the organization), so the organization row lock does not
 * exclude it. Taking the counters first, in that release's order, keeps both
 * releases on one queue without a lock cycle. Retire this once no deployed
 * build predates organization-row file accounting. Callers insert missing
 * counter rows first where they need one; absent rows are not returned.
 */
export const lockOrganizationFileCounters = async ({
  tx,
  organizationIds,
}: OrganizationFileCounterLockOptions) => {
  const ids = [...new Set(organizationIds)];
  if (ids.length === 0) {
    return [];
  }
  return await tx
    .select({
      organizationId: organizationFileUsage.organizationId,
      committedBytes: organizationFileUsage.committedBytes,
      reservedBytes: organizationFileUsage.reservedBytes,
    })
    .from(organizationFileUsage)
    .where(inArray(organizationFileUsage.organizationId, ids))
    .orderBy(asc(organizationFileUsage.organizationId))
    .limit(ids.length)
    .for("update");
};

/**
 * Holds off organization settings writes until the transaction ends: a first
 * settings row's foreign key needs a key-share lock on the organization row,
 * and a later write updates the settings row itself. A read after this lock
 * is the state every such write serializes with.
 */
export const lockOrganizationSettingsWrites = async ({
  tx,
  organizationIds,
}: {
  tx: Transaction;
  organizationIds: readonly SafeId<"organization">[];
}): Promise<void> => {
  if (organizationIds.length === 0) {
    return;
  }
  await withAggregateParentBatch({ tx, organizationIds, mode: "update" });
  await tx
    .select({ organizationId: organizationSettings.organizationId })
    .from(organizationSettings)
    .where(inArray(organizationSettings.organizationId, [...organizationIds]))
    .for("share");
};

/**
 * Holds the seller profile an invoice is issued under until the issuing
 * transaction ends, so what the issue reads of it (its VAT-payer status among
 * it) cannot change before the issue commits. Issues under one seller wait for
 * each other: a number read as free after this lock stays free until then.
 * Drafts that only refer to the seller do not wait.
 */
export const lockSellerProfileForIssue = async ({
  tx,
  sellerProfileId,
  organizationId,
}: {
  tx: Transaction;
  sellerProfileId: SafeId<"sellerProfile">;
  organizationId: SafeId<"organization">;
}): Promise<void> => {
  await tx
    .select({ id: sellerProfiles.id })
    .from(sellerProfiles)
    .where(
      and(
        eq(sellerProfiles.id, sellerProfileId),
        eq(sellerProfiles.organizationId, organizationId),
      ),
    )
    .for("no key update");
};

/**
 * Held by whoever adds, renames or deletes a document type of the organization,
 * so its names and their number stand until the transaction ends.
 */
export const lockOrganizationDocumentTypes = async (
  tx: ExecuteTransaction,
  organizationId: SafeId<"organization">,
): Promise<void> => {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${organizationId}))`,
  );
};

/** The columns of the matter a playbook run takes over, held for the run. */
export const lockPlaybookColumns = async (
  tx: Pick<PgAsyncDatabase<PgQueryResultHKT>, "select">,
  {
    workspaceId,
    playbookId,
    sourceIds,
  }: {
    workspaceId: SafeId<"workspace">;
    playbookId: SafeId<"playbookDefinition">;
    sourceIds: readonly string[];
  },
) =>
  await tx
    .select({
      id: properties.id,
      playbookSourceId: properties.playbookSourceId,
      tool: properties.tool,
      content: properties.content,
    })
    .from(properties)
    .where(
      and(
        eq(properties.workspaceId, workspaceId),
        columnsOfPlaybook(playbookId, sourceIds),
      ),
    )
    .for("update");

/**
 * Held by everyone who changes which series of a document type there are, and
 * by whoever relies on which one is a seller's default. Taken before any row of
 * these series.
 */
export const lockNumberSeriesSettings = async (
  tx: ExecuteTransaction,
  {
    organizationId,
    documentType,
  }: {
    organizationId: SafeId<"organization">;
    documentType: InvoiceDocumentType;
  },
): Promise<void> => {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${organizationId}:number-series:${documentType}`}, 0))`,
  );
};

/**
 * The series a deleted invoice's number goes back to, and the one that numbers
 * the seller's next invoice. An issue takes one series after its invoice and
 * seller; a deletion takes these after its invoice and the series settings, so
 * no other holder of two series can wait for it.
 */
export const lockNumberSeriesForRelease = async (
  tx: Transaction,
  {
    organizationId,
    seriesIds,
  }: {
    organizationId: SafeId<"organization">;
    seriesIds: readonly SafeId<"numberSeries">[];
  },
): Promise<void> => {
  await tx
    .select({ id: numberSeries.id })
    .from(numberSeries)
    .where(
      and(
        eq(numberSeries.organizationId, organizationId),
        inArray(numberSeries.id, seriesIds),
      ),
    )
    .orderBy(asc(numberSeries.id))
    .limit(seriesIds.length)
    .for("update");
};

/** The active series an issue takes its number from, one issue at a time. */
export const lockNumberSeriesForIssue = async (
  tx: Transaction,
  seriesId: SafeId<"numberSeries">,
) =>
  (
    await tx
      .select({
        id: numberSeries.id,
        organizationId: numberSeries.organizationId,
        documentType: numberSeries.documentType,
        pattern: numberSeries.pattern,
        padding: numberSeries.padding,
        sellerProfileId: numberSeries.sellerProfileId,
      })
      .from(numberSeries)
      .where(
        and(
          eq(numberSeries.id, seriesId),
          isNull(numberSeries.archivedAt),
          sql`${numberSeries.organizationId} = current_setting('app.organization_id', true)`,
        ),
      )
      .for("update")
  ).at(0);

/**
 * A series' counter for one period, held until the transaction ends. The lock
 * on the series orders its issues; a server of an earlier release steps the
 * counter back without that lock, so the counter's own row is held too.
 * Undefined before the period's first number.
 */
export const lockNumberSeriesCounter = async (
  tx: Transaction,
  {
    seriesId,
    periodKey,
  }: { seriesId: SafeId<"numberSeries">; periodKey: string },
) =>
  (
    await tx
      .select({ lastValue: numberSeriesCounters.lastValue })
      .from(numberSeriesCounters)
      .where(
        and(
          eq(numberSeriesCounters.seriesId, seriesId),
          eq(numberSeriesCounters.periodKey, periodKey),
        ),
      )
      .for("update")
  ).at(0);

/** Capture the audit preimage under the same lock as the variant edit. */
export const lockClauseVariantForEdit = async ({
  tx,
  organizationId,
  clauseId,
  variantId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
  variantId: SafeId<"clauseVariant">;
}) =>
  lockRowsForWrite({
    table: clauseVariants,
    mode: "no key update",
    query: tx
      .select({
        id: clauseVariants.id,
        label: clauseVariants.label,
        body: clauseVariants.body,
        updatedAt: clauseVariants.updatedAt,
        sortOrder: clauseVariants.sortOrder,
      })
      .from(clauseVariants)
      .where(
        and(
          eq(clauseVariants.id, variantId),
          eq(clauseVariants.clauseId, clauseId),
          eq(clauseVariants.organizationId, organizationId),
        ),
      ),
  });

/**
 * Locks the clause, then its variants in the order they are listed. The
 * clause lock comes first, as when variants are inserted, so inserts and moves
 * of one clause's variants take turns and the listed order holds until commit.
 */
export const lockClauseVariantsForMove = async ({
  tx,
  organizationId,
  clauseId,
  limit,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
  limit: number;
}) => {
  await tx
    .select({ id: clauses.id })
    .from(clauses)
    .where(
      and(eq(clauses.id, clauseId), eq(clauses.organizationId, organizationId)),
    )
    .limit(1)
    .for("no key update");
  return await lockRowsForWrite({
    table: clauseVariants,
    mode: "no key update",
    query: tx
      .select({
        id: clauseVariants.id,
        label: clauseVariants.label,
        body: clauseVariants.body,
        updatedAt: clauseVariants.updatedAt,
        sortOrder: clauseVariants.sortOrder,
      })
      .from(clauseVariants)
      .where(
        and(
          eq(clauseVariants.clauseId, clauseId),
          eq(clauseVariants.organizationId, organizationId),
        ),
      )
      .orderBy(
        clauseVariants.sortOrder,
        clauseVariants.createdAt,
        clauseVariants.id,
      )
      .limit(limit),
  });
};

type MatterAccessRowsLockOptions = MemberAccessRowLockOptions & {
  workspaceIds: readonly SafeId<"workspace">[];
  /** Narrows the locked rows; `and(...)` may yield undefined (no filter). */
  where?: SQL | undefined;
};

/** Lock assignments after the caller's member and optional matter prefix. */
export const lockMatterAccessAssignments = async ({
  tx,
  organizationId,
  userId,
  workspaceIds,
  mode,
  where,
}: MatterAccessRowsLockOptions) => {
  if (workspaceIds.length === 0) {
    return [];
  }
  return await tx
    .select({ workspaceId: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(
      and(
        eq(workspaceMembers.userId, userId),
        inArray(workspaceMembers.workspaceId, workspaceIds),
        eq(workspaces.organizationId, organizationId),
        where,
      ),
    )
    .orderBy(workspaceMembers.workspaceId, workspaceMembers.id)
    .limit(workspaceIds.length)
    .for(mode, { of: workspaceMembers });
};

type MatterAccessWorkspaceRowsLockOptions = Omit<
  MatterAccessRowsLockOptions,
  "userId"
>;

/**
 * Lock in stable matter order, and record the rows: a later, stronger lock of
 * one in the transaction is refused. Access checked at `share` keeps its own
 * place in the order, since a chat's matters are known only once its row is
 * locked; the stronger modes take the matter's. A narrowing predicate can
 * select the unassigned matters whose reach depends on their row. Decide
 * access in a later statement, using only identities covered by held locks.
 */
export const lockMatterAccessWorkspaceRows = async ({
  tx,
  organizationId,
  workspaceIds,
  mode,
  where,
}: MatterAccessWorkspaceRowsLockOptions) => {
  if (workspaceIds.length === 0) {
    return [];
  }
  const history = lockHistory(tx);
  assertAggregateLevelAvailable(history);
  const locks = new Map(
    workspaceIds
      .map((id) => id.toLowerCase())
      .toSorted(compareCodeUnit)
      .map((id) => [
        id,
        physicalRowLock({
          aggregate: "workspace",
          table: getTableName(workspaces),
          values: [id],
          mode,
        }),
      ]),
  );
  for (const lock of locks.values()) {
    if (mode === "share") {
      assertNoUpgrade(history, lock);
    } else {
      assertLockOrder(history, lock, "block");
    }
  }
  history.status = "acquiring";
  const rows = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        inArray(workspaces.id, workspaceIds),
        eq(workspaces.organizationId, organizationId),
        where,
      ),
    )
    .orderBy(workspaces.id)
    .limit(workspaceIds.length)
    .for(mode);
  for (const { id } of rows) {
    const lock =
      locks.get(id) ?? panic("Matter access returned an undeclared row");
    if (mode === "share") {
      retainHeldLock(history, lock);
    } else {
      retainLock(history, lock);
    }
  }
  completeAcquisition(history);
  return rows;
};

type HoldLiveSourceWorkspacesOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceIds: readonly SafeId<"workspace">[];
};

/**
 * Takes the lifecycle fence of every matter a row will cite as a data source,
 * and reports whether all of them still stand. Nothing else stops such a row:
 * its source column has no foreign key. Under the fence a deletion has either
 * committed, so this returns false, or waits and then removes the cited row.
 */
export const holdLiveSourceWorkspaces = async ({
  tx,
  organizationId,
  workspaceIds,
}: HoldLiveSourceWorkspacesOptions): Promise<boolean> => {
  if (workspaceIds.length === 0) {
    return true;
  }
  await lockWorkspaceLifecycles(tx, workspaceIds);
  const live = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        inArray(workspaces.id, [...workspaceIds]),
        eq(workspaces.organizationId, organizationId),
        ne(workspaces.status, WORKSPACE_STATUS.deleting),
      ),
    )
    .limit(workspaceIds.length);
  return live.length === workspaceIds.length;
};

/** How a timer reaches its matter: an assignment, or the member's role. */
export const TIMER_MATTER_LOCK_SCOPE = {
  assignment: "assignment",
  role: "role",
} as const;

type TimerMatterAccessRowsLockOptions = Omit<
  MemberAccessRowLockOptions,
  "mode"
> & {
  workspaceId: SafeId<"workspace">;
  lockScope: SQL;
};

/**
 * Preserve the timer's joint matter/member SHARE statement. The supplied
 * scope only selects the original rows to lock; access is decided later.
 */
export const lockTimerMatterAccessRows = async ({
  tx,
  organizationId,
  userId,
  workspaceId,
  lockScope,
}: TimerMatterAccessRowsLockOptions) => {
  const rows = executedRows(
    await tx.execute(sql`
    SELECT ${lockScope} AS "lockScope"
    FROM workspaces AS workspace
    INNER JOIN member AS organization_member
      ON organization_member.organization_id = workspace.organization_id
      AND organization_member.user_id = ${userId}
    WHERE workspace.id = ${workspaceId}
      AND workspace.organization_id = ${organizationId}
      AND workspace.status = 'active'
      AND (${lockScope}) IS NOT NULL
    LIMIT 1
    FOR SHARE OF workspace, organization_member
  `),
  );
  const row = rows.at(0);
  if (row === undefined) {
    return null;
  }
  if (!isRecord(row)) {
    return panic("Invalid timer matter lock result");
  }
  const scope = row["lockScope"];
  switch (scope) {
    case TIMER_MATTER_LOCK_SCOPE.assignment:
    case TIMER_MATTER_LOCK_SCOPE.role:
      return scope;
    default:
      return panic("Invalid timer matter lock scope");
  }
};

type WorkspaceCapacityAggregate = "billingCodeCapacity" | "expenseCapacity";

const lockWorkspaceCapacity = async (
  tx: ExecuteTransaction,
  aggregate: WorkspaceCapacityAggregate,
  workspaceId: SafeId<"workspace">,
): Promise<void> => {
  const result = await withAggregateLock({
    aggregate,
    id: { workspaceId },
    tx,
  });
  if (result.status !== "locked") {
    panic("Blocking workspace capacity lock was not acquired");
  }
};

/** Serialize the bounded billing-code count and insert for one matter. */
export const lockBillingCodeCapacity = async (
  tx: ExecuteTransaction,
  workspaceId: SafeId<"workspace">,
): Promise<void> =>
  await lockWorkspaceCapacity(tx, "billingCodeCapacity", workspaceId);

/** Serialize the bounded expense count and insert for one matter. */
export const lockExpenseCapacity = async (
  tx: ExecuteTransaction,
  workspaceId: SafeId<"workspace">,
): Promise<void> =>
  await lockWorkspaceCapacity(tx, "expenseCapacity", workspaceId);

/**
 * Preserve the legacy one-key fence during rolling deploys, then register the
 * rate-table lock in the shared aggregate order for all current callers.
 */
export const lockRateTableWorkspace = async (
  tx: ExecuteTransaction,
  workspaceId: SafeId<"workspace">,
): Promise<void> => {
  await lockWorkspaceLifecycle(tx, workspaceId);
  const result = await withAggregateLock({
    aggregate: "rateTableWorkspace",
    id: { workspaceId },
    tx,
  });
  if (result.status !== "locked") {
    panic("Blocking rate-table lock was not acquired");
  }
};

/**
 * Builds before the matter rate-table lock serialize rate-entry windows on
 * this one-key lock alone, so every rate-entry writer takes it after the
 * matter lock and overlap checks from either build exclude each other during
 * a rolling deploy. Retire it once no running API build predates the matter
 * rate-table lock.
 */
export const lockLegacyRateEntryTable = async (
  tx: ExecuteTransaction,
  rateTableId: SafeId<"rateTable">,
): Promise<void> => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${rateTableId}))`);
};

/**
 * The one-key organization object-intent lock that builds before the
 * registered fence take alone. Holders of the registered fence take it next,
 * in the same mode, so writers and teardown from either build exclude each
 * other during a rolling deploy. Retire it once no running API build predates
 * the registered fence.
 */
const legacyOrganizationObjectIntentLock = (
  organizationId: SafeId<"organization">,
  mode: AdvisoryLockMode,
): SQL => {
  const key = organizationObjectIntentLockKey(organizationId);
  return mode === "shared"
    ? sql`pg_advisory_xact_lock_shared(hashtext(${key}))`
    : sql`pg_advisory_xact_lock(hashtext(${key}))`;
};

/**
 * Take the organization's object-intent fence: the registered aggregate lock,
 * then the previous build's one-key lock in the same mode, in one statement.
 */
export const lockOrganizationObjectIntentFence = async (
  tx: ExecuteTransaction,
  organizationId: SafeId<"organization">,
  mode: AdvisoryLockMode,
): Promise<void> => {
  const result = await acquireAggregateLock(
    {
      aggregate: "organizationObjectIntent",
      id: organizationId,
      mode,
      tx,
    },
    legacyOrganizationObjectIntentLock(organizationId, mode),
  );
  if (result.status !== "locked") {
    panic("Organization object-intent fence was not acquired");
  }
};

/** First advisory key shared with the library tree's parent guard. */
export const LIBRARY_COLLECTION_TREE_LOCK_NAMESPACE = 0x4c_42_43_4c;

type LibraryWorkLock = {
  organizationId: SafeId<"organization">;
  workId: SafeId<"libraryWork">;
};

/** Serializes changes of one book, its editions included, on its row. */
export const lockLibraryWork = async (
  tx: Transaction,
  { organizationId, workId }: LibraryWorkLock,
) => {
  const [work] = await tx
    .select({ id: libraryWorks.id })
    .from(libraryWorks)
    .where(
      and(
        eq(libraryWorks.id, workId),
        eq(libraryWorks.organizationId, organizationId),
      ),
    )
    .limit(1)
    .for("update");
  return work;
};

// Keep collection IDs stable against subtree removal while allowing edits
// to different books. Replacements on the same book serialize on its row.
export const lockLibraryWorkForCollectionChange = async (
  tx: Transaction,
  target: LibraryWorkLock,
) => {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(${LIBRARY_COLLECTION_TREE_LOCK_NAMESPACE}, hashtext(${target.organizationId}))`,
  );
  return await lockLibraryWork(tx, target);
};

// Publication updates the revision before its edition. Match that order.
export const lockLibraryWorkForRemoval = async (
  tx: Transaction,
  { organizationId, workId }: LibraryWorkLock,
) => {
  // Last-reference decisions span works. Also wait for imports to finish
  // inserting revisions before we discover the rows to lock.
  await lockOrganizationObjectIntentFence(tx, organizationId, "exclusive");
  const work = await lockLibraryWork(tx, { organizationId, workId });
  if (!work) {
    return null;
  }
  const inWork = and(
    eq(libraryEditions.workId, workId),
    eq(libraryEditions.organizationId, organizationId),
  );
  await tx
    .select({ id: libraryRevisions.id })
    .from(libraryRevisions)
    .innerJoin(
      libraryEditions,
      eq(libraryEditions.id, libraryRevisions.editionId),
    )
    .where(inWork)
    .for("update", { of: libraryRevisions });
  return await tx
    .select({ sourceObjectKey: libraryEditions.sourceObjectKey })
    .from(libraryEditions)
    .where(inWork)
    .for("update");
};

type LibraryEditionLock = {
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
};

// The revisions before their edition, as removal and publication take them.
export const lockLibraryEdition = async (
  tx: Transaction,
  { organizationId, editionId }: LibraryEditionLock,
) => {
  await tx
    .select({ id: libraryRevisions.id })
    .from(libraryRevisions)
    .where(
      and(
        eq(libraryRevisions.editionId, editionId),
        eq(libraryRevisions.organizationId, organizationId),
      ),
    )
    .for("update");
  const [edition] = await tx
    .select({ activeRevisionId: libraryEditions.activeRevisionId })
    .from(libraryEditions)
    .where(
      and(
        eq(libraryEditions.id, editionId),
        eq(libraryEditions.organizationId, organizationId),
      ),
    )
    .limit(1)
    .for("update");
  return edition ?? null;
};

type LockCaseLawSourceIngestionLeaseOptions = {
  tx: Transaction;
  sourceId: SafeId<"caseLawSource">;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
  strength?: "update" | "no key update";
};

/** Fence source-lease takeover until a corpus bookkeeping transaction commits. */
export const lockCaseLawSourceIngestionLease = async ({
  tx,
  sourceId,
  leaseToken,
  strength = "update",
}: LockCaseLawSourceIngestionLeaseOptions) => {
  const owned = await tx
    .select({ id: caseLawSources.id })
    .from(caseLawSources)
    .where(
      and(
        eq(caseLawSources.id, sourceId),
        eq(caseLawSources.ingestionLeaseToken, leaseToken),
        sql`${caseLawSources.ingestionLeaseExpiresAt} > now()`,
      ),
    )
    .for(strength)
    .limit(1);
  recordCaseLawSourceLocks(tx, owned.length > 0 ? [sourceId] : [], strength);
  return owned.length > 0;
};

/** Hold the shared side of the source lock used by a publisher proceeding fence. */
export const lockCaseLawProceedingWriter = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
): Promise<void> => {
  await lockCaseLawSourceRows({
    tx,
    sourceIds: [sourceId],
    strength: "key share",
  });
};

/** A stopped turn can settle its bookkeeping once the source has no owner. */
export const lockUnleasedCaseLawSourceForReconciliation = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
): Promise<boolean> => {
  const rows = await tx
    .select({ id: caseLawSources.id })
    .from(caseLawSources)
    .where(
      and(
        eq(caseLawSources.id, sourceId),
        isNull(caseLawSources.ingestionLeaseToken),
      ),
    )
    .limit(1)
    .for("update", { skipLocked: true });
  recordCaseLawSourceLocks(tx, rows.length === 1 ? [sourceId] : [], "update");
  return rows.length === 1;
};

/**
 * Whether a governor hold that began at `heldSince` keeps a walk: alive
 * then and not resumed since. The one SQL form of `holdKeeps`, shared by
 * every mark and by the expiry sweep.
 */
export const caseLawWalkHoldKeeps = (heldSince: Date) => {
  const since = sql`${heldSince.toISOString()}::timestamptz`;
  return sql`(${caseLawReconciliationWalks.expiresAt} > ${since} AND (${caseLawReconciliationWalks.resumedAt} IS NULL OR ${caseLawReconciliationWalks.resumedAt} < ${since}))`;
};

type CaseLawWalkExpiry = {
  cutoff: Date;
  maxAgeMs: number;
  /** When the governor hold in force began; null when none is. */
  holdStartedAt: Date | null;
};

/**
 * Whether a walk has expired by `cutoff`: the one SQL form of
 * `reconciliationWalkExpired`, shared by the sweep's select and its delete.
 * A walk whose row records a hold (`held_at`), or that the hold in force
 * keeps (`caseLawWalkHoldKeeps`), expires only `maxAgeMs` after its
 * observation. The second refusal holds even for a walk the sweep could not
 * mark because its lease ended only after the mark.
 */
export const caseLawWalkExpired = ({
  cutoff,
  maxAgeMs,
  holdStartedAt,
}: CaseLawWalkExpiry) => {
  const at = sql`${cutoff.toISOString()}::timestamptz`;
  const unmarked = sql`${caseLawReconciliationWalks.heldAt} IS NULL`;
  const unheld =
    holdStartedAt === null
      ? unmarked
      : sql`(${unmarked} AND NOT ${caseLawWalkHoldKeeps(holdStartedAt)})`;
  const pastMaxAge = sql`${caseLawReconciliationWalks.observedAt} + make_interval(secs => ${maxAgeMs / 1000}) <= ${at}`;
  return sql`(${caseLawReconciliationWalks.expiresAt} <= ${at} AND (${unheld} OR ${pastMaxAge}))`;
};

/**
 * Pick one expired continuation (`caseLawWalkExpired`) and lock its source,
 * excluding a live source owner. Only the source is locked: the walk may
 * have changed between this statement's snapshot and that lock, so the
 * caller deletes it with the same predicate, never by id alone. With the
 * source locked, no owner or sweep changes the walk before the delete.
 */
export const lockExpiredCaseLawReconciliationWalk = async (
  tx: Transaction,
  expiry: CaseLawWalkExpiry,
) => {
  const walk = (
    await tx
      .select({
        id: caseLawReconciliationWalks.id,
        sourceId: caseLawSources.id,
      })
      .from(caseLawReconciliationWalks)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, caseLawReconciliationWalks.sourceId),
      )
      .where(
        and(
          caseLawWalkExpired(expiry),
          sql`(${caseLawSources.ingestionLeaseToken} IS NULL OR ${caseLawSources.ingestionLeaseExpiresAt} <= now())`,
        ),
      )
      .orderBy(caseLawReconciliationWalks.expiresAt)
      .limit(1)
      .for("update", { of: caseLawSources, skipLocked: true })
  ).at(0);
  recordCaseLawSourceLocks(
    tx,
    walk === undefined ? [] : [walk.sourceId],
    "update",
  );
  return walk?.id;
};

/**
 * Lock the sources whose staged walk a governor hold that began at
 * `heldSince` may mark: no live lease (a leased walk is marked by its own
 * turn, under its lease), not marked yet, alive at `heldSince` and not
 * resumed since. A source another transaction holds is skipped, so the
 * sweep never waits on a lease. Returns those walks.
 */
export const lockCaseLawReconciliationWalksForHoldMark = async (
  tx: Transaction,
  heldSince: Date,
) => {
  const walks = await tx
    .select({
      id: caseLawReconciliationWalks.id,
      sourceId: caseLawSources.id,
    })
    .from(caseLawReconciliationWalks)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, caseLawReconciliationWalks.sourceId),
    )
    .where(
      and(
        isNull(caseLawReconciliationWalks.heldAt),
        caseLawWalkHoldKeeps(heldSince),
        sql`(${caseLawSources.ingestionLeaseToken} IS NULL OR ${caseLawSources.ingestionLeaseExpiresAt} <= now())`,
      ),
    )
    // Skipped locks never wait, so no lock order is needed.
    .for("update", { of: caseLawSources, skipLocked: true });
  recordCaseLawSourceLocks(
    tx,
    walks.map(({ sourceId }) => sourceId),
    "update",
  );
  return walks.map(({ id }) => id);
};

/** Fence snapshot writers before removal discards their inputs. */
export const lockCaseLawRemovalSnapshots = async (
  tx: ExecuteTransaction,
): Promise<void> => {
  await tx.execute(sql`LOCK TABLE case_law_browse_facet_counts, case_law_coverage_summaries,
    case_law_sitemap_shard_counts, case_law_sitemap_shards, case_law_sitemap_shard_files,
    case_law_source_arrivals
    IN SHARE ROW EXCLUSIVE MODE`);
};

/**
 * The weekly arrivals swap waits for removals in progress. ROW EXCLUSIVE
 * conflicts with the removal fence above, so a removal still running commits
 * before the swap's next statement reads, and one that starts later waits for
 * the swap. As a utility statement it takes no snapshot of its own.
 */
export const lockCaseLawSourceArrivalsSwap = async (
  tx: ExecuteTransaction,
): Promise<void> => {
  await tx.execute(
    sql`LOCK TABLE case_law_source_arrivals IN ROW EXCLUSIVE MODE`,
  );
};

/** A sitemap recount holds its snapshot fence before reading its inputs. */
export const lockCaseLawSitemapSnapshot = async (
  tx: ExecuteTransaction,
): Promise<void> => {
  await tx.execute(sql`LOCK TABLE case_law_sitemap_shard_counts, case_law_sitemap_shards
    IN SHARE ROW EXCLUSIVE MODE`);
};

/**
 * The same fence for work that yields to a recount or removal rather than
 * waiting behind it. A held fence rolls back only the attempt's savepoint and
 * answers false; the caller's transaction stays usable.
 */
export const tryLockCaseLawSitemapSnapshot = async (
  tx: SavepointTransaction,
): Promise<boolean> => {
  const attempt = await Result.tryPromise(
    async () =>
      await withAggregateSavepoint(tx, async (savepoint) => {
        await savepoint.execute(sql`LOCK TABLE case_law_sitemap_shard_counts, case_law_sitemap_shards
          IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
      }),
  );
  if (attempt.isOk()) {
    return true;
  }
  if (getPgErrorCode(attempt.error) === PG_ERROR.LOCK_NOT_AVAILABLE) {
    return false;
  }
  return abortTransaction(attempt.error.cause);
};

/** A coverage answer holds its snapshot fence before reading its inputs. */
export const lockCaseLawCoverageSnapshot = async (
  tx: ExecuteTransaction,
): Promise<void> => {
  await tx.execute(
    sql`LOCK TABLE case_law_coverage_summaries IN SHARE ROW EXCLUSIVE MODE`,
  );
};

/**
 * Case-law sources and their decisions are locked in one order: a source's
 * row before any decision row, and a source a transaction holds exclusively
 * taken exclusively from the start, never upgraded from a share lock.
 * Projection writers share-lock a source and then lock its decisions, and
 * source-policy writers own the source before walking its decisions; a
 * transaction that waited for a source while holding decision rows would wait
 * on one of them while it waits on its rows, and two transactions that share
 * a source and then both ask for it exclusively wait on each other. Source
 * row locks are taken only in this module (`confine-aggregate-lock`), which
 * records each one per transaction; the removal source lock checks the order.
 */
type CaseLawSourceLockState = {
  decisionRowsHeld: boolean;
  sources: Map<SafeId<"caseLawSource">, LockStrength>;
};

const CASE_LAW_SOURCE_LOCK_RANK = {
  "key share": 0,
  share: 1,
  "no key update": 2,
  update: 3,
} as const satisfies Record<LockStrength, number>;

const caseLawSourceLockStates = new WeakMap<object, CaseLawSourceLockState>();

const caseLawSourceLockState = (tx: object): CaseLawSourceLockState => {
  const known = caseLawSourceLockStates.get(tx);
  if (known !== undefined) {
    return known;
  }
  const state: CaseLawSourceLockState = {
    decisionRowsHeld: false,
    sources: new Map(),
  };
  caseLawSourceLockStates.set(tx, state);
  return state;
};

const recordCaseLawSourceLocks = (
  tx: object,
  sourceIds: readonly SafeId<"caseLawSource">[],
  strength: LockStrength,
) => {
  const { sources } = caseLawSourceLockState(tx);
  for (const sourceId of sourceIds) {
    const held = sources.get(sourceId);
    if (
      held === undefined ||
      CASE_LAW_SOURCE_LOCK_RANK[held] < CASE_LAW_SOURCE_LOCK_RANK[strength]
    ) {
      sources.set(sourceId, strength);
    }
  }
};

const sortedCaseLawSourceIds = (
  sourceIds: readonly SafeId<"caseLawSource">[],
) => [...new Set(sourceIds)].toSorted(compareCodeUnit);

/**
 * Lock case-law source rows by id, in id order, at one strength; answers the
 * ids of the rows that exist. A source the caller reads under the lock is
 * read after this, in a plain select.
 */
export const lockCaseLawSourceRows = async ({
  tx,
  sourceIds,
  strength,
}: {
  tx: Pick<Transaction, "select">;
  sourceIds: readonly SafeId<"caseLawSource">[];
  strength: LockStrength;
}): Promise<SafeId<"caseLawSource">[]> => {
  if (sourceIds.length === 0) {
    return [];
  }
  const wanted = sortedCaseLawSourceIds(sourceIds);
  const [only] = wanted;
  // One row by its key needs no order; several are taken in id order.
  const locked = (
    wanted.length === 1 && only !== undefined
      ? await tx
          .select({ id: caseLawSources.id })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, only))
          .for(strength)
          .limit(1)
      : await tx
          .select({ id: caseLawSources.id })
          .from(caseLawSources)
          .where(inArray(caseLawSources.id, wanted))
          .orderBy(asc(caseLawSources.id))
          .limit(wanted.length)
          .for(strength)
  ).map(({ id }) => id);
  recordCaseLawSourceLocks(tx, locked, strength);
  return locked;
};

/**
 * Hold one case-law source row exclusively as a deferred document's
 * ownership fence; answers whether the row exists. Ranked after the citation
 * graph gate (`CASE_LAW_CORPUS_LOCK_ORDER`): a graph writer holding the gate
 * takes a share lock on the same source through the projection sync, so a
 * fence that held the row and then waited for the gate would wait on it in a
 * cycle. Taking it again in the same transaction is no wait.
 */
export const lockCaseLawSourceOwnership = async ({
  tx,
  sourceId,
}: {
  tx: Pick<Transaction, "select">;
  sourceId: SafeId<"caseLawSource">;
}): Promise<boolean> => {
  const held = caseLawSourceLockState(tx).sources.get(sourceId) === "update";
  enterCaseLawCorpusLockStep(
    tx,
    { step: "sourceOwnership" },
    held ? "nowait" : "block",
  );
  const locked = await lockCaseLawSourceRows({
    tx,
    sourceIds: [sourceId],
    strength: "update",
  });
  return locked.length > 0;
};

/**
 * Lock the first case-law source row matching `where` in `orderBy` order that
 * no other transaction holds, exclusively; its id, or undefined.
 */
export const claimCaseLawSourceRow = async ({
  tx,
  where,
  orderBy,
}: {
  tx: Pick<Transaction, "select">;
  where: SQL;
  orderBy: readonly SQL[];
}): Promise<SafeId<"caseLawSource"> | undefined> => {
  const claimed = (
    await tx
      .select({ id: caseLawSources.id })
      .from(caseLawSources)
      .where(where)
      .orderBy(() => [...orderBy])
      .limit(1)
      .for("update", { skipLocked: true })
  ).at(0)?.id;
  if (claimed !== undefined) {
    recordCaseLawSourceLocks(tx, [claimed], "update");
  }
  return claimed;
};

/**
 * Removal discovery and completion serialize their ledger and checkpoint on
 * their sources, exclusively of each other, of share holders and of lease
 * owners, but not of key-share holders (bootstrap pages, proceeding writers,
 * references being inserted), so FOR NO KEY UPDATE. Taken in id order before
 * any decision row the transaction locks, and never after a share lock on
 * the same source: either would let this wait form a cycle with a projection
 * writer or another removal.
 */
export const lockCaseLawRemovalSources = async ({
  tx,
  sourceIds,
}: {
  tx: ExecuteTransaction;
  sourceIds: readonly SafeId<"caseLawSource">[];
}): Promise<void> => {
  const state = caseLawSourceLockState(tx);
  const heldRank = (sourceId: SafeId<"caseLawSource">) => {
    const held = state.sources.get(sourceId);
    return held === undefined ? -1 : CASE_LAW_SOURCE_LOCK_RANK[held];
  };
  const wanted = sortedCaseLawSourceIds(sourceIds).filter(
    (sourceId) =>
      heldRank(sourceId) < CASE_LAW_SOURCE_LOCK_RANK["no key update"],
  );
  if (wanted.length === 0) {
    return;
  }
  if (state.decisionRowsHeld) {
    panic("Lock a removal's sources before its decision rows");
  }
  // A key share never conflicts with this lock; a share does, so two
  // transactions that both share the source would wait on each other.
  if (
    wanted.some(
      (sourceId) => heldRank(sourceId) === CASE_LAW_SOURCE_LOCK_RANK.share,
    )
  ) {
    panic("A shared case-law source cannot be upgraded to a removal lock");
  }
  await tx.execute(sql`
    SELECT id FROM case_law_sources
    WHERE id IN (${sql.join(
      wanted.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
    ORDER BY id
    FOR NO KEY UPDATE
  `);
  recordCaseLawSourceLocks(tx, wanted, "no key update");
};

/** One removal source; see `lockCaseLawRemovalSources`. */
export const lockCaseLawRemovalSource = async ({
  tx,
  sourceId,
}: {
  tx: ExecuteTransaction;
  sourceId: SafeId<"caseLawSource">;
}): Promise<void> => {
  await lockCaseLawRemovalSources({ tx, sourceIds: [sourceId] });
};

/** Lock the actor and target together so simultaneous membership changes use one row order. */
export const lockMemberBillingAccessRows = async ({
  tx,
  organizationId,
  actorUserId,
  targetMemberId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  actorUserId: SafeId<"user">;
  targetMemberId: string;
}) => {
  const result = await readBounded(
    {
      limit: (cap) =>
        tx
          .select({
            id: member.id,
            userId: member.userId,
            role: member.role,
            billingAccess: member.billingAccess,
          })
          .from(member)
          .where(
            and(
              eq(member.organizationId, organizationId),
              or(eq(member.userId, actorUserId), eq(member.id, targetMemberId)),
            ),
          )
          .orderBy(member.id)
          .limit(cap)
          .for("update"),
    },
    2,
  );
  if (result.type === "overflow") {
    return panic(
      "A membership access change can lock at most its actor and target",
    );
  }
  return result.rows;
};

/**
 * Lock the accepted source predicate before distinguishing a replay no-op
 * from a lost fence. The write that follows changes no key, so the lock is
 * FOR NO KEY UPDATE: it excludes other writers of the row, never a key-share
 * holder such as a bootstrap page. A predicate may match several sources,
 * locked in id order like every other multi-source lock, and every match is
 * held.
 */
export const lockCaseLawReplaySource = async ({
  tx,
  where,
}: {
  tx: Pick<Transaction, "select">;
  where: SQL;
}) => {
  const result = await readBounded(
    {
      limit: (cap) =>
        tx
          .select({ id: caseLawSources.id })
          .from(caseLawSources)
          .where(where)
          .orderBy(asc(caseLawSources.id))
          .limit(cap)
          .for("no key update"),
    },
    LIMITS.caseLawSourceLockCap,
  );
  if (result.type === "overflow") {
    return panic(
      "A replay source predicate matched more sources than a lock holds",
    );
  }
  const { rows } = result;
  recordCaseLawSourceLocks(
    tx,
    rows.map(({ id }) => id),
    "no key update",
  );
  return rows;
};

/**
 * The case-law advisory lock schemes. A scheme's number fills the top byte of
 * its int8 keys and the key text's `hashtextextended` the low 56 bits, so keys
 * of two schemes never meet. Numbers stay below 128 so keys stay positive.
 * Two-integer advisory locks are a separate key space in Postgres.
 */
export const CASE_LAW_LOCK_NAMESPACE = {
  /** A publisher identity (document id or alias) of one source. */
  sourceIdentity: 1,
  /** A fallback publication identity of one source. */
  fallbackIdentity: 2,
  /** The supplements of one docket of one source. */
  decisionSupplement: 3,
  /** The citation authority sweep: one key. */
  citationAuthority: 4,
  /** The deferred document fetch of one decision. */
  documentFetch: 5,
  /**
   * One object-store address of a staged corpus upload: its pack, or each of
   * its standalone objects. First in `CASE_LAW_CORPUS_LOCK_ORDER`.
   */
  corpusAddress: 6,
} as const;

type CaseLawLockNamespace = keyof typeof CASE_LAW_LOCK_NAMESPACE;

const CASE_LAW_LOCK_HASH_MASK = (2n ** 56n - 1n).toString();

const caseLawLockKey = (namespace: CaseLawLockNamespace, key: SQL) =>
  sql`((${CASE_LAW_LOCK_NAMESPACE[namespace]}::bigint << 56) | (hashtextextended(${key}, 0) & ${CASE_LAW_LOCK_HASH_MASK}::bigint))`;

// One transaction-scoped lock orders graph snapshots and every decision,
// identifier and citation mutation that can change their resolution.
const CITATION_GRAPH_GATE = sql`hashtext('case_law'), hashtext('citation_resolution_walk')`;

/**
 * Admit a transaction to the citation graph: exclusive waits for every other
 * holder, shared only for exclusive ones.
 */
export const lockCitationGraphGate = async ({
  tx,
  mode,
}: {
  tx: ExecuteTransaction;
  mode: "shared" | "exclusive";
}): Promise<void> => {
  enterCaseLawCorpusLockStep(tx, { step: "citationGraph", mode }, "block");
  await tx.execute(
    mode === "shared"
      ? sql`SELECT pg_advisory_xact_lock_shared(${CITATION_GRAPH_GATE})`
      : sql`SELECT pg_advisory_xact_lock(${CITATION_GRAPH_GATE})`,
  );
};

/** Admit a transaction to the citation graph exclusive, or decline at once. */
export const tryLockCitationGraphGate = async (
  tx: ExecuteTransaction,
): Promise<boolean> => {
  const row = executedRows(
    await tx.execute(
      sql`SELECT pg_try_advisory_xact_lock(${CITATION_GRAPH_GATE}) AS locked`,
    ),
  ).at(0);
  const locked = isRecord(row) && row["locked"] === true;
  if (locked) {
    enterCaseLawCorpusLockStep(
      tx,
      { step: "citationGraph", mode: "exclusive" },
      "nowait",
    );
  }
  return locked;
};

/**
 * Admit a transaction to the citation graph exclusive, waiting in the server's
 * lock queue for at most `waitMs`; false when the wait ran out. A queued
 * exclusive request goes ahead of shared requests made after it, so
 * overlapping writers cannot starve it the way they starve a single try. The
 * wait runs in a savepoint, so a timeout leaves the transaction usable, and
 * its lock timeout is restored either way.
 */
export const lockCitationGraphGateWithin = async ({
  tx,
  waitMs,
}: {
  tx: { execute: (statement: SQL) => Promise<unknown> };
  waitMs: number;
}): Promise<boolean> => {
  // It waits, if only for `waitMs`: ordered like the blocking gate, and held
  // only once admitted, since a declined wait leaves the transaction usable.
  const request = { step: "citationGraph", mode: "exclusive" } as const;
  checkCaseLawCorpusLockStep(tx, request);
  const admitted = await withExecutorSavepoint(tx, async () => {
    await setSharedLockTimeout(tx, waitMs);
    const locked = await Result.tryPromise({
      try: async () =>
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${CITATION_GRAPH_GATE})`,
        ),
      catch: (cause) => cause,
    });
    if (locked.isOk()) {
      return { type: "commit", value: true };
    }
    return getPgErrorCode(locked.error) === PG_ERROR.LOCK_NOT_AVAILABLE
      ? { type: "rollback", value: false }
      : abortTransaction(locked.error);
  });
  if (admitted.isErr()) {
    // The database's own error, so a caller's retry rules read its code.
    return abortTransaction(admitted.error.cause);
  }
  if (admitted.value) {
    recordCaseLawCorpusLockStep(tx, request);
  }
  return admitted.value;
};

/**
 * Take every key of one scheme in one statement: each distinct encoded key
 * once, in encoded order. Every holder of overlapping sets waits in that one
 * order, so two key texts that share an encoding cannot deadlock.
 */
export const lockCaseLawKeys = async ({
  tx,
  namespace,
  keys,
}: {
  tx: ExecuteTransaction;
  namespace: CaseLawLockNamespace;
  keys: readonly string[];
}): Promise<void> => {
  if (keys.length === 0) {
    return;
  }
  if (namespace === "corpusAddress") {
    enterCaseLawCorpusLockStep(tx, { step: "corpusAddress", keys }, "block");
  }
  // The volatile lock call runs after the sort: Postgres evaluates volatile
  // output expressions above ORDER BY.
  await tx.execute(sql`
    WITH encoded AS MATERIALIZED (
      SELECT DISTINCT ${caseLawLockKey(namespace, sql`keys.key`)} AS lock_key
      FROM unnest(ARRAY[${sql.join(
        keys.map((key) => sql`${key}`),
        sql`, `,
      )}]::text[]) AS keys(key)
    )
    SELECT pg_advisory_xact_lock(encoded.lock_key)
    FROM encoded
    ORDER BY encoded.lock_key
  `);
};

/** Take one key of a scheme without waiting: false when another holds it. */
export const tryLockCaseLawKey = async ({
  tx,
  namespace,
  key,
}: {
  tx: ExecuteTransaction;
  namespace: CaseLawLockNamespace;
  key: string;
}): Promise<boolean> => {
  const row = executedRows(
    await tx.execute(
      sql`SELECT pg_try_advisory_xact_lock(${caseLawLockKey(namespace, sql`${key}`)}) AS locked`,
    ),
  ).at(0);
  const locked = isRecord(row) && row["locked"] === true;
  if (locked && namespace === "corpusAddress") {
    enterCaseLawCorpusLockStep(
      tx,
      { step: "corpusAddress", keys: [key] },
      "nowait",
    );
  }
  return locked;
};

/**
 * Serialize fallback publication enrichment through the decision row write,
 * including absent rows: several identities of one source in one statement.
 */
export const lockCaseLawFallbackIdentities = async ({
  tx,
  sourceId,
  identityKeys,
}: {
  tx: ExecuteTransaction;
  sourceId: SafeId<"caseLawSource">;
  identityKeys: readonly string[];
}): Promise<void> => {
  await lockCaseLawKeys({
    tx,
    namespace: "fallbackIdentity",
    keys: identityKeys.map((identityKey) => `${sourceId}:${identityKey}`),
  });
};

type LockBillingCodeOptions = {
  id: SafeId<"billingCode">;
  /** Selects exactly the codes of the caller's owner (firm or matter). */
  ownerCondition: SQL;
};

/** Serialize edits with deletion and fence new rate references before deletion. */
export const lockBillingCode = async (
  tx: Transaction,
  { id, ownerCondition }: LockBillingCodeOptions,
) =>
  (
    await tx
      .select({
        id: billingCodes.id,
        type: billingCodes.type,
        code: billingCodes.code,
        label: billingCodes.label,
        active: billingCodes.active,
        sortOrder: billingCodes.sortOrder,
      })
      .from(billingCodes)
      .where(and(eq(billingCodes.id, id), ownerCondition))
      .limit(1)
      .for("update")
  ).at(0);

type LockActiveTableRunOptions = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
};

/**
 * Verdict batches of one document run in parallel, and each counts the run's
 * findings to decide whether it is complete. The lock makes them take turns:
 * without it, the last two would each count without the other's uncommitted
 * rows, and neither would complete the run. FOR NO KEY UPDATE conflicts with
 * itself but not with the key-share lock each finding insert takes on this row,
 * so a writer that does not take this lock cannot form a deadlock with one that
 * does.
 */
export const lockActiveTableRun = async (
  tx: Transaction,
  { workspaceId, entityId }: LockActiveTableRunOptions,
) =>
  (
    await tx
      .select({
        id: documentReviewRuns.id,
        entityVersionId: documentReviewRuns.entityVersionId,
        fileFieldId: documentReviewRuns.fileFieldId,
        basis: documentReviewRuns.basis,
      })
      .from(documentReviewRuns)
      .where(
        and(
          eq(documentReviewRuns.workspaceId, workspaceId),
          eq(documentReviewRuns.entityId, entityId),
          eq(documentReviewRuns.executor, DOCUMENT_REVIEW_RUN_EXECUTOR.TABLE),
          inArray(documentReviewRuns.status, [
            ...DOCUMENT_REVIEW_RUN_ACTIVE_STATUSES,
          ]),
        ),
      )
      .limit(1)
      .for("no key update")
  ).at(0);

/** A table run as `lockActiveTableRun` returned it, held under its row lock. */
export type LockedTableRun = NonNullable<
  Awaited<ReturnType<typeof lockActiveTableRun>>
>;

/** Fence matter-client assignments while a bulk delete classifies contacts. */
export const lockOwnedContactsForBulkDelete = async ({
  tx,
  organizationId,
  contactIds,
  cap,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  contactIds: readonly SafeId<"contact">[];
  cap: number;
}) =>
  await readBounded(
    tx
      .select({ id: contacts.id, displayName: contacts.displayName })
      .from(contacts)
      .where(
        and(
          eq(contacts.organizationId, organizationId),
          inArray(contacts.id, [...contactIds]),
        ),
      )
      .orderBy(asc(contacts.id))
      .for("update"),
    cap,
  );

/**
 * The time entries a batch action locks before it checks and updates them;
 * the caller holds the matter/timer guards. The action then updates these
 * rows through `where()`, so it never changes a row it did not lock and check.
 */
export const lockBatchTimeEntryCandidates = async (
  tx: Transaction,
  condition: SQL | undefined,
  limit: number,
) =>
  await lockRowsForWrite({
    table: timeEntries,
    query: tx
      .select({
        id: timeEntries.id,
        dateWorked: timeEntries.dateWorked,
        narrative: timeEntries.narrative,
        timezoneId: timeEntries.timezoneId,
      })
      .from(timeEntries)
      .where(condition)
      .limit(limit),
  });

/** Caller holds the matter/timer guards before changing nonbillable work. */
export const lockUnbillableRateCandidates = async (
  tx: Transaction,
  condition: SQL | undefined,
) =>
  await lockRowsForWrite({
    table: timeEntries,
    query: tx
      .select({
        currency: timeEntries.currency,
        dateWorked: timeEntries.dateWorked,
        activityCode: timeEntries.activityCode,
        narrative: timeEntries.narrative,
        timezoneId: timeEntries.timezoneId,
        id: timeEntries.id,
        rateAtEntry: timeEntries.rateAtEntry,
        userId: timeEntries.userId,
      })
      .from(timeEntries)
      .where(condition),
  });

/** A table whose rows a lock can name by primary key. */
type IdentifiedTable = PgTable & { id: PgColumn };

/** The SELECT a caller builds for `lockRowsForWrite`, before its lock clause. */
type LockableSelect<Row> = {
  for: (strength: LockStrength, config?: LockConfig) => PromiseLike<Row[]>;
  toSQL: () => { sql: string };
  as: (alias: string) => Subquery;
};

type LockRowsForWriteOptions<Table extends IdentifiedTable, Row> = {
  /** The table the rows are read from and later written. */
  table: Table;
  /** A SELECT from `table` that projects `id`, without a lock clause. */
  query: LockableSelect<Row>;
  /** `no key update` when the write leaves keys alone and must not block foreign-key checks. */
  mode?: "update" | "no key update";
};

/**
 * Lock the rows a decision reads and write exactly those rows.
 *
 * A `SELECT ... FOR UPDATE` followed by an UPDATE or DELETE that repeats the
 * SELECT's WHERE also writes every row that started to match after the lock
 * was taken: a concurrent transaction can commit a change that moves a row into
 * the filter, and the second statement reads it although the decision never
 * saw it. `where` is the WHERE an UPDATE or DELETE of the locked table uses
 * instead: the ids the lock returned, with an optional `narrow` predicate
 * ANDed on top that can only shrink that set.
 *
 *   const locked = await lockRowsForWrite({ table: t, query });
 *   decide(locked.rows);
 *   await tx.update(t).set(values).where(locked.where());
 *
 * The caller spells the statement in its own function so the lifecycle-write
 * census, the audit, running-entry and cap-crossing rules, and the WHERE rules
 * keep seeing it there. `require-locked-rows-write` reports a later write to
 * `t` in that function that repeats the query's filter without naming the
 * locked rows (`locked.where(...)` or a pin on `locked.ids`).
 *
 * Only the target table's rows are locked (`FOR UPDATE OF table`), so the
 * query may join other tables for the decision without locking them; its
 * `id` must still be the locked table's own. Each call outside this file is
 * an acquisition of its own (`locked-rows-write`) in
 * `scripts/aggregate-lock-baseline.json`, reviewed like an inline lock.
 *
 * Race test: `withLockThenWriteRace` in
 * `apps/api/src/tests/helpers/lock-then-write-race.ts` runs tx A and tx B on
 * two real connections in the order that exposes this: A locks and calls
 * `pause()`, B commits a change that makes another row match A's predicate,
 * then A writes. `pauseBeforeWrite` stops an unmodified handler right before
 * its first write, so the race drives the real code path.
 * `apps/api/src/handlers/time-entries/batch/update.postgres.test.ts` is the
 * worked example; add one beside every lock-then-write fix.
 */
export const lockRowsForWrite = async <
  Table extends IdentifiedTable,
  Row extends { id: Table["id"]["_"]["data"] },
>({
  table,
  query,
  mode = "update",
}: LockRowsForWriteOptions<Table, Row>) => {
  const tableName = getTableName(table);
  if (aggregateSelectTarget(query.toSQL().sql).table !== tableName) {
    panic("Locked rows must be read from the table they are written to");
  }
  // `where()` names rows by `table.id`, so the projected `id` must be that
  // column, not a joined table's id under the same name. The builder's own
  // selection keeps each column's table; a subquery view of it would rename
  // every column's table to the subquery's alias.
  const builder: unknown = Reflect.get(query, "_");
  const selection: unknown = isRecord(builder)
    ? builder["selectedFields"]
    : undefined;
  const projectedId: unknown = isRecord(selection)
    ? selection["id"]
    : undefined;
  if (
    !is(projectedId, PgColumn) ||
    projectedId.name !== table.id.name ||
    getTableName(getColumnTable(projectedId)) !== tableName
  ) {
    panic("Locked rows must project the locked table's own id column");
  }
  const rows: readonly Row[] = await query.for(mode, { of: table });
  const ids: readonly Row["id"][] = rows.map(({ id }) => id);
  return {
    /** The rows the lock returned. */
    rows,
    /** The primary keys of `rows`, the only rows `where` matches. */
    ids,
    /** The locked rows, and only those also matching `narrow` when given. */
    where: (narrow?: SQL): SQL =>
      and(inArray(table.id, ids), narrow) ??
      panic("Locked rows predicate is empty"),
  };
};

/** Legal-hold rows are locked after their organization placement fence. */
export const readLockedLegalHolds = async ({
  tx,
  predicate,
  mode,
}: {
  tx: Transaction;
  predicate: SQL;
  mode: "share" | "update";
}) => await tx.select().from(legalHolds).where(predicate).for(mode);

/**
 * One entry of the deleted accounts a hold kept content of, locked under its
 * organization's hold fence; none when another run finished it.
 */
export const lockAccountDeletionRemainder = async ({
  tx,
  organizationId,
  userId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) =>
  (
    await tx
      .select({ organizationId: accountDeletionRemainders.organizationId })
      .from(accountDeletionRemainders)
      .where(
        and(
          eq(accountDeletionRemainders.organizationId, organizationId),
          eq(accountDeletionRemainders.userId, userId),
        ),
      )
      .for("update")
  ).at(0);

const legalHoldOrganizationRowSchema = v.object({ id: v.string() });

/** Account erasure locks every affected organization in one stable order. */
export const lockLegalHoldOrganizations = async ({
  tx,
  predicate,
  mode = "update",
}: {
  tx: Transaction;
  predicate: SQL;
  mode?: RowLockMode;
}) => {
  const fence =
    mode === "share"
      ? sql`pg_advisory_xact_lock_shared(${LEGAL_HOLD_ORGANIZATION_LOCK_NAMESPACE}, hashtext(ordered.id))`
      : sql`pg_advisory_xact_lock(${LEGAL_HOLD_ORGANIZATION_LOCK_NAMESPACE}, hashtext(ordered.id))`;
  // One statement reads the organizations and takes their fences in ID order.
  const rows = executedRows(
    await tx.execute(
      sql`SELECT ordered.id FROM (SELECT ${organization.id} AS id FROM ${organization} WHERE ${predicate} ORDER BY ${organization.id} COLLATE "C") ordered CROSS JOIN LATERAL (SELECT ${fence}) fence`,
    ),
  ).map((row) => v.parse(legalHoldOrganizationRowSchema, row));
  return rows;
};

/**
 * The organization's object-intent advisory lock key. Writers share it while
 * reserving storage; a lifecycle (matter or organization teardown) takes it
 * exclusively.
 */
const organizationObjectIntentLockKey = (
  organizationId: SafeId<"organization">,
): string => `buffer-object:${organizationId}`;

// The lifecycle lock is an exclusive transaction-scoped advisory lock, held
// until the transaction ends: a second take in the same transaction is a no-op
// and runs no statement.
const lifecycleLockedOrganizations = new WeakMap<Transaction, Set<string>>();

const noteLifecycleLock = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  const locked = lifecycleLockedOrganizations.get(tx) ?? new Set<string>();
  locked.add(organizationId);
  lifecycleLockedOrganizations.set(tx, locked);
};

/** Close the organization's object intents to writers for a lifecycle. */
export const lockOrganizationObjectIntentsForLifecycle = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<void> => {
  if (lifecycleLockedOrganizations.get(tx)?.has(organizationId) === true) {
    return;
  }
  await lockOrganizationObjectIntentFence(tx, organizationId, "exclusive");
  noteLifecycleLock(tx, organizationId);
};

/**
 * For a transaction that works on a whole organization (the review reset):
 * lock its row FOR UPDATE, then take the object-intent lifecycle lock and the
 * exclusive legal-hold fence, in the order every deletion takes them, all in
 * one statement. Later takes of the lifecycle lock in this transaction are
 * no-ops. Returns whether the organization exists.
 */
export const lockOrganizationRowWithLegalHoldFence = async ({
  tx,
  organizationId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
}): Promise<boolean> => {
  const rows = executedRows(
    await tx.execute(
      sql`SELECT ordered.id FROM (SELECT ${organization.id} AS id FROM ${organization} WHERE ${organization.id} = ${organizationId} FOR UPDATE) ordered CROSS JOIN LATERAL (SELECT pg_advisory_xact_lock(hashtext(${organizationObjectIntentLockKey(organizationId)})), pg_advisory_xact_lock(${LEGAL_HOLD_ORGANIZATION_LOCK_NAMESPACE}, hashtext(ordered.id))) fence`,
    ),
  ).map((row) => v.parse(legalHoldOrganizationRowSchema, row));
  if (rows.length > 0) {
    noteLifecycleLock(tx, organizationId);
  }
  return rows.length > 0;
};

/**
 * For a rewrite of a chat's history: share the organization's hold fence,
 * then lock the thread as `lockChatThreadForTurnOnTx` does, in one statement.
 * The row lock is the plan's last step, so the fence is always taken first.
 * Returns whether the organization has the thread and the caller can see it.
 */
export const lockChatThreadWithLegalHoldFence = async ({
  tx,
  organizationId,
  threadId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
}): Promise<boolean> => {
  assertChatRowBeforeMatterRows(tx, threadId);
  const rows = executedRows(
    await tx.execute(
      sql`WITH fence AS MATERIALIZED (SELECT pg_advisory_xact_lock_shared(${LEGAL_HOLD_ORGANIZATION_LOCK_NAMESPACE}, hashtext(${organizationId}))) SELECT ${chatThreads.id} FROM ${chatThreads} CROSS JOIN fence WHERE ${chatThreads.id} = ${threadId} AND ${chatThreads.organizationId} = ${organizationId} FOR UPDATE OF ${chatThreads}`,
    ),
  );
  return retainChatRow({ rows, threadId, tx });
};

type FileChatThreadLinksLockOptions = {
  chatThreadId: SafeId<"chatThread">;
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

type TimerOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

type DepartingAccount = {
  organizationIds: readonly SafeId<"organization">[];
  userId: SafeId<"user">;
};

const timerOwnerKey = ({ organizationId, userId }: TimerOwner) =>
  `timer:${organizationId}:${userId}`;

const timerOwnerLock = (owner: TimerOwner) =>
  sql`pg_advisory_xact_lock(hashtext(${timerOwnerKey(owner)}))`;

const retainedInHistory = (
  tx: object,
  set: "timePolicies" | "timerOwners",
  organizationId: SafeId<"organization">,
): boolean => {
  for (
    let level = histories.get(tx);
    level !== undefined;
    level = level.parent
  ) {
    if (level[set].has(organizationId)) {
      return true;
    }
  }
  return false;
};

/**
 * One order for recorded time: the organization's time policy, then a member's
 * timers. Whoever records time waits for the timers with the policy held, so a
 * transaction that needs both may not ask for the policy second.
 */
const assertTimePolicyBeforeTimers = (
  tx: object,
  organizationId: SafeId<"organization">,
): void => {
  if (
    !retainedInHistory(tx, "timePolicies", organizationId) &&
    retainedInHistory(tx, "timerOwners", organizationId)
  ) {
    panic("Take the organization's time policy before a member's timers");
  }
};

/** For the owner of the policy lock: refuses the order, then records the policy. */
export const orderTimePolicyBeforeTimers = (
  tx: object,
  organizationId: SafeId<"organization">,
): void => {
  assertTimePolicyBeforeTimers(tx, organizationId);
  lockHistory(tx).timePolicies.add(organizationId);
};

type DepartingOrganizationsOptions = Required<WaitingOptions> & {
  organizationIds: readonly SafeId<"organization">[];
};

/**
 * The organizations a person departs from, before their hold fences, settings
 * and everything after: the row every later insert for the organization needs.
 * Work on a whole organization locks this row `FOR UPDATE` first, so the two
 * meet here. A departure never takes it in a stronger mode later. An
 * organization that is gone is "busy": the caller refuses, and the retry no
 * longer finds it.
 */
export const lockDepartingOrganizations = async ({
  organizationIds,
  ...waiting
}: DepartingOrganizationsOptions): Promise<"busy" | "locked"> => {
  for (const organizationId of organizationIds.toSorted()) {
    const wanted = rowLock(
      { aggregate: "organization", id: organizationId },
      "key share",
    );
    if (
      allHeldLocks(lockHistory(waiting.tx)).some(
        (held) => held.key === wanted.key && modeCovers(held.mode, wanted.mode),
      )
    ) {
      continue;
    }
    // db-await-in-loop: one organization row each, in ascending order.
    const lock = await withAggregateLock({
      aggregate: "organization",
      id: organizationId,
      mode: "key share",
      ...waiting,
    });
    if (lock.status !== "locked") {
      return "busy";
    }
  }
  return "locked";
};

/**
 * `lockDepartingOrganizations` for a removal, which departs from one
 * organization and waits for it: its row, then its shared hold fence, in one
 * statement. The caller notes the fence (`shareDepartingOrganizationFence`).
 */
export const lockDepartingOrganizationWithHoldFence = async (
  tx: ExecuteTransaction,
  organizationId: SafeId<"organization">,
): Promise<"busy" | "locked"> => {
  const history = lockHistory(tx);
  assertAggregateLevelAvailable(history);
  const lock = rowLock(
    { aggregate: "organization", id: organizationId },
    "key share",
  );
  assertLockOrder(history, lock, "block");
  history.status = "acquiring";
  const rows = executedRows(
    await tx.execute(
      sql`SELECT ordered.id FROM (SELECT ${organization.id} AS id FROM ${organization} WHERE ${organization.id} = ${organizationId} FOR KEY SHARE) ordered CROSS JOIN LATERAL (SELECT pg_advisory_xact_lock_shared(${LEGAL_HOLD_ORGANIZATION_LOCK_NAMESPACE}, hashtext(ordered.id))) fence`,
    ),
  );
  if (rows.length > 0) {
    retainLock(history, lock);
  }
  completeAcquisition(history);
  return rows.length > 0 ? "locked" : "busy";
};

/**
 * The memberships that make the account an owner, with their organizations.
 * Only the memberships are locked: the deletion holds the organizations since
 * `lockDepartingOrganizations`.
 */
export const lockOwnerMemberships = async (
  tx: Transaction,
  userId: SafeId<"user">,
) =>
  await tx
    .select({ orgId: member.organizationId, orgName: organization.name })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(eq(member.userId, userId), eq(member.role, "owner")))
    .for("update", { of: member });

/**
 * The time policies a departure records timers under, held until it ends:
 * every organization's row, then their settings, which a whole organization's
 * deletion reaches last.
 *
 * An organization without a settings row has the defaults and nothing more to
 * lock: a first row written meanwhile applies to the time recorded after this
 * departure. No row is inserted here, as that would wait for another first one.
 */
export const lockDepartingTimePolicies = async ({
  organizationIds,
  ...waiting
}: DepartingOrganizationsOptions): Promise<"busy" | "locked"> => {
  const { tx } = waiting;
  const wanted = organizationIds
    .filter((id) => !retainedInHistory(tx, "timePolicies", id))
    .toSorted();
  for (const organizationId of wanted) {
    assertTimePolicyBeforeTimers(tx, organizationId);
  }
  if (
    (await lockDepartingOrganizations({
      organizationIds: wanted,
      ...waiting,
    })) === "busy"
  ) {
    return "busy";
  }
  for (const organizationId of wanted) {
    // db-await-in-loop: one settings row per organization, in ascending order.
    const lock = await withAggregateLock({
      aggregate: "organizationSettings",
      id: organizationId,
      mode: "share",
      ...waiting,
    });
    if (lock.status === "busy") {
      return "busy";
    }
    lockHistory(tx).timePolicies.add(organizationId);
  }
  return "locked";
};

const assertDepartingTimePolicy = (
  tx: object,
  organizationId: SafeId<"organization">,
): void => {
  if (!retainedInHistory(tx, "timePolicies", organizationId)) {
    panic("A departure takes the time policy before the member's timers");
  }
};

/** Members' timers in the organization are locked: its policy is too late now. */
export const retainTimerOwners = (
  tx: object,
  organizationId: SafeId<"organization">,
): void => {
  lockHistory(tx).timerOwners.add(organizationId);
};

/** Serialize every change to a member's timers in one organization. */
export const lockTimerOwner = async (
  tx: ExecuteTransaction,
  owner: TimerOwner,
) => {
  await tx.execute(sql`SELECT ${timerOwnerLock(owner)}`);
  retainTimerOwners(tx, owner.organizationId);
};

/**
 * A departing member's timers, then the member: one statement, in that order.
 * The caller took the policy with `lockDepartingTimePolicies`.
 */
export const lockDepartingTimerOwner = async (
  tx: ExecuteTransaction,
  owner: TimerOwner,
) => {
  assertDepartingTimePolicy(tx, owner.organizationId);
  await tx.execute(
    sql`SELECT ${timerOwnerLock(owner)}, pg_advisory_xact_lock(hashtext(${owner.userId}))`,
  );
  retainTimerOwners(tx, owner.organizationId);
};

/**
 * The same locks for every organization an account leaves, without waiting:
 * its deletion already holds rows that a timer write needs under them.
 */
export const tryLockDepartingTimerOwner = async (
  tx: Transaction,
  { organizationIds, userId }: DepartingAccount,
): Promise<"busy" | "locked"> => {
  if (organizationIds.length === 0) {
    return "locked";
  }
  for (const organizationId of organizationIds) {
    assertDepartingTimePolicy(tx, organizationId);
  }
  const locks = [
    sql`pg_try_advisory_xact_lock(hashtext(${userId}))`,
    ...organizationIds
      .map((id) => timerOwnerKey({ organizationId: id, userId }))
      .map((key) => sql`pg_try_advisory_xact_lock(hashtext(${key}))`),
  ];
  const [attempt] = await tx
    .select({ locked: sql<boolean>`${sql.join(locks, sql` AND `)}` })
    .from(sql`(SELECT 1) AS timer_owner`);
  if (attempt?.locked !== true) {
    return "busy";
  }
  for (const organizationId of organizationIds) {
    retainTimerOwners(tx, organizationId);
  }
  return "locked";
};

/**
 * Lock the directory (SCIM) rows an account deletion removes, before its
 * account row and its organizations' hold fences. A directory's write holds
 * the user's subject when it updates the account and when it removes the
 * member, which shares the fence, so a deletion that took either first would
 * wait for that write while it waits for the deletion. A group's write takes
 * memberships, then grants, then keys of the users it names: the same order.
 */
export const lockAccountDirectoryRows = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<void> => {
  await tx
    .select({ id: scimSubject.id })
    .from(scimSubject)
    .where(eq(scimSubject.userId, userId))
    .for("update");
  await tx
    .select({ id: scimGroupMember.id })
    .from(scimGroupMember)
    .where(
      inArray(
        scimGroupMember.scimUserId,
        tx
          .select({ id: scimUser.id })
          .from(scimUser)
          .where(eq(scimUser.userId, userId)),
      ),
    )
    .for("update");
  await tx
    .select({ id: scimProjectionGrant.id })
    .from(scimProjectionGrant)
    .where(eq(scimProjectionGrant.userId, userId))
    .for("update");
  await tx
    .select({ id: scimUser.id })
    .from(scimUser)
    .where(eq(scimUser.userId, userId))
    .for("update");
};

/** A link's unique keys: its chat, and the file its member opens it with. */
const FILE_CHAT_LINK_UNIQUE_KEYS = 2;

/**
 * Lock the links a new file chat link can conflict with: the chat's own, and
 * the one the file opens with. Each key is unique, so there is one for each at
 * most. A link detached from the file does not hold the file's key.
 */
export const lockFileChatThreadLinks = async ({
  chatThreadId,
  entityId,
  fieldId,
  organizationId,
  tx,
  userId,
  workspaceId,
}: FileChatThreadLinksLockOptions) => {
  const links = await readBounded(
    tx
      .select({
        chatThreadId: fileChatThreads.chatThreadId,
        entityId: fileChatThreads.entityId,
        fieldId: fileChatThreads.fieldId,
        organizationId: fileChatThreads.organizationId,
        userId: fileChatThreads.userId,
        workspaceId: fileChatThreads.workspaceId,
      })
      .from(fileChatThreads)
      .where(
        or(
          eq(fileChatThreads.chatThreadId, chatThreadId),
          and(
            eq(fileChatThreads.organizationId, organizationId),
            eq(fileChatThreads.workspaceId, workspaceId),
            eq(fileChatThreads.userId, userId),
            eq(fileChatThreads.entityId, entityId),
            eq(fileChatThreads.fieldId, fieldId),
            isNull(fileChatThreads.detachedAt),
          ),
        ),
      )
      .for("update"),
    FILE_CHAT_LINK_UNIQUE_KEYS,
  );
  return links.type === "complete"
    ? links.rows
    : panic("More file chat links than unique keys they could share");
};

const caseLawProjectionCanonicalColumns = (
  decisions: typeof caseLawDecisions,
) => ({
  documentId: decisions.id,
  sourceId: decisions.sourceId,
  jurisdiction: decisions.country,
  language: decisions.language,
  documentType: decisions.decisionType,
  contentHash: decisions.contentHash,
  redactedAt: decisions.redactedAt,
  retiredAt: decisions.retiredAt,
  caseNumber: decisions.caseNumber,
  caseNumberType: decisions.caseNumberType,
  court: decisions.court,
  courtId: decisions.courtId,
  decisionDate: decisions.decisionDate,
  ecli: decisions.ecli,
  metadata: decisions.metadata,
  projectionEpoch: decisions.projectionEpoch,
});

type CaseLawProjectionRepairRowsOptions = {
  decisions: typeof caseLawDecisions;
  /** Every source of the batch, already share-locked in source id order. */
  sourceIds: readonly SafeId<"caseLawSource">[];
  decisionIds: readonly SafeId<"caseLawDecision">[];
};

/**
 * Share-lock the source policy of a batch of decisions in source id order,
 * the first half of the canonical projection lock order. A decision with no
 * row is absent from the result.
 */
export const lockCaseLawProjectionRepairSources = async (
  tx: Transaction,
  {
    decisions,
    decisionIds,
  }: {
    decisions: typeof caseLawDecisions;
    decisionIds: readonly SafeId<"caseLawDecision">[];
  },
) => {
  const rows = await tx
    .select({
      decisionId: decisions.id,
      sourceId: caseLawSources.id,
      sourceDescriptor: caseLawSources.descriptor,
    })
    .from(caseLawSources)
    .innerJoin(decisions, eq(decisions.sourceId, caseLawSources.id))
    .where(inArray(decisions.id, [...decisionIds]))
    .orderBy(asc(caseLawSources.id), asc(decisions.id))
    .limit(decisionIds.length)
    .for("share", { of: caseLawSources });
  recordCaseLawSourceLocks(
    tx,
    rows.map(({ sourceId }) => sourceId),
    "share",
  );
  return rows;
};

/** One subject's `lockCaseLawProjectionRepairSources`: its source policy, shared. */
export const lockCaseLawProjectionSubjectSource = async (
  tx: Transaction,
  {
    decisions,
    decisionId,
  }: {
    decisions: typeof caseLawDecisions;
    decisionId: SafeId<"caseLawDecision">;
  },
) => {
  const source = (
    await tx
      .select({
        sourceId: caseLawSources.id,
        sourceDescriptor: caseLawSources.descriptor,
      })
      .from(caseLawSources)
      .innerJoin(decisions, eq(decisions.sourceId, caseLawSources.id))
      .where(eq(decisions.id, decisionId))
      .limit(1)
      .for("share", { of: caseLawSources })
  ).at(0);
  recordCaseLawSourceLocks(
    tx,
    source === undefined ? [] : [source.sourceId],
    "share",
  );
  return source;
};

type CaseLawWalkCountry = (typeof caseLawDecisions.$inferSelect)["country"];

/**
 * The countries a bootstrap walk visits: `countries` null reads every
 * country but the `excludedCountries`. Both the candidate read and the row
 * lock apply it, so a decision whose country changed between the two is
 * not seeded under the old one.
 */
export const caseLawWalkCountryCondition = (
  country: typeof caseLawDecisions.country,
  {
    countries,
    excludedCountries,
  }: {
    countries: readonly CaseLawWalkCountry[] | null;
    excludedCountries: readonly CaseLawWalkCountry[];
  },
): SQL | undefined =>
  and(
    countries === null ? undefined : inArray(country, [...countries]),
    excludedCountries.length === 0
      ? undefined
      : notInArray(country, [...excludedCountries]),
  );

/**
 * Where a case-law bootstrap walk resumes, in its order: by id, or by
 * `coalesce(decision_date, '-infinity'), id`, the order
 * `case_law_decisions_corpus_generation_date_cursor_idx` holds.
 */
export type CaseLawBootstrapWalkOrder =
  | { type: "id"; afterId: SafeId<"caseLawDecision"> | undefined }
  | {
      type: "decision_date";
      /** `date` is the order date as Postgres prints it, `-infinity` undated. */
      after: { date: string; id: SafeId<"caseLawDecision"> } | undefined;
    };

/**
 * One bootstrap page of case-law decisions in the walk's order, each source
 * held FOR KEY SHARE until the page commits: its key cannot change under the
 * seeds, and no plain update of the source waits on the page. `countries`
 * null reads every country but the `excludedCountries`. Each candidate
 * carries its order date as text (`-infinity` undated), whatever the order.
 */
export const lockCaseLawBootstrapCandidateSources = async (
  tx: Transaction,
  {
    decisions,
    order,
    countries,
    excludedCountries,
    limit,
  }: {
    decisions: typeof caseLawDecisions;
    order: CaseLawBootstrapWalkOrder;
    countries:
      readonly (typeof caseLawDecisions.$inferSelect)["country"][] | null;
    excludedCountries: readonly (typeof caseLawDecisions.$inferSelect)["country"][];
    limit: number;
  },
) => {
  // Spelled as the index's expression, so a page is an index range.
  const orderDate = sql`coalesce(${decisions.decisionDate}, '-infinity'::date)`;
  const resume = (() => {
    switch (order.type) {
      case "id":
        return order.afterId === undefined
          ? undefined
          : gt(decisions.id, order.afterId);
      case "decision_date":
        return order.after === undefined
          ? undefined
          : sql`(${orderDate}, ${decisions.id}) > (${order.after.date}::date, ${order.after.id}::uuid)`;
      default:
        order satisfies never;
        return panic(`Unhandled walk order: ${String(order)}`);
    }
  })();
  const candidates = await tx
    .select({
      documentId: decisions.id,
      sourceId: decisions.sourceId,
      sourceDescriptor: caseLawSources.descriptor,
      orderDate: sql<string>`${orderDate}::text`,
    })
    .from(decisions)
    .innerJoin(caseLawSources, eq(caseLawSources.id, decisions.sourceId))
    .where(
      and(
        resume,
        caseLawWalkCountryCondition(decisions.country, {
          countries,
          excludedCountries,
        }),
      ),
    )
    .orderBy(() => [
      ...(order.type === "id"
        ? [asc(decisions.id)]
        : [asc(orderDate), asc(decisions.id)]),
    ])
    .limit(limit)
    .for("key share", { of: caseLawSources });
  recordCaseLawSourceLocks(
    tx,
    candidates.map(({ sourceId }) => sourceId),
    "key share",
  );
  return candidates;
};

/**
 * The legislation half of `lockCaseLawBootstrapCandidateSources`. `countries`
 * null reads every country.
 */
export const lockLegislationBootstrapCandidateSources = async (
  tx: Transaction,
  {
    sources,
    afterId,
    countries,
    limit,
  }: {
    sources: typeof legislationSources;
    afterId: SafeId<"legislationDocument"> | undefined;
    countries: readonly string[] | null;
    limit: number;
  },
) =>
  await tx
    .select({
      documentId: legislationDocuments.id,
      sourceId: legislationDocuments.sourceId,
      sourceDescriptor: sources.descriptor,
    })
    .from(legislationDocuments)
    .innerJoin(sources, eq(sources.id, legislationDocuments.sourceId))
    .where(
      and(
        afterId === undefined
          ? undefined
          : gt(legislationDocuments.id, afterId),
        countries === null
          ? undefined
          : inArray(legislationDocuments.country, [...countries]),
      ),
    )
    .orderBy(asc(legislationDocuments.id))
    .limit(limit)
    .for("key share", { of: sources });

/** The legislation half of `lockCaseLawProjectionRepairSources`. */
export const lockLegislationProjectionRepairSources = async (
  tx: Transaction,
  {
    sources,
    documentIds,
  }: {
    sources: typeof legislationSources;
    documentIds: readonly SafeId<"legislationDocument">[];
  },
) =>
  await tx
    .select({
      documentId: legislationDocuments.id,
      sourceId: sources.id,
      sourceDescriptor: sources.descriptor,
    })
    .from(sources)
    .innerJoin(
      legislationDocuments,
      eq(legislationDocuments.sourceId, sources.id),
    )
    .where(inArray(legislationDocuments.id, [...documentIds]))
    .orderBy(asc(sources.id), asc(legislationDocuments.id))
    .limit(documentIds.length)
    .for("share", { of: sources });

/**
 * Source policy is already locked; acquire legislation canonical rows in id
 * order. The caller reads their canonical columns under these locks.
 */
export const lockLegislationProjectionRepairRows = async (
  tx: Transaction,
  {
    sourceIds,
    documentIds,
  }: {
    sourceIds: readonly SafeId<"legislationSource">[];
    documentIds: readonly SafeId<"legislationDocument">[];
  },
) =>
  await tx
    .select({
      documentId: legislationDocuments.id,
      sourceId: legislationDocuments.sourceId,
    })
    .from(legislationDocuments)
    .where(
      and(
        inArray(legislationDocuments.sourceId, [...sourceIds]),
        inArray(legislationDocuments.id, [...documentIds]),
      ),
    )
    .orderBy(asc(legislationDocuments.id))
    .limit(documentIds.length)
    .for("update");

/** Source policy is already locked; acquire canonical rows in id order. */
export const lockCaseLawProjectionRepairRows = async (
  tx: Transaction,
  { decisions, sourceIds, decisionIds }: CaseLawProjectionRepairRowsOptions,
) =>
  await tx
    .select(caseLawProjectionCanonicalColumns(decisions))
    .from(decisions)
    .where(
      and(
        inArray(decisions.sourceId, [...sourceIds]),
        inArray(decisions.id, [...decisionIds]),
      ),
    )
    .orderBy(asc(decisions.id))
    .limit(decisionIds.length)
    .for("update");

/**
 * Retain identifier inputs until the matching canonical batch commits. Each
 * decision's are read up to one past the stored cap, bounded per decision
 * rather than per batch, so a decision over the cap is the only one whose
 * read it cuts short. A row lock cannot sit beside a window function, so
 * the ranking is a subquery and the lock takes the identifier rows it names.
 */
export const lockCaseLawProjectionRepairIdentifiers = async (
  tx: Transaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
) => {
  const identifiers = caseLawDecisionIdentifiers;
  const perDecision = CORPUS_PROJECTION_IDENTIFIER_READ_PER_DECISION;
  const ranked = tx
    .select({
      decisionId: identifiers.decisionId,
      type: identifiers.type,
      normalizedValue: identifiers.normalizedValue,
      rank: sql<number>`row_number() OVER (PARTITION BY ${identifiers.decisionId} ORDER BY ${identifiers.type}, ${identifiers.value}, ${identifiers.normalizedValue})`.as(
        "identifier_rank",
      ),
    })
    .from(identifiers)
    .where(inArray(identifiers.decisionId, [...decisionIds]))
    .as("ranked_identifiers");
  return await tx
    .select({
      decisionId: identifiers.decisionId,
      type: identifiers.type,
      value: identifiers.value,
    })
    .from(identifiers)
    .innerJoin(
      ranked,
      and(
        eq(ranked.decisionId, identifiers.decisionId),
        eq(ranked.type, identifiers.type),
        // The ranked copy of this very row: the same stored key.
        sameStoredCaseNumberKeySql(
          ranked.normalizedValue,
          identifiers.normalizedValue,
        ),
      ),
    )
    .where(lte(ranked.rank, perDecision))
    .orderBy(
      asc(identifiers.decisionId),
      asc(identifiers.type),
      asc(identifiers.value),
    )
    .limit(decisionIds.length * perDecision)
    .for("share", { of: identifiers });
};

// A deletion must check the complete set of layouts, even when a matter
// exceeds the current view creation limit.
export const lockWorkspaceViewsForRemoval = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
) =>
  await tx
    .select({
      id: workspaceViews.id,
      layoutType: workspaceViews.layout,
    })
    .from(workspaceViews)
    .where(eq(workspaceViews.workspaceId, workspaceId))
    .for("update");

/** Locks one workspace view row for single-view update or layout conversion. */
export const lockWorkspaceView = async (
  tx: Transaction,
  {
    workspaceId,
    viewId,
  }: {
    workspaceId: SafeId<"workspace">;
    viewId: SafeId<"workspaceView">;
  },
) => {
  const [view] = await tx
    .select()
    .from(workspaceViews)
    .where(
      and(
        eq(workspaceViews.workspaceId, workspaceId),
        eq(workspaceViews.id, viewId),
      ),
    )
    .limit(1)
    .for("update");

  return view;
};

/** Lock in stable ID order, including a sentinel past the creation cap. */
export const lockEntityViewsForReorder = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
  limit: number,
) =>
  await lockRowsForWrite({
    table: entityViews,
    query: tx
      .select({ id: entityViews.id, position: entityViews.position })
      .from(entityViews)
      .where(
        and(
          eq(entityViews.organizationId, organizationId),
          eq(entityViews.userId, userId),
        ),
      )
      .orderBy(entityViews.id)
      .limit(limit),
  });

/** The immutable key also breaks ties in the document-type list. */
export const lockDocumentTypesForReorder = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  limit: number,
) =>
  await lockRowsForWrite({
    table: documentTypes,
    query: tx
      .select({ id: documentTypes.id, position: documentTypes.sortOrder })
      .from(documentTypes)
      .where(eq(documentTypes.organizationId, organizationId))
      .orderBy(documentTypes.key)
      .limit(limit),
  });

/**
 * Locks every view in a workspace in ascending primary-key order and pins the
 * subsequent reorder update to the exact rows locked.
 */
export const lockWorkspaceViewsForReorder = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
  limit: number,
) =>
  await lockRowsForWrite({
    table: workspaceViews,
    query: tx
      .select({
        id: workspaceViews.id,
        position: workspaceViews.position,
        layout: workspaceViews.layout,
      })
      .from(workspaceViews)
      .where(eq(workspaceViews.workspaceId, workspaceId))
      .orderBy(workspaceViews.id)
      .limit(limit),
  });
/**
 * Locks a chat run log header row for an exclusive batch append, returning all
 * fields needed for budget checking and reference-summary advancement in one
 * statement.
 */
export const lockChatRunLogForAppend = async (
  tx: Transaction,
  {
    organizationId,
    runId,
  }: { organizationId: SafeId<"organization">; runId: string },
) => {
  const [log] = await tx
    .select({
      bytesUsed: chatRunLogs.bytesUsed,
      closedAt: chatRunLogs.closedAt,
      nextSeq: chatRunLogs.nextSeq,
      referenceSummary: chatRunLogs.referenceSummary,
      turnId: chatRunLogs.turnId,
    })
    .from(chatRunLogs)
    .where(
      and(
        eq(chatRunLogs.organizationId, organizationId),
        eq(chatRunLogs.runId, runId),
      ),
    )
    .for("update")
    .limit(1);
  return log;
};

/** Serialize matter grants and removals with revocation on the approval row. */
export const lockSharedMailboxSender = async (
  tx: Transaction,
  {
    organizationId,
    senderId,
  }: {
    organizationId: SafeId<"organization">;
    senderId: SafeId<"correspondenceAllowedSender">;
  },
) =>
  (
    await tx
      .select({
        id: correspondenceAllowedSenders.id,
        scope: correspondenceAllowedSenders.scope,
        revokedAt: correspondenceAllowedSenders.revokedAt,
      })
      .from(correspondenceAllowedSenders)
      .where(
        and(
          eq(correspondenceAllowedSenders.id, senderId),
          eq(correspondenceAllowedSenders.organizationId, organizationId),
          eq(correspondenceAllowedSenders.kind, "shared_mailbox"),
        ),
      )
      .for("update")
  ).at(0);

/** Hold the citing skill and exact passage through publication. A coalesced
 * save can replace the passages without changing the revision identity. */
export const lockSkillCitation = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  citationId: string,
) =>
  await tx
    .select({ name: agentSkills.name })
    .from(agentSkills)
    .innerJoin(
      citations,
      and(
        eq(citations.skillId, agentSkills.id),
        eq(citations.organizationId, agentSkills.organizationId),
      ),
    )
    .where(
      and(
        eq(citations.organizationId, organizationId),
        eq(citations.id, citationId),
      ),
    )
    .for("share");

/** Serialize resolution and deletion on the comment. Locking the parent
 * would require skill write access even from an ordinary comment author. */
export const lockSkillComment = async (
  tx: Transaction,
  {
    organizationId,
    skillId,
    commentId,
  }: {
    organizationId: SafeId<"organization">;
    skillId: SafeId<"agentSkill">;
    commentId: SafeId<"agentSkillComment">;
  },
) =>
  (
    await tx
      .select({
        id: agentSkillComments.id,
        authorId: agentSkillComments.authorId,
        revisionId: agentSkillComments.revisionId,
        proposalId: agentSkillComments.proposalId,
        resolvedAt: agentSkillComments.resolvedAt,
        resolvedBy: agentSkillComments.resolvedBy,
      })
      .from(agentSkillComments)
      .where(
        and(
          eq(agentSkillComments.organizationId, organizationId),
          eq(agentSkillComments.skillId, skillId),
          eq(agentSkillComments.id, commentId),
        ),
      )
      .limit(1)
      .for("update")
  ).at(0);

// A property removal cascades to its columns. Hold the key until the
// binding commits, including when a duplicate returns the existing ID.
export const lockListColumnProperty = async ({
  tx,
  workspaceId,
  propertyId,
}: {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  propertyId: SafeId<"property">;
}) =>
  (
    await tx
      .select({ id: properties.id })
      .from(properties)
      .where(
        and(
          eq(properties.workspaceId, workspaceId),
          eq(properties.id, propertyId),
        ),
      )
      .for("key share")
  ).at(0);

/**
 * Keeps the columns a transfer writes into until its values are stored; false
 * when one of them is gone or being deleted. A deletion takes the columns of a
 * pair in its own order, so waiting for it here could deadlock.
 */
export const lockTransferTargetColumns = async ({
  tx,
  workspaceId,
  propertyIds,
}: {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  propertyIds: readonly SafeId<"property">[];
}) => {
  const held = await tx
    .select({ id: properties.id })
    .from(properties)
    .where(
      and(
        eq(properties.workspaceId, workspaceId),
        inArray(properties.id, [...propertyIds]),
      ),
    )
    .orderBy(asc(properties.id))
    .limit(propertyIds.length)
    .for("key share", { skipLocked: true });
  return held.length === propertyIds.length;
};

/** Capture the values a list edit will replace after competing edits commit. */
export const lockLegalListForUpdate = async (tx: Transaction, target: SQL) =>
  (
    await tx
      .select({
        id: legalLists.id,
        name: legalLists.name,
        description: legalLists.description,
        status: legalLists.status,
      })
      .from(legalLists)
      .where(target)
      .for("update")
  ).at(0);

/** The skill precedes its proposals in both interactive and deferred decisions. */
/** A list item's type, held until the detail that type allows is stored. */
export const shareListItemType = async (
  tx: Transaction,
  {
    itemEntityId,
    listId,
    workspaceId,
  }: {
    itemEntityId: SafeId<"entity">;
    listId: SafeId<"legalList">;
    workspaceId: SafeId<"workspace">;
  },
) =>
  (
    await tx
      .select({ listItemType: entities.listItemType })
      .from(legalListItems)
      .innerJoin(
        entities,
        and(
          eq(entities.id, legalListItems.entityId),
          eq(entities.workspaceId, legalListItems.workspaceId),
        ),
      )
      .where(
        and(
          eq(legalListItems.entityId, itemEntityId),
          eq(legalListItems.listId, listId),
          eq(legalListItems.workspaceId, workspaceId),
        ),
      )
      .limit(1)
      .for("share", { of: entities })
  ).at(0);

export const lockListItemDetails = async (
  tx: Transaction,
  {
    itemEntityId,
    workspaceId,
  }: {
    itemEntityId: SafeId<"entity">;
    workspaceId: SafeId<"workspace">;
  },
) =>
  (
    await tx
      .select()
      .from(legalListFactDetails)
      .where(
        and(
          eq(legalListFactDetails.itemEntityId, itemEntityId),
          eq(legalListFactDetails.workspaceId, workspaceId),
        ),
      )
      .limit(1)
      .for("update")
  ).at(0);

export const lockSkillProposal = async (
  tx: Transaction,
  predicate: SQL | undefined,
) =>
  (
    await tx
      .select()
      .from(agentSkillProposals)
      .where(predicate)
      .limit(1)
      .for("update")
  ).at(0);

/**
 * An organization's law suggestions that wait for a computer, for the UPDATE
 * that moves them: locked in one order, as `lockLawDraftsInOrder` locks them,
 * two such writers cannot block each other.
 */
export const waitingLawDraftsInOrder = (
  tx: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
  /** Which of them, or one more beside them; every waiting one by default. */
  which: { only?: SQL; and?: SafeId<"signal"> } = {},
) =>
  tx
    .select({ signalId: agentSkillLawJobs.signalId })
    .from(agentSkillLawJobs)
    .where(
      and(
        eq(agentSkillLawJobs.organizationId, organizationId),
        or(
          and(isNotNull(agentSkillLawJobs.waitsUntil), which.only),
          which.and === undefined
            ? undefined
            : eq(agentSkillLawJobs.signalId, which.and),
        ),
      ),
    )
    // SAFETY: the rows stay inside the enclosing UPDATE, which moves all of them.
    // oxlint-disable-next-line require-query-limit/require-query-limit -- the enclosing UPDATE moves every waiting draft; see SAFETY above
    .orderBy(asc(agentSkillLawJobs.signalId))
    .for("update");

/** Locks up to `limit` law suggestions `predicate` admits, in that order. */
export const lockLawDraftsInOrder = async (
  tx: Transaction,
  predicate: SQL | undefined,
  limit: number,
) =>
  await tx
    .select({ signalId: agentSkillLawJobs.signalId })
    .from(agentSkillLawJobs)
    .where(predicate)
    .orderBy(asc(agentSkillLawJobs.signalId))
    .limit(limit)
    .for("update");

/** Keep the existing per-package key shared by replacement, rename and deletion. */
export const lockStyleSetForEdit = async (
  tx: ExecuteTransaction,
  styleSetId: SafeId<"styleSet">,
) => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${styleSetId}))`);
};

const SKILL_TEAM_CAP_LOCK_NAMESPACE = 0x53_4b_54_4d;
const SKILL_USER_CAP_LOCK_NAMESPACE = 0x53_4b_55_53;

type SkillOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};
const personalSkillKey = ({ organizationId, userId }: SkillOwner) =>
  sql`${SKILL_USER_CAP_LOCK_NAMESPACE}, hashtext(${`${organizationId}:${userId}`})`;

/** Membership creation must never queue behind an install or take the team lock. */
export const tryLockPersonalSkillCapacity = (owner: SkillOwner) =>
  sql<boolean>`pg_try_advisory_xact_lock(${personalSkillKey(owner)})`;

// Take the organization lock before the personal lock. Private skills only
// need the latter. Keep both keys stable across installations and authoring.
export const lockSkillCapacity = async (
  tx: ExecuteTransaction,
  {
    organizationId,
    userId,
    scope,
  }: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    scope: AgentSkillScope;
  },
) => {
  if (scope === "team") {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${SKILL_TEAM_CAP_LOCK_NAMESPACE}, hashtext(${organizationId}))`,
    );
  }
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${personalSkillKey({ organizationId, userId })})`,
  );
};

export const lockSkillForPublication = async (
  tx: Transaction,
  id: { id: SafeId<"agentSkill">; organizationId: SafeId<"organization"> },
) =>
  (
    await withAggregateRowQuery({
      aggregate: "agentSkill",
      id,
      mode: "update",
      select: (lockTx) =>
        lockTx
          .select({
            id: agentSkills.id,
            organizationId: agentSkills.organizationId,
            body: agentSkills.body,
          })
          .from(agentSkills),
      tx,
    })
  ).rows.at(0);

export const lockSkillsForCitationBackfill = async (
  tx: Transaction,
  ids: SafeId<"agentSkill">[],
) =>
  await lockRowsForWrite({
    table: agentSkills,
    query: tx
      .select({ id: agentSkills.id })
      .from(agentSkills)
      .where(inArray(agentSkills.id, ids))
      .orderBy(asc(agentSkills.id))
      .limit(ids.length),
  });

/** Serialize metadata comparisons with edits without loading the template manifest. */
export const lockTemplateForMetadataEdit = async (
  tx: Transaction,
  {
    organizationId,
    templateId,
  }: {
    organizationId: SafeId<"organization">;
    templateId: SafeId<"template">;
  },
) =>
  await lockRowsForWrite({
    table: templates,
    mode: "no key update",
    query: tx
      .select({
        id: templates.id,
        s3Key: templates.s3Key,
        currentVersion: templates.currentVersion,
        fieldCount: templates.fieldCount,
        updatedAt: templates.updatedAt,
        name: templates.name,
        categoryId: templates.categoryId,
        tags: templates.tags,
        languages: templates.languages,
        whenToUse: templates.whenToUse,
        whenNotToUse: templates.whenNotToUse,
      })
      .from(templates)
      .where(
        and(
          eq(templates.id, templateId),
          eq(templates.organizationId, organizationId),
        ),
      )
      .limit(1),
  });

export const desktopEditClosureColumns = () => ({
  id: desktopEditSessions.id,
  workspaceId: desktopEditSessions.workspaceId,
  checkpointFileId: desktopEditSessions.checkpointFileId,
  checkpointSizeBytes: desktopEditSessions.checkpointSizeBytes,
  fileType: desktopEditSessions.fileType,
});

/** Hold the exact checkpoint through offboarding and its cleanup handoff. */
export const lockMemberDesktopEditPage = async (
  tx: Transaction,
  where: SQL | undefined,
) =>
  await readCapped(
    tx
      .select(desktopEditClosureColumns())
      .from(desktopEditSessions)
      .where(where ?? panic("A desktop session page must identify its member"))
      .orderBy(desktopEditSessions.id)
      .for("update"),
    LIMITS.memberRemovalCleanupBatchSize,
  );

/**
 * Hold every edit of these documents, before the documents themselves: saving
 * an edit takes the same locks in this order. One begun in between is locked
 * when it is ended.
 */
export const lockEditsBeforeDocuments = async (
  tx: Transaction,
  {
    workspaceId,
    entityIds,
  }: {
    workspaceId: SafeId<"workspace">;
    entityIds: readonly SafeId<"entity">[];
  },
): Promise<void> => {
  if (entityIds.length === 0) {
    return;
  }
  // SAFETY: covers only the documents one deletion names, and an edit left out
  // by a cap would lose its text with the document.
  await tx
    .select({ id: desktopEditSessions.id })
    .from(desktopEditSessions)
    .where(
      and(
        eq(desktopEditSessions.workspaceId, workspaceId),
        inArray(desktopEditSessions.entityId, entityIds),
      ),
    )
    // oxlint-disable-next-line require-query-limit/require-query-limit -- every edit of the named documents must be held; see SAFETY above
    .orderBy(asc(desktopEditSessions.id))
    .for("update");
};

/** Hold the matter's open edits that an act is about to end. */
export const lockOpenDesktopEdits = async (
  tx: Transaction,
  { workspaceId, where }: { workspaceId: SafeId<"workspace">; where: SQL },
) =>
  // SAFETY: only the open edits of the documents or the version one request
  // names, and one left out by a cap would lose its text.
  await tx
    .select({
      ...desktopEditClosureColumns(),
      entityId: desktopEditSessions.entityId,
      createdBy: desktopEditSessions.createdBy,
      savedAt: desktopEditSessions.checkpointUpdatedAt,
      hash: desktopEditSessions.checkpointSha256Hex,
    })
    .from(desktopEditSessions)
    .where(
      and(
        eq(desktopEditSessions.workspaceId, workspaceId),
        lifecycleIs(desktopEditSessions.status, "open"),
        where,
      ),
    )
    // oxlint-disable-next-line require-query-limit/require-query-limit -- every open edit must end; see SAFETY above
    .orderBy(asc(desktopEditSessions.id))
    .for("update");

/** Lock the oldest matching session before a handoff, reopen or publication. */
export const lockDesktopEditSession = async (
  tx: Pick<Transaction, "select">,
  where: SQL | undefined,
) =>
  editOnDocument(
    (
      await tx
        .select()
        .from(desktopEditSessions)
        .where(
          where ?? panic("A desktop session lock must identify its target"),
        )
        .orderBy(desktopEditSessions.createdAt)
        .limit(1)
        .for("update")
    ).at(0),
  );

/**
 * Hold a session open against its end while a row that points at it is
 * written. Saves and finishes lock the session before its suggestions, so a
 * writer of both takes this first.
 */
export const shareDesktopEditSession = async (
  tx: Pick<Transaction, "select">,
  where: SQL | undefined,
) =>
  (
    await tx
      .select({ id: desktopEditSessions.id })
      .from(desktopEditSessions)
      .where(where ?? panic("A desktop session lock must identify its target"))
      .limit(1)
      .for("key share")
  ).at(0);

/**
 * Lock a document's suggestions in id order, after its edit session's or its
 * entity's lock.
 */
export const lockDocxSuggestions = async (
  tx: Pick<Transaction, "select">,
  where: SQL | undefined,
  limit: number,
) =>
  await tx
    .select({
      id: docxSuggestions.id,
      status: docxSuggestions.status,
      appliedMode: docxSuggestions.appliedMode,
      draftHeldAt: docxSuggestions.draftHeldAt,
      originReviewFindingId: docxSuggestions.originReviewFindingId,
    })
    .from(docxSuggestions)
    .where(where ?? panic("A suggestion lock must identify its rows"))
    .orderBy(docxSuggestions.id)
    .limit(limit)
    .for("update");

export const lockRereadRunTx = async (
  tx: Pick<Transaction, "select">,
  runId: SafeId<"caseLawRereadRun">,
) => {
  const [owner] = await tx
    .select({ sourceId: caseLawRereadRuns.sourceId })
    .from(caseLawRereadRuns)
    .where(eq(caseLawRereadRuns.id, runId));
  if (!owner) {
    return undefined;
  }
  await lockCaseLawSourceRows({
    tx,
    sourceIds: [owner.sourceId],
    strength: "update",
  });
  return (
    await tx
      .select()
      .from(caseLawRereadRuns)
      .where(eq(caseLawRereadRuns.id, runId))
      .for("update")
  ).at(0);
};

/** Lock after the decision, in the same order as removal and withdrawal. */
export const lockPendingReplacementTx = async (
  tx: Pick<Transaction, "select">,
  {
    sourceId,
    decisionId,
    item,
  }: {
    sourceId: SafeId<"caseLawSource">;
    decisionId: SafeId<"caseLawDecision">;
    item: { runId: SafeId<"caseLawRereadRun">; seq: number; leaseUntil?: Date };
  },
) =>
  (await lockRereadRunTx(tx, item.runId))?.status === "active" &&
  (
    await tx
      .select({ seq: caseLawRereadItems.seq })
      .from(caseLawRereadItems)
      .innerJoin(
        caseLawRereadRuns,
        eq(caseLawRereadRuns.id, caseLawRereadItems.runId),
      )
      .where(
        and(
          eq(caseLawRereadItems.runId, item.runId),
          eq(caseLawRereadItems.seq, item.seq),
          eq(caseLawRereadItems.decisionId, decisionId),
          item.leaseUntil
            ? and(
                eq(caseLawRereadItems.leaseUntil, item.leaseUntil),
                sql`${caseLawRereadItems.leaseUntil} > clock_timestamp()`,
              )
            : isNull(caseLawRereadItems.leaseUntil),
          eq(caseLawRereadItems.state, "pending"),
          eq(caseLawRereadRuns.sourceId, sourceId),
          isNotNull(caseLawRereadRuns.sealedAt),
        ),
      )
      .limit(1)
      .for("update", { of: caseLawRereadItems })
  ).length === 1;

/**
 * Lock re-read items holding a kept prior-row snapshot for the given decisions
 * in deterministic `(run_id, seq)` order — matching the decision-mark trigger
 * so concurrent erasures, withdrawals, and triggers never deadlock across runs.
 */
export const lockRereadItemsForClearTx = async (
  tx: Pick<Transaction, "select">,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  limit = 1000,
) =>
  decisionIds.length === 0
    ? []
    : await tx
        .select({
          runId: caseLawRereadItems.runId,
          seq: caseLawRereadItems.seq,
        })
        .from(caseLawRereadItems)
        .where(
          and(
            inArray(caseLawRereadItems.decisionId, decisionIds),
            isNotNull(caseLawRereadItems.priorSnapshot),
          ),
        )
        .orderBy(asc(caseLawRereadItems.runId), asc(caseLawRereadItems.seq))
        .limit(limit)
        .for("update");

/**
 * Lock one bounded batch of expired re-read item snapshots for background
 * cleanup using `FOR UPDATE SKIP LOCKED` so expiration never blocks or
 * deadlocks against concurrent erasure, withdrawal, or decision-mark triggers.
 */
export const lockExpiredRereadItemsForClearTx = async (
  tx: Pick<Transaction, "select">,
  candidates: SQL,
  limit: number,
) =>
  await tx
    .select({
      runId: caseLawRereadItems.runId,
      seq: caseLawRereadItems.seq,
    })
    .from(caseLawRereadItems)
    .where(
      and(
        candidates,
        isNotNull(caseLawRereadItems.priorSnapshot),
        sql`${caseLawRereadItems.priorExpiresAt} <= now()`,
      ),
    )
    .orderBy(
      asc(caseLawRereadItems.priorExpiresAt),
      asc(caseLawRereadItems.runId),
      asc(caseLawRereadItems.seq),
    )
    .limit(limit)
    .for("update", { skipLocked: true });

/** A column definition is edited under the workspace lifecycle lock. */
export const lockPropertyForUpdate = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
  propertyId: SafeId<"property">,
) =>
  await tx
    .select({
      id: properties.id,
      updatedAt: properties.updatedAt,
      name: properties.name,
      content: properties.content,
      tool: properties.tool,
      kinds: properties.kinds,
      role: properties.role,
      status: properties.status,
      playbookSourceId: properties.playbookSourceId,
    })
    .from(properties)
    .where(
      and(
        eq(properties.id, propertyId),
        eq(properties.workspaceId, workspaceId),
      ),
    )
    .for("update");

/** Any span can identify the mark. Lock the whole group in stable order. */
export const lockAnnotationForUpdate = async (
  tx: Transaction,
  target: SQL | undefined,
) => {
  const result = await readBounded(
    tx
      .select({
        id: legalReaderAnnotations.id,
        updatedAt: legalReaderAnnotations.updatedAt,
      })
      .from(legalReaderAnnotations)
      .where(target ?? panic("Annotation identity is required"))
      .orderBy(legalReaderAnnotations.id)
      .for("update"),
    READER_ANNOTATION_MAX_SPANS,
  );
  if (result.type === "overflow") {
    return panic("Annotation exceeds the maximum number of spans");
  }
  const ids = result.rows.map(({ id }) => id);
  return {
    rows: result.rows,
    where: (narrow?: SQL) =>
      and(inArray(legalReaderAnnotations.id, ids), narrow),
  };
};

/** Serializes default/archive mutations on a seller profile's settlement accounts. */
export const lockSellerProfileSettlementAccounts = async (
  tx: Transaction,
  sellerProfileId: SafeId<"sellerProfile">,
): Promise<void> => {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${sellerProfileId}, 0))`,
  );
};

/** Locks one active operating settlement account row for update. */
export const lockActiveSettlementAccount = async (
  tx: Transaction,
  {
    organizationId,
    sellerProfileId,
    settlementAccountId,
  }: {
    organizationId: SafeId<"organization">;
    sellerProfileId: SafeId<"sellerProfile">;
    settlementAccountId: SafeId<"settlementAccount">;
  },
) => {
  const rows = await tx
    .select()
    .from(settlementAccounts)
    .where(
      and(
        eq(settlementAccounts.id, settlementAccountId),
        eq(settlementAccounts.sellerProfileId, sellerProfileId),
        eq(settlementAccounts.organizationId, organizationId),
        isNull(settlementAccounts.archivedAt),
      ),
    )
    .limit(1)
    .for("update");
  return rows.at(0);
};
