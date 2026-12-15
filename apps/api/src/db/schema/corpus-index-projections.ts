import type { SQLWrapper } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  CORPUS_FAMILIES,
  CORPUS_INDEX_GENERATION_MAX_LENGTH,
} from "@/api/lib/legal-search/corpus-generation-contract";
import {
  CORPUS_INDEX_APPEND_DELIVERIES,
  CORPUS_INDEX_APPEND_FAULTS,
  CORPUS_INDEX_DESIRED_ACTIONS,
  CORPUS_INDEX_DOCUMENT_COUNT_REQUIRED_INTENT_STATUSES,
  CORPUS_INDEX_INTENT_STATUSES,
  CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS,
  CORPUS_INDEX_PROJECTION_APPEND_MODES,
  CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL,
  CORPUS_INDEX_PROJECTION_FAILURE_KINDS,
  CORPUS_INDEX_PROJECTION_UNCHARGED_RETRY_FAILURE_KINDS,
  CORPUS_INDEX_PROJECTION_WORK_STATUSES,
} from "@/api/lib/legal-search/corpus-index-projection-contract";
import {
  corpusIndexProjectionAppendIsUnblocked,
  corpusIndexProjectionAppendRequestCapIsValid,
  corpusIndexProjectionErasureIsPending,
  corpusIndexProjectionIsAbsent,
  corpusIndexProjectionIsBlocked,
  corpusIndexProjectionNeedsWork,
  corpusIndexProjectionOutstandingIndexPredicate,
  corpusIndexProjectionProducesAppend,
  corpusIndexProjectionRevisionDeleteIsUnproven,
} from "@/api/lib/legal-search/corpus-index-projection-sql";

import {
  caseLawIngestionOnlyPolicies,
  globalCaseLawPolicies,
  publicLawReaderPolicies,
  pUuid,
  type SafeId,
  sql,
  timestamptz,
} from "./common";
import { corpusIndexGenerations } from "./corpus-index-generations";

const sqlValues = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql.raw(","),
  );

/**
 * One immutable Quickwit append attempt. Its UUID is written into every
 * passage as `projection_revision`, so cleanup can delete this attempt without
 * touching a later append whose content fingerprint happens to be identical.
 */
export const corpusIndexProjectionIntents = p.pgTable(
  "corpus_index_projection_intents",
  {
    id: pUuid<"corpusIndexProjectionIntent">().primaryKey(),
    family: p.text({ enum: CORPUS_FAMILIES }).notNull(),
    generation: p
      .varchar({ length: CORPUS_INDEX_GENERATION_MAX_LENGTH })
      .notNull(),
    entityId: p.uuid("entity_id").notNull(),
    epoch: p.bigint({ mode: "bigint" }).notNull(),
    fingerprint: p.varchar({ length: 64 }).notNull(),
    indexId: p.varchar("index_id", { length: 64 }).notNull(),
    status: p.text({ enum: CORPUS_INDEX_INTENT_STATUSES }).notNull(),
    leaseToken: p.uuid("lease_token"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    appendStartedAt: timestamptz("append_started_at"),
    /**
     * How the started revision travels to the engine
     * (`CORPUS_INDEX_APPEND_DELIVERIES`). Set with the start and immutable
     * from then on; a reservation carries the default until it starts.
     */
    appendDelivery: p
      .text("append_delivery", { enum: CORPUS_INDEX_APPEND_DELIVERIES })
      .default("ingest_api")
      .notNull(),
    /**
     * The request an offline revision travels in: one indexer file, started
     * in one or more transactions. Null for an ingest request, whose
     * transaction is its request. Set with the start and immutable from then
     * on; the revisions carrying one identity are exactly the ones delivered
     * together.
     */
    appendRequestId: p.uuid("append_request_id"),
    appendRequestRevisionCount: p.integer("append_request_revision_count"),
    appendCommittedAt: timestamptz("append_committed_at"),
    /**
     * What a failure of a committed offline revision is charged to
     * (`CORPUS_INDEX_APPEND_FAULTS`), written with its commit by the record or
     * the expired-lease sweep. Every prover and the offline request cap read
     * it. Null on every ingest revision and on an offline one not committed.
     */
    appendFault: p.text("append_fault", { enum: CORPUS_INDEX_APPEND_FAULTS }),
    expectedDocumentCount: p.integer("expected_document_count"),
    appliedAt: timestamptz("applied_at"),
    appendPublishBarrierAt: timestamptz("append_publish_barrier_at"),
    cleanupNotBefore: timestamptz("cleanup_not_before"),
    cleanupStartedAt: timestamptz("cleanup_started_at"),
    deleteOpstamp: p.bigint("delete_opstamp", { mode: "bigint" }),
    /**
     * The metastore's creation instant for the delete task the opstamp
     * identifies. Settlement proves the delete against the splits that were
     * published no later than this, so it is engine-issued state, not a local
     * transition timestamp, and it is paired with the opstamp by a check.
     */
    deleteTaskCreatedAt: timestamptz("delete_task_created_at"),
    settledAt: timestamptz("settled_at"),
    cancelledAt: timestamptz("cancelled_at"),
    cleanupAttempts: p.integer("cleanup_attempts").default(0).notNull(),
    /**
     * Deletes issued again because revisions they targeted were written after
     * them. Bounded: at the limit the revisions stall instead.
     */
    deleteReissues: p.integer("delete_reissues").default(0).notNull(),
    lastError: p.varchar("last_error", { length: 2048 }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p
      .foreignKey({
        name: "corpus_index_projection_intents_generation_fk",
        columns: [t.family, t.generation],
        foreignColumns: [
          corpusIndexGenerations.family,
          corpusIndexGenerations.generation,
        ],
      })
      .onDelete("restrict"),
    p
      .uniqueIndex("corpus_index_projection_intents_append_epoch_uidx")
      .on(t.family, t.generation, t.entityId, t.epoch)
      .where(corpusIndexProjectionProducesAppend(t.status)),
    p
      .uniqueIndex("corpus_index_projection_intents_identity_uidx")
      .on(
        t.id,
        t.family,
        t.generation,
        t.entityId,
        t.epoch,
        t.fingerprint,
        t.indexId,
      ),
    p
      .index("corpus_index_projection_intents_work_idx")
      .on(
        t.family,
        t.generation,
        t.status,
        t.cleanupNotBefore,
        t.leaseExpiresAt,
        t.createdAt,
      ),
    p
      .index("corpus_index_projection_intents_entity_idx")
      .on(t.family, t.generation, t.entityId, t.createdAt),
    // The append and erasure queues ask whether an entity still owes the index
    // an exact action. Keyed on the identity they probe and partial on the
    // answer, so the probe reads the outstanding revisions alone instead of
    // walking a revision history that only ever grows.
    p
      .index("corpus_index_projection_intents_outstanding_idx")
      .on(t.family, t.generation, t.entityId, t.epoch)
      .where(corpusIndexProjectionOutstandingIndexPredicate(t.status)),
    p
      .index("corpus_index_projection_intents_expired_lease_idx")
      .on(t.family, t.generation, t.status, t.leaseExpiresAt)
      .where(
        sql`${t.status} IN ('reserved', 'append_started', 'cleanup_started')`,
      ),
    p
      .index("corpus_index_projection_intents_cleanup_claim_idx")
      .on(
        t.family,
        t.generation,
        t.indexId,
        t.status,
        t.cleanupNotBefore,
        t.createdAt,
      )
      .where(sql`${t.status} = 'cleanup_pending'`),
    p
      .index("corpus_index_projection_intents_settlement_next_idx")
      .on(
        t.family,
        t.generation,
        t.indexId,
        t.status,
        t.cleanupStartedAt,
        t.createdAt,
      )
      .where(sql`${t.status} = 'cleanup_committed'`),
    p
      .index("corpus_index_projection_intents_settlement_batch_idx")
      .on(
        t.family,
        t.generation,
        t.indexId,
        t.status,
        t.deleteOpstamp,
        t.createdAt,
      )
      .where(sql`${t.status} = 'cleanup_committed'`),
    p
      .index("corpus_index_projection_intents_settled_census_idx")
      .on(t.family, t.generation, t.indexId, t.id)
      .where(sql`${t.status} = 'settled'`),
    // The revisions of one offline request, counted to learn how many were
    // delivered together and when the request first started.
    p
      .index("corpus_index_projection_intents_append_request_idx")
      .on(t.appendRequestId)
      .where(sql`${t.appendRequestId} IS NOT NULL`),
    // The latest offline start of a route, which a new holder of the route's
    // build waits out: one probe however long the revision history grows.
    p
      .index("corpus_index_projection_intents_offline_start_idx")
      .on(t.family, t.generation, t.indexId, t.appendStartedAt)
      .where(sql`${t.appendDelivery} = 'offline_indexer'`),
    // A route's revisions in flight (started, or committed and undecided):
    // whether an offline build of the route may call it drained, and when
    // the first of them becomes decidable, read without the generation's
    // other routes.
    p
      .index("corpus_index_projection_intents_route_in_flight_idx")
      .on(t.family, t.generation, t.indexId)
      .where(sql`${t.status} IN ('append_started', 'append_committed')`),
    // The absent census's other half: withdrawn revisions the engine must not
    // hold either, read beside the settled ones by the same page.
    p
      .index("corpus_index_projection_intents_withdrawn_census_idx")
      .on(t.family, t.generation, t.indexId, t.id)
      .where(sql`${t.status} = 'withdrawn'`),
    // The unknown-outcome census: ingest revisions whose request never
    // answered, queued for cleanup and not yet tried. Few at any time, so the
    // census never walks the rest of the cleanup queue. Keyed by barrier
    // within an index, so revisions not yet past their barrier end a page's
    // range instead of being read one by one.
    p
      .index("corpus_index_projection_intents_unknown_ingest_idx")
      .on(
        t.family,
        t.generation,
        t.indexId,
        t.appendPublishBarrierAt,
        t.cleanupNotBefore,
        t.id,
      )
      .where(
        sql`${t.status} = 'cleanup_pending' AND ${t.appendDelivery} = 'ingest_api' AND ${t.appendCommittedAt} IS NULL AND ${t.cleanupAttempts} = 0`,
      ),
    // The prover's claim: committed revisions of one index whose stored
    // barrier has passed, oldest barrier first.
    p
      .index("corpus_index_projection_intents_proof_idx")
      .on(t.family, t.generation, t.indexId, t.appendPublishBarrierAt)
      .where(sql`${t.status} = 'append_committed'`),
    // Revisions whose delete may have been issued and is not proven, oldest
    // claim first: the at-risk side of the unserved gauge, joined to the
    // states that still name them. Few rows at a time, however long the
    // revision history grows.
    p
      .index("corpus_index_projection_intents_delete_unproven_idx")
      .on(
        t.family,
        t.generation,
        sql`coalesce(${t.cleanupStartedAt}, ${t.updatedAt})`,
        t.id,
      )
      .where(corpusIndexProjectionRevisionDeleteIsUnproven(t)),
    p.check(
      "corpus_index_projection_intents_family_values",
      sql`${t.family} IN (${sqlValues(CORPUS_FAMILIES)})`,
    ),
    p.check(
      "corpus_index_projection_intents_status_values",
      sql`${t.status} IN (${sqlValues(CORPUS_INDEX_INTENT_STATUSES)})`,
    ),
    p.check(
      "corpus_index_projection_intents_append_delivery_values",
      sql`${t.appendDelivery} IN (${sqlValues(CORPUS_INDEX_APPEND_DELIVERIES)})`,
    ),
    // An offline delivery is chosen at the start, with the document count the
    // indexer's file holds for the revision, so an expired start can be proven
    // instead of cleaned up. It never holds its lease past the acceptance: its
    // committed form always carries the barrier it is proven after.
    p.check(
      "corpus_index_projection_intents_append_delivery_shape",
      sql`CASE ${t.appendDelivery}
        WHEN 'ingest_api' THEN ${t.appendRequestId} IS NULL
        WHEN 'offline_indexer' THEN
          ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendRequestId} IS NOT NULL
          AND ${t.appendRequestRevisionCount} IS NOT NULL
          AND ${t.appendRequestRevisionCount} BETWEEN 1 AND ${sql.raw(String(CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS))}
          AND ${t.expectedDocumentCount} IS NOT NULL
          AND (${t.appendCommittedAt} IS NULL OR ${t.appendPublishBarrierAt} IS NOT NULL)
        ELSE false
      END`,
    ),
    p.check(
      "corpus_index_projection_intents_append_fault_values",
      sql`${t.appendFault} IN (${sqlValues(CORPUS_INDEX_APPEND_FAULTS)})`,
    ),
    // An offline revision states what its failure costs from its commit on
    // (the commit instant is immutable); nothing else carries a fault.
    p.check(
      "corpus_index_projection_intents_append_fault_shape",
      sql`(${t.appendFault} IS NOT NULL) = (${t.appendDelivery} = 'offline_indexer' AND ${t.appendCommittedAt} IS NOT NULL)`,
    ),
    p.check(
      "corpus_index_projection_intents_epoch_positive",
      sql`${t.epoch} > 0`,
    ),
    p.check(
      "corpus_index_projection_intents_fingerprint_shape",
      sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "corpus_index_projection_intents_index_id_shape",
      sql`${t.indexId} ~ '^[a-z0-9_]+$'`,
    ),
    p.check(
      "corpus_index_projection_intents_lease_shape",
      sql`(${t.leaseToken} IS NULL) = (${t.leaseExpiresAt} IS NULL)`,
    ),
    p.check(
      "corpus_index_projection_intents_cleanup_attempts_nonnegative",
      sql`${t.cleanupAttempts} >= 0`,
    ),
    p.check(
      "corpus_index_projection_intents_delete_reissues_nonnegative",
      sql`${t.deleteReissues} >= 0`,
    ),
    p.check(
      "corpus_index_projection_intents_delete_opstamp_nonnegative",
      sql`${t.deleteOpstamp} IS NULL OR ${t.deleteOpstamp} >= 0`,
    ),
    // The status shape decides per status whether a delete receipt is on the
    // row; pairing the two receipt columns here keeps that one decision total
    // instead of restating it for the second column.
    p.check(
      "corpus_index_projection_intents_delete_receipt_paired",
      sql`(${t.deleteOpstamp} IS NULL) = (${t.deleteTaskCreatedAt} IS NULL)`,
    ),
    p.check(
      "corpus_index_projection_intents_expected_document_count_shape",
      sql`CASE
        WHEN ${t.status} IN (${sqlValues(CORPUS_INDEX_DOCUMENT_COUNT_REQUIRED_INTENT_STATUSES)}) THEN
          ${t.expectedDocumentCount} IS NOT NULL
          AND ${t.expectedDocumentCount} > 0
        WHEN ${t.expectedDocumentCount} IS NOT NULL THEN
          ${t.expectedDocumentCount} > 0
        ELSE true
      END`,
    ),
    p.check(
      "corpus_projection_intents_append_request_count_positive",
      sql`${t.appendRequestRevisionCount} IS NULL OR ${t.appendRequestRevisionCount} > 0`,
    ),
    // An `append_committed` revision either holds its lease and no barrier,
    // inside a writer that applies it in the same transaction, or is
    // lease-free with the barrier its recorded acceptance stored.
    p.check(
      "corpus_index_projection_intents_status_shape",
      sql`CASE ${t.status}
        WHEN 'reserved' THEN
          ${t.leaseToken} IS NOT NULL
          AND ${t.appendStartedAt} IS NULL
          AND ${t.appendCommittedAt} IS NULL
          AND ${t.appliedAt} IS NULL
          AND ${t.appendPublishBarrierAt} IS NULL
          AND ${t.cleanupNotBefore} IS NULL
          AND ${t.cleanupStartedAt} IS NULL
          AND ${t.deleteOpstamp} IS NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'append_started' THEN
          ${t.leaseToken} IS NOT NULL
          AND ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendCommittedAt} IS NULL
          AND ${t.appliedAt} IS NULL
          AND ${t.appendPublishBarrierAt} IS NULL
          AND ${t.cleanupNotBefore} IS NULL
          AND ${t.cleanupStartedAt} IS NULL
          AND ${t.deleteOpstamp} IS NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'append_committed' THEN
          (${t.leaseToken} IS NULL) = (${t.appendPublishBarrierAt} IS NOT NULL)
          AND ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendCommittedAt} IS NOT NULL
          AND ${t.appliedAt} IS NULL
          AND ${t.cleanupNotBefore} IS NULL
          AND ${t.cleanupStartedAt} IS NULL
          AND ${t.deleteOpstamp} IS NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'applied' THEN
          ${t.leaseToken} IS NULL
          AND ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendCommittedAt} IS NOT NULL
          AND ${t.appliedAt} IS NOT NULL
          AND ${t.cleanupNotBefore} IS NULL
          AND ${t.cleanupStartedAt} IS NULL
          AND ${t.deleteOpstamp} IS NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'cleanup_pending' THEN
          ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendPublishBarrierAt} IS NOT NULL
          AND ${t.cleanupNotBefore} IS NOT NULL
          AND ${t.cleanupStartedAt} IS NULL
          AND ${t.deleteOpstamp} IS NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'cleanup_started' THEN
          ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendPublishBarrierAt} IS NOT NULL
          AND ${t.cleanupNotBefore} IS NOT NULL
          AND ${t.cleanupStartedAt} IS NOT NULL
          AND ${t.deleteOpstamp} IS NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'cleanup_committed' THEN
          ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendPublishBarrierAt} IS NOT NULL
          AND ${t.cleanupNotBefore} IS NOT NULL
          AND ${t.cleanupStartedAt} IS NOT NULL
          AND ${t.deleteOpstamp} IS NOT NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'cleanup_stalled' THEN
          ${t.leaseToken} IS NULL
          AND ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendPublishBarrierAt} IS NOT NULL
          AND ${t.cleanupNotBefore} IS NOT NULL
          AND ${t.cleanupStartedAt} IS NOT NULL
          AND ${t.deleteOpstamp} IS NOT NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'settled' THEN
          ${t.leaseToken} IS NULL
          AND ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendPublishBarrierAt} IS NOT NULL
          AND ${t.cleanupNotBefore} IS NOT NULL
          AND ${t.cleanupStartedAt} IS NOT NULL
          AND ${t.deleteOpstamp} IS NOT NULL
          AND ${t.settledAt} IS NOT NULL
          AND ${t.cancelledAt} IS NULL
        WHEN 'cancelled' THEN
          ${t.leaseToken} IS NULL
          AND ${t.appendStartedAt} IS NULL
          AND ${t.appendCommittedAt} IS NULL
          AND ${t.appliedAt} IS NULL
          AND ${t.appendPublishBarrierAt} IS NULL
          AND ${t.cleanupNotBefore} IS NULL
          AND ${t.cleanupStartedAt} IS NULL
          AND ${t.deleteOpstamp} IS NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NOT NULL
        WHEN 'withdrawn' THEN
          ${t.leaseToken} IS NULL
          AND ${t.appendStartedAt} IS NOT NULL
          AND ${t.appendPublishBarrierAt} IS NOT NULL
          AND (
            (
              ${t.appendDelivery} = 'offline_indexer'
              AND ${t.appendCommittedAt} IS NOT NULL
              AND ${t.expectedDocumentCount} IS NOT NULL
            )
            OR (
              ${t.appendDelivery} = 'ingest_api'
              AND ${t.appendCommittedAt} IS NULL
            )
          )
          AND ${t.appliedAt} IS NULL
          AND ${t.cleanupNotBefore} IS NULL
          AND ${t.cleanupStartedAt} IS NULL
          AND ${t.deleteOpstamp} IS NULL
          AND ${t.settledAt} IS NULL
          AND ${t.cancelledAt} IS NULL
        ELSE false
      END`,
    ),
    p.check(
      "corpus_index_projection_intents_cleanup_order",
      sql`${t.cleanupNotBefore} IS NULL OR (
        ${t.cleanupNotBefore}::timestamptz >= ${t.appendPublishBarrierAt}::timestamptz
        AND (${t.cleanupStartedAt} IS NULL OR ${t.cleanupStartedAt}::timestamptz >= ${t.cleanupNotBefore}::timestamptz)
        AND (${t.settledAt} IS NULL OR ${t.settledAt}::timestamptz >= ${t.cleanupStartedAt}::timestamptz)
      )`,
    ),
    p.check(
      "corpus_index_projection_intents_append_order",
      sql`(${t.appendCommittedAt} IS NULL OR ${t.appendCommittedAt}::timestamptz >= ${t.appendStartedAt}::timestamptz)
        AND (${t.appliedAt} IS NULL OR ${t.appliedAt}::timestamptz >= ${t.appendCommittedAt}::timestamptz)
        AND (${t.appendPublishBarrierAt} IS NULL OR ${t.appendPublishBarrierAt}::timestamptz >= ${t.appendStartedAt}::timestamptz)`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * One delete task of one index whose revisions may still wait in
 * `cleanup_committed`: the settlement queue. The revisions' own rows are the
 * truth; a task row only says where to look, so the settlement claim reads the
 * next tasks off this table instead of grouping the whole committed backlog.
 *
 * Written by the owner's triggers on `corpus_index_projection_intents` in the
 * transaction that stamps a delete receipt on a revision, so every writer of
 * the receipt is covered; the online repair `corpus-projection-delete-tasks`
 * adds the tasks recorded before the triggers existed. Settlement and the
 * claim delete a task once none of its revisions is left in
 * `cleanup_committed`, after locking the task row, so a receipt committing
 * meanwhile is either seen or recreates the row.
 */
export const corpusIndexProjectionDeleteTasks = p.pgTable(
  "corpus_index_projection_delete_tasks",
  {
    family: p.text({ enum: CORPUS_FAMILIES }).notNull(),
    generation: p
      .varchar({ length: CORPUS_INDEX_GENERATION_MAX_LENGTH })
      .notNull(),
    indexId: p.varchar("index_id", { length: 64 }).notNull(),
    deleteOpstamp: p.bigint("delete_opstamp", { mode: "bigint" }).notNull(),
    /** The metastore's creation instant for the task, from its receipt. */
    taskCreatedAt: timestamptz("task_created_at").notNull(),
    /** The earliest cleanup start among its revisions: the queue order. */
    cleanupStartedAt: timestamptz("cleanup_started_at").notNull(),
    /** A settlement turn's lease on the task; null while no turn holds it. */
    leaseToken: p.uuid("lease_token"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "corpus_index_projection_delete_tasks_pkey",
      columns: [t.family, t.generation, t.indexId, t.deleteOpstamp],
    }),
    p
      .foreignKey({
        name: "corpus_index_projection_delete_tasks_generation_fk",
        columns: [t.family, t.generation],
        foreignColumns: [
          corpusIndexGenerations.family,
          corpusIndexGenerations.generation,
        ],
      })
      .onDelete("cascade"),
    // The claim's walk: one index's tasks, oldest cleanup first.
    p
      .index("corpus_index_projection_delete_tasks_claim_idx")
      .on(
        t.family,
        t.generation,
        t.indexId,
        t.cleanupStartedAt,
        t.deleteOpstamp,
      ),
    p.check(
      "corpus_index_projection_delete_tasks_family_values",
      sql`${t.family} IN (${sqlValues(CORPUS_FAMILIES)})`,
    ),
    p.check(
      "corpus_index_projection_delete_tasks_opstamp_nonnegative",
      sql`${t.deleteOpstamp} >= 0`,
    ),
    p.check(
      "corpus_index_projection_delete_tasks_lease_shape",
      sql`(${t.leaseToken} IS NULL) = (${t.leaseExpiresAt} IS NULL)`,
    ),
    // Row security is forced, so the owner's trigger functions are bound by
    // policy too. The owner role is named per deployment, so the policy
    // cannot name it; table privileges decide who reaches the rows.
    p.pgPolicy("corpus_index_projection_delete_tasks_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/** PostgreSQL-authoritative desired and applied state for one generation. */
const corpusIndexProjectionWorkShape = ({
  workStatus,
  retryNotBefore,
  failureAttempts,
  noProgressAttempts,
  lastFailureKind,
  lastFailureMessage,
}: Record<
  | "workStatus"
  | "retryNotBefore"
  | "failureAttempts"
  | "noProgressAttempts"
  | "lastFailureKind"
  | "lastFailureMessage",
  SQLWrapper
>) => sql`CASE ${workStatus}
        WHEN 'eligible' THEN
          ${retryNotBefore} IS NULL
          AND ${failureAttempts} = 0
          AND ${noProgressAttempts} = 0
          AND ${lastFailureKind} IS NULL
          AND ${lastFailureMessage} IS NULL
        WHEN 'retry_scheduled' THEN
          ${retryNotBefore} IS NOT NULL
          AND (
            (${failureAttempts} = 0
              AND ${lastFailureKind} IN (${sqlValues(CORPUS_INDEX_PROJECTION_UNCHARGED_RETRY_FAILURE_KINDS)})
              AND ${lastFailureMessage} IS NOT NULL)
            OR (${failureAttempts} > 0
              AND ${lastFailureKind} IS NOT NULL
              AND ${lastFailureMessage} IS NOT NULL)
          )
        WHEN 'repair_scheduled' THEN
          ${retryNotBefore} IS NULL
          AND ${failureAttempts} = 0
          AND ${noProgressAttempts} = 0
          AND ${lastFailureKind} IS NULL
          AND ${lastFailureMessage} IS NULL
        WHEN 'blocked' THEN
          ${retryNotBefore} IS NULL
          AND ${failureAttempts} > 0
          AND ${lastFailureKind} IS NOT NULL
          AND ${lastFailureMessage} IS NOT NULL
        ELSE false
      END`;

export const CORPUS_INDEX_PROJECTION_STATES_CREATED_SEQ =
  "corpus_index_projection_states_created_seq";

/**
 * Orders state inserts across sessions. CACHE 1, so a value taken after a
 * read of the sequence is always above what that read returned.
 */
export const corpusIndexProjectionStatesCreatedSeq = p.pgSequence(
  CORPUS_INDEX_PROJECTION_STATES_CREATED_SEQ,
  { cache: 1 },
);

export const corpusIndexProjectionStates = p.pgTable(
  "corpus_index_projection_states",
  {
    family: p.text({ enum: CORPUS_FAMILIES }).notNull(),
    generation: p
      .varchar({ length: CORPUS_INDEX_GENERATION_MAX_LENGTH })
      .notNull(),
    entityId: p.uuid("entity_id").notNull(),
    desiredAction: p
      .text("desired_action", { enum: CORPUS_INDEX_DESIRED_ACTIONS })
      .notNull(),
    desiredEpoch: p.bigint("desired_epoch", { mode: "bigint" }).notNull(),
    /**
     * When the current desired projection state was established; once the
     * named copy trails it by two changes with other content, when that
     * happened (`corpusIndexProjectionNamedCopyTrailsTwoChanges`).
     */
    desiredAt: timestamptz("desired_at").defaultNow(),
    desiredFingerprint: p.varchar("desired_fingerprint", { length: 64 }),
    desiredIndexId: p.varchar("desired_index_id", { length: 64 }),
    workStatus: p
      .text("work_status", { enum: CORPUS_INDEX_PROJECTION_WORK_STATUSES })
      .default("eligible")
      .notNull(),
    /**
     * Retired: whether a failed shared append isolated the entity into single
     * requests. `append_request_cap` replaced it; a row still marked `single`
     * reads as the legacy single cap until its next state write clears the
     * mark (`corpusIndexProjectionAppendRequestCap`).
     */
    appendMode: p
      .text("append_mode", { enum: CORPUS_INDEX_PROJECTION_APPEND_MODES })
      .default("batchable")
      .notNull(),
    /**
     * The most revisions the entity's next append may share a request with,
     * itself included; a power of two, halved by every shared append that
     * failed without saying which revision failed
     * (`CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAPS`).
     */
    appendRequestCap: p
      .integer("append_request_cap")
      .default(CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL)
      .notNull(),
    retryNotBefore: timestamptz("retry_not_before"),
    failureAttempts: p.integer("failure_attempts").default(0).notNull(),
    /**
     * Passes in a row that took the entity's work without progress, handed
     * back or not superseded: what its uncharged backoff doubles from. Never
     * counts toward a quarantine; progress and a desired-state change reset it
     * (an eligible or repair-scheduled state holds 0).
     */
    noProgressAttempts: p.integer("no_progress_attempts").default(0).notNull(),
    lastFailureKind: p.text("last_failure_kind", {
      enum: CORPUS_INDEX_PROJECTION_FAILURE_KINDS,
    }),
    lastFailureMessage: p.varchar("last_failure_message", { length: 2048 }),
    appliedAction: p.text("applied_action", {
      enum: CORPUS_INDEX_DESIRED_ACTIONS,
    }),
    appliedEpoch: p.bigint("applied_epoch", { mode: "bigint" }),
    // Exact successfully applied revision. Cleanup keeps this immutable history
    // pointer until a later append or erasure replaces it.
    appliedRevision: p
      .uuid("applied_revision")
      .$type<SafeId<"corpusIndexProjectionIntent">>(),
    /**
     * Whether the applied revision has settled, so the index no longer holds
     * it and a replacement may be appended. Database triggers keep this equal
     * to the revision's status, so no writer can leave it behind.
     */
    appliedRevisionSettled: p
      .boolean("applied_revision_settled")
      .default(false)
      .notNull(),
    appliedFingerprint: p.varchar("applied_fingerprint", { length: 64 }),
    appliedIndexId: p.varchar("applied_index_id", { length: 64 }),
    appliedAt: timestamptz("applied_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    /**
     * Insert order: a value of `corpus_index_projection_states_created_seq`
     * a row trigger takes for every inserted state, while the inserting
     * statement holds the projection mutation fence, and refuses to change.
     * Null on rows inserted before the column existed.
     */
    createdSeq: p.bigint("created_seq", { mode: "number" }),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.primaryKey({
      name: "corpus_index_projection_states_pkey",
      columns: [t.family, t.generation, t.entityId],
    }),
    p
      .foreignKey({
        name: "corpus_index_projection_states_generation_fk",
        columns: [t.family, t.generation],
        foreignColumns: [
          corpusIndexGenerations.family,
          corpusIndexGenerations.generation,
        ],
      })
      .onDelete("restrict"),
    p
      .foreignKey({
        name: "corpus_index_projection_states_applied_revision_fk",
        columns: [
          t.appliedRevision,
          t.family,
          t.generation,
          t.entityId,
          t.appliedEpoch,
          t.appliedFingerprint,
          t.appliedIndexId,
        ],
        foreignColumns: [
          corpusIndexProjectionIntents.id,
          corpusIndexProjectionIntents.family,
          corpusIndexProjectionIntents.generation,
          corpusIndexProjectionIntents.entityId,
          corpusIndexProjectionIntents.epoch,
          corpusIndexProjectionIntents.fingerprint,
          corpusIndexProjectionIntents.indexId,
        ],
      })
      .onDelete("restrict"),
    p
      .uniqueIndex("corpus_index_projection_states_applied_revision_uidx")
      .on(t.appliedRevision)
      .where(sql`${t.appliedRevision} IS NOT NULL`),
    p
      .index("corpus_index_projection_states_pending_idx")
      .on(
        t.family,
        t.generation,
        sql`coalesce(${t.retryNotBefore}, ${t.updatedAt})`,
        t.entityId,
      )
      .where(corpusIndexProjectionNeedsWork(t)),
    p
      .index("corpus_index_projection_states_pending_route_idx")
      .on(
        t.family,
        t.generation,
        t.desiredIndexId,
        sql`coalesce(${t.retryNotBefore}, ${t.updatedAt})`,
        t.entityId,
      )
      .where(corpusIndexProjectionNeedsWork(t)),
    // The append claim's walk in a `query_only` generation. A replacement
    // waiting on its old revision is left out, so the walk never crosses that
    // backlog however long it grows. A generation whose hits carry their
    // revision appends a replacement beside the served copy and walks the
    // pending indexes instead.
    p
      .index("corpus_index_projection_states_append_route_idx")
      .on(
        t.family,
        t.generation,
        t.desiredIndexId,
        sql`coalesce(${t.retryNotBefore}, ${t.updatedAt})`,
        t.entityId,
      )
      .where(
        sql`${corpusIndexProjectionNeedsWork(t)} AND ${corpusIndexProjectionAppendIsUnblocked(t)}`,
      ),
    p
      .index("corpus_index_projection_states_replacement_route_idx")
      .on(t.family, t.generation, t.desiredIndexId, t.updatedAt, t.entityId)
      .where(
        sql`${t.desiredAction} = 'upsert'
          AND ${t.appliedAction} = 'upsert'
          AND ${t.appliedRevision} IS NOT NULL
          AND ${t.appliedIndexId} IS NOT NULL
          AND ${t.desiredEpoch} > ${t.appliedEpoch}`,
      ),
    // The erasure claim asks which entities of a generation still owe an
    // erasure. Keyed on the generation it claims within and its queue order,
    // partial on the answer, so a cycle with nothing pending reads the index
    // rather than the table.
    p
      .index("corpus_index_projection_states_erase_pending_idx")
      .on(t.family, t.generation, t.updatedAt, t.entityId)
      .where(corpusIndexProjectionErasureIsPending(t)),
    // Entities that should be served and are not, because their named
    // revision's delete settled or an erasure applied before an upsert came
    // back. The state row alone answers it, so the gauge reads the index.
    p
      .index("corpus_index_projection_states_absent_idx")
      .on(t.family, t.generation, t.entityId)
      .where(corpusIndexProjectionIsAbsent(t)),
    p
      .index("corpus_index_projection_states_blocked_idx")
      .on(t.family, t.generation, t.entityId)
      .where(corpusIndexProjectionIsBlocked(t.workStatus)),
    p
      .index("corpus_index_projection_states_applied_census_idx")
      .on(t.family, t.generation, t.appliedIndexId, t.entityId)
      .where(
        sql`${t.appliedAction} = 'upsert' AND ${t.appliedRevision} IS NOT NULL`,
      ),
    // The states of a generation inserted after a flip's insert watermark,
    // read under the flip's fence: an index range bounded by the read's cap.
    p
      .index("corpus_index_projection_states_created_seq_idx")
      .on(t.family, t.generation, t.createdSeq, t.entityId)
      .where(sql`${t.createdSeq} IS NOT NULL`),
    p.check(
      "corpus_index_projection_states_family_values",
      sql`${t.family} IN (${sqlValues(CORPUS_FAMILIES)})`,
    ),
    p.check(
      "corpus_index_projection_states_desired_action_values",
      sql`${t.desiredAction} IN (${sqlValues(CORPUS_INDEX_DESIRED_ACTIONS)})`,
    ),
    p.check(
      "corpus_index_projection_states_applied_action_values",
      sql`${t.appliedAction} IS NULL OR ${t.appliedAction} IN (${sqlValues(CORPUS_INDEX_DESIRED_ACTIONS)})`,
    ),
    p.check(
      "corpus_index_projection_states_work_status_values",
      sql`${t.workStatus} IN (${sqlValues(CORPUS_INDEX_PROJECTION_WORK_STATUSES)})`,
    ),
    p.check(
      "corpus_index_projection_states_append_mode_values",
      sql`${t.appendMode} IN (${sqlValues(CORPUS_INDEX_PROJECTION_APPEND_MODES)})`,
    ),
    p.check(
      "corpus_index_projection_states_append_request_cap_values",
      corpusIndexProjectionAppendRequestCapIsValid(t.appendRequestCap),
    ),
    p.check(
      "corpus_index_projection_states_failure_kind_values",
      sql`${t.lastFailureKind} IS NULL OR ${t.lastFailureKind} IN (${sqlValues(CORPUS_INDEX_PROJECTION_FAILURE_KINDS)})`,
    ),
    p.check(
      "corpus_index_projection_states_failure_attempts_nonnegative",
      sql`${t.failureAttempts} >= 0`,
    ),
    p.check(
      "corpus_index_projection_states_no_progress_attempts_nonnegative",
      sql`${t.noProgressAttempts} >= 0`,
    ),
    p.check(
      "corpus_index_projection_states_work_shape",
      corpusIndexProjectionWorkShape(t),
    ),
    p.check(
      "corpus_index_projection_states_epoch_order",
      sql`${t.desiredEpoch} > 0 AND (
        ${t.appliedEpoch} IS NULL
        OR (${t.appliedEpoch} > 0 AND ${t.appliedEpoch} <= ${t.desiredEpoch})
      )`,
    ),
    p.check(
      "corpus_index_projection_states_desired_shape",
      sql`CASE ${t.desiredAction}
        WHEN 'upsert' THEN
          ${t.desiredFingerprint} IS NOT NULL
          AND ${t.desiredFingerprint} ~ '^[0-9a-f]{64}$'
          AND ${t.desiredIndexId} IS NOT NULL
          AND ${t.desiredIndexId} ~ '^[a-z0-9_]+$'
        WHEN 'erase' THEN
          ${t.desiredFingerprint} IS NULL
          AND ${t.desiredIndexId} IS NULL
        ELSE false
      END`,
    ),
    p.check(
      "corpus_index_projection_states_applied_shape",
      sql`CASE
        WHEN ${t.appliedAction} IS NULL THEN
          ${t.appliedEpoch} IS NULL
          AND ${t.appliedRevision} IS NULL
          AND ${t.appliedFingerprint} IS NULL
          AND ${t.appliedIndexId} IS NULL
          AND ${t.appliedAt} IS NULL
        WHEN ${t.appliedAction} = 'upsert' THEN
          ${t.appliedEpoch} IS NOT NULL
          AND ${t.appliedRevision} IS NOT NULL
          AND ${t.appliedFingerprint} IS NOT NULL
          AND ${t.appliedFingerprint} ~ '^[0-9a-f]{64}$'
          AND ${t.appliedIndexId} IS NOT NULL
          AND ${t.appliedIndexId} ~ '^[a-z0-9_]+$'
          AND ${t.appliedAt} IS NOT NULL
        WHEN ${t.appliedAction} = 'erase' THEN
          ${t.appliedEpoch} IS NOT NULL
          AND ${t.appliedRevision} IS NULL
          AND ${t.appliedFingerprint} IS NULL
          AND ${t.appliedIndexId} IS NULL
          AND ${t.appliedAt} IS NOT NULL
        ELSE false
      END`,
    ),
    ...globalCaseLawPolicies(),
    // The public read path decides from this row whether a generation holds a
    // decision, so the reader role sees it under the same column grants as
    // every other public-law relation.
    ...publicLawReaderPolicies(),
  ],
);

/**
 * Case-law decisions whose ranking signals may have moved since their
 * projection was derived: an authority write that moved the decision's bucket,
 * or a publication or group-key change in its language group. Written only by
 * the owner's triggers on `case_law_decisions`, so every writer of those
 * columns is covered, the citation-authority sweeps included; drained by the
 * projection append cycle (`case-law-ranking-signal-drain.ts`), which
 * reconciles each decision's desired state and deletes the row it drained.
 *
 * One row per decision. A change while the row waits bumps `change_count`
 * and releases any claim, so a drain that read an older count leaves the row
 * for the next one. No foreign key: a decision deleted since is dropped by the
 * drain, and the trigger never waits on a lock the decision row holds.
 */
export const caseLawRankingSignalChanges = p.pgTable(
  "case_law_ranking_signal_changes",
  {
    decisionId: p.uuid("decision_id").primaryKey(),
    changeCount: p
      .bigint("change_count", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
    enqueuedAt: timestamptz("enqueued_at").defaultNow().notNull(),
    /** A drain's lease on the row; null while no drain holds it. */
    claimedUntil: timestamptz("claimed_until"),
  },
  (t) => [
    p
      .index("case_law_ranking_signal_changes_enqueued_idx")
      .on(t.enqueuedAt, t.decisionId),
    p.check(
      "case_law_ranking_signal_changes_count_positive",
      sql`${t.changeCount} > 0`,
    ),
    p.pgPolicy("case_law_ranking_signal_changes_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
