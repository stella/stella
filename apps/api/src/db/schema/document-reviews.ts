import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { REVIEW_DECISION } from "@stll/api-contract/review-decision";
import type { ReviewDecision } from "@stll/api-contract/review-decision";

import { REVIEW_SKIPPED_MAX } from "@/api/lib/document-review/contract";
import type {
  ReviewParty,
  ReviewSkippedTerm,
  ReviewWithheldSource,
} from "@/api/lib/document-review/contract";
import {
  DOCUMENT_REVIEW_APPLICATION_STATUS,
  DOCUMENT_REVIEW_APPLICATION_STATUSES,
  DOCUMENT_REVIEW_DECISION,
  DOCUMENT_REVIEW_DECISION_REASON_MAX,
  DOCUMENT_REVIEW_DECISIONS,
  DOCUMENT_REVIEW_FINDING_FLAGS,
  DOCUMENT_REVIEW_FINDING_FLAGS_MAX,
  DOCUMENT_REVIEW_OUTCOMES,
  DOCUMENT_REVIEW_RUN_ACTIVE_STATUSES,
  DOCUMENT_REVIEW_RUN_ERROR_CODES,
  DOCUMENT_REVIEW_RUN_EXECUTOR,
  DOCUMENT_REVIEW_RUN_EXECUTORS,
  DOCUMENT_REVIEW_RUN_STATUSES,
  PLAYBOOK_PIN_PROVENANCES,
} from "@/api/lib/document-review/run-contract";
import type {
  DocumentReviewFindingPayload,
  DocumentReviewRunBasis,
  DocumentReviewRunErrorCode,
} from "@/api/lib/document-review/run-contract";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import {
  jsonb,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  stella,
  timestamptz,
  user,
  workspaceCheck,
  wsOrganizationPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities, entityVersions } from "./entities";

const quoted = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  );

const RUN_STATUS_SQL_VALUES = quoted(DOCUMENT_REVIEW_RUN_STATUSES);
const RUN_ACTIVE_STATUS_SQL_VALUES = quoted(
  DOCUMENT_REVIEW_RUN_ACTIVE_STATUSES,
);
const RUN_ERROR_CODE_SQL_VALUES = quoted(DOCUMENT_REVIEW_RUN_ERROR_CODES);
const RUN_EXECUTOR_SQL_VALUES = quoted(DOCUMENT_REVIEW_RUN_EXECUTORS);
const PIN_PROVENANCE_SQL_VALUES = quoted(PLAYBOOK_PIN_PROVENANCES);
const OUTCOME_SQL_VALUES = quoted(DOCUMENT_REVIEW_OUTCOMES);

const DECISION_SQL_VALUES = quoted(DOCUMENT_REVIEW_DECISIONS);
const REVIEW_DECISION_SQL_VALUES = quoted(REVIEW_DECISION);
const FINDING_FLAG_SQL_VALUES = quoted(DOCUMENT_REVIEW_FINDING_FLAGS);
const APPLICATION_STATUS_SQL_VALUES = quoted(
  DOCUMENT_REVIEW_APPLICATION_STATUSES,
);

const OPEN_DECISION_SQL = sql.raw(`'${DOCUMENT_REVIEW_DECISION.OPEN}'`);
const PENDING_APPLICATION_STATUS_SQL = sql.raw(
  `'${DOCUMENT_REVIEW_APPLICATION_STATUS.PENDING}'`,
);

/**
 * One immutable execution of a document review: a confirmed position list,
 * with the reference documents those positions came from and the side it was
 * judged for, measured against one pinned document version.
 *
 * The basis is pinned by value: `basis` embeds the whole position snapshot and
 * every reference's version, with no foreign key to a playbook or reference
 * document. The target entity remains the content owner, so permanently
 * deleting it cascades its copied review basis, skipped terms, and findings.
 */
export const documentReviewRuns = p.pgTable(
  "document_review_runs",
  {
    id: pUuid<"documentReviewRun">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // Version and field ids preserve the historical input while the entity FK
    // below binds every copied review payload to permanent target deletion.
    entityId: safeUuid<"entity">("entity_id").notNull(),
    fileFieldId: safeUuid<"field">("file_field_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id").notNull(),
    contentSha256: p.varchar("content_sha256", { length: 64 }).notNull(),
    // Query projection for per-user recent playbooks. Deliberately no foreign
    // key: a deleted playbook must not erase or invalidate review history.
    playbookDefinitionId: safeUuid<"playbookDefinition">(
      "playbook_definition_id",
    ),
    basis: jsonb().$type<DocumentReviewRunBasis>().notNull(),
    // What the proposal pass read and deliberately did not turn into a
    // position. Pinned on the run beside the positions rather than left in the
    // browser: a checklist that silently omits half the document reads as if
    // the other half were compliant, and that stays true when the review is
    // reopened tomorrow. Empty for a run with no proposal behind it.
    skipped: jsonb().$type<ReviewSkippedTerm[]>().notNull().default([]),
    // Sources this run read only in part because they exceed the model's
    // request budget. Sizes only, never text. Empty when all were read whole.
    withheldSources: jsonb("withheld_sources")
      .$type<ReviewWithheldSource[]>()
      .notNull()
      .default([]),
    status: p
      .text("status", { enum: DOCUMENT_REVIEW_RUN_STATUSES })
      .notNull()
      .default("queued"),
    errorCode: p
      .varchar("error_code", { length: 64 })
      .$type<DocumentReviewRunErrorCode>(),
    // Who carries this run to a terminal state. A document holds at most one
    // active run, so the two producers must be told apart by name: neither may
    // commit findings into a run the other owns.
    executor: p
      .text("executor", { enum: DOCUMENT_REVIEW_RUN_EXECUTORS })
      .notNull()
      .default(DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER),
    // Whether the run counts against the organization's document review
    // caps (`lib/usage/model-run-caps`): a review a person starts on one document
    // does; a playbook run over a table of documents is admitted as one batch
    // and does not. Set when the run is inserted and never changed, so the
    // triggers that charge and free the counter see the same answer.
    orgCapped: p.boolean("org_capped").notNull().default(false),
    // Coarse progress over the expected finding set (see `expectedFindings`).
    total: p.integer().notNull().default(0),
    completed: p.integer().notNull().default(0),
    // Fixes the run did not stage because the requester could not open every
    // matter its reference text came from, so the panel can say why.
    fixesWithheld: p.integer("fixes_withheld").notNull().default(0),
    requestedBy: p
      .text("requested_by")
      .references(() => user.id, { onDelete: "set null" }),
    // Bumped when the executed pipeline changes shape, so an old run is never
    // silently read as if it had been produced by today's engine.
    pipelineVersion: p.integer("pipeline_version").notNull().default(2),
    // The model identity the run resolved to, recorded for reproducibility.
    modelRef: p.varchar("model_ref", { length: 256 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    startedAt: timestamptz("started_at"),
    finishedAt: timestamptz("finished_at"),
  },
  (table) => [
    // History read: newest runs for one document, keyset-paginated.
    p
      .index("document_review_runs_document_created_idx")
      .on(
        table.workspaceId,
        table.entityId,
        table.fileFieldId,
        table.createdAt.desc(),
        table.id.desc(),
      ),
    p
      .index("document_review_runs_org_user_playbook_created_idx")
      .on(
        table.organizationId,
        table.requestedBy,
        table.playbookDefinitionId,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(sql`${table.playbookDefinitionId} IS NOT NULL`),
    // At most one unfinished run per document. The endpoint answers 409 before
    // reaching here; this index is what makes a lost race impossible rather
    // than unlikely.
    p
      .uniqueIndex("document_review_runs_active_document_uidx")
      .on(table.workspaceId, table.entityId, table.fileFieldId)
      .where(sql`${table.status} IN (${RUN_ACTIVE_STATUS_SQL_VALUES})`),
    // The reconciler's keyset walk over runs still waiting for a worker.
    // Table-executed runs are paced by the files-table property DAG and were
    // never handed to that queue, so they stay out of the index.
    p
      .index("document_review_runs_queued_worker_idx")
      .on(table.createdAt, table.id)
      .where(sql`${table.status} = 'queued' AND ${table.executor} = 'worker'`),
    p.check(
      "document_review_runs_status_values_check",
      sql`${table.status} IN (${RUN_STATUS_SQL_VALUES})`,
    ),
    p.check(
      "document_review_runs_error_code_values_check",
      sql`${table.errorCode} IS NULL OR ${table.errorCode} IN (${RUN_ERROR_CODE_SQL_VALUES})`,
    ),
    p.check(
      "document_review_runs_executor_values_check",
      sql`${table.executor} IN (${RUN_EXECUTOR_SQL_VALUES})`,
    ),
    // The basis always pins a playbook snapshot and says where it came from;
    // an ephemeral pin is the only one without a definition to point at.
    p.check(
      "document_review_runs_basis_shape_check",
      sql`${table.basis}->'playbook'->>'provenance' IN (${PIN_PROVENANCE_SQL_VALUES})
        AND jsonb_typeof(${table.basis}->'playbook'->'definitionSnapshot'->'positions') = 'object'`,
    ),
    // A list, and no longer than the proposal pass will report. The column
    // states it: the array arrives element by element from the wire, and
    // Drizzle's `$type` is compile-time only.
    p.check(
      "document_review_runs_skipped_shape_check",
      sql`jsonb_typeof(${table.skipped}) = 'array'
        AND jsonb_array_length(${table.skipped}) <= ${sql.raw(String(REVIEW_SKIPPED_MAX))}`,
    ),
    p.check(
      "document_review_runs_progress_nonnegative_check",
      sql`${table.total} >= 0 AND ${table.completed} >= 0`,
    ),
    p.check(
      "document_review_runs_completed_within_total_check",
      sql`${table.completed} <= ${table.total}`,
    ),
    p.check(
      "document_review_runs_content_hash_check",
      sql`${table.contentSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "document_review_runs_pipeline_version_check",
      sql`${table.pipelineVersion} > 0`,
    ),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "document_review_runs_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "document_review_runs_workspace_organization_fk",
      })
      .onDelete("cascade"),
    // Both scopes in every command: the run row carries an organization
    // discriminator, so a valid workspace pin must not authorize a row whose
    // organization_id came from anywhere else.
    // The target key carries cascade only: run visibility follows the workspace.
    ...wsOrganizationPolicies("document_review_runs", {
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "context" }],
      ]),
    }),
  ],
);

/**
 * One judgment per confirmed position. `(runId, positionId)` is the upsert
 * key, so a re-delivered job converges onto the rows it already wrote instead
 * of duplicating them.
 *
 * Reads are keyed by document rather than by run: the current review state of a
 * document is the findings of its latest completed run.
 */
export const documentReviewFindings = p.pgTable(
  "document_review_findings",
  {
    id: pUuid<"documentReviewFinding">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    runId: safeUuid<"documentReviewRun">("run_id")
      .notNull()
      .references(() => documentReviewRuns.id, { onDelete: "cascade" }),
    // Denormalized read keys so the document-keyed read never joins the run.
    entityId: safeUuid<"entity">("entity_id").notNull(),
    fileFieldId: safeUuid<"field">("file_field_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id").notNull(),
    // The position this judges, by its playbook-stable `sourceId`. Deliberately
    // no foreign key: the position lives in the run's pinned snapshot, and the
    // decision overlay reads findings by this id across an organization's runs
    // long after any definition that held it is gone.
    positionId: p.uuid("position_id").notNull(),
    // Denormalized so a report renders without the run's position snapshot.
    positionTitle: p.varchar("position_title", { length: 256 }).notNull(),
    // One verdict vocabulary, whatever the standard was. Null only for an
    // extract-only position, which produces a value with no verdict.
    outcome: p.varchar("outcome", { length: 64 }),
    payload: jsonb().$type<DocumentReviewFindingPayload>().notNull(),
    // Reviewer disposition. Findings are born `open`; a decision names who
    // took it and when, and survives a re-run whose finding says the same
    // thing about the same evidence (see `decision-carry-over.ts`).
    decision: p
      .text("decision", { enum: DOCUMENT_REVIEW_DECISIONS })
      .notNull()
      .default(DOCUMENT_REVIEW_DECISION.OPEN),
    // Nulled when the decider's account is removed; the decision itself and
    // its timestamp stay, so an audited disposition never disappears with a
    // person.
    decidedBy: p
      .text("decided_by")
      .references(() => user.id, { onDelete: "set null" }),
    decidedAt: timestamptz("decided_at"),
    // Reviewer flags, the same vocabulary the files table's cell flags use.
    // A set, not a list: the CHECK below bounds it by the vocabulary's size,
    // and the handler writes it deduplicated and sorted so two orderings of
    // the same flags are one value.
    flags: p
      .text("flags", { enum: DOCUMENT_REVIEW_FINDING_FLAGS })
      .array()
      .notNull()
      .default([]),
    // Applying a proposed fix is a separate durable action from accepting the
    // finding. The status survives a reload so the same tracked change cannot
    // be offered and inserted twice.
    applicationStatus: p
      .text("application_status", {
        enum: DOCUMENT_REVIEW_APPLICATION_STATUSES,
      })
      .notNull()
      .default(DOCUMENT_REVIEW_APPLICATION_STATUS.PENDING),
    appliedBy: p
      .text("applied_by")
      .references(() => user.id, { onDelete: "set null" }),
    appliedAt: timestamptz("applied_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p
      .uniqueIndex("document_review_findings_run_position_uidx")
      .on(table.runId, table.positionId),
    p
      .index("document_review_findings_document_idx")
      .on(table.workspaceId, table.entityId, table.fileFieldId),
    // The decision overlay: how an organization has decided one position
    // across every run that graded it.
    p
      .index("document_review_findings_org_position_idx")
      .on(table.organizationId, table.positionId),
    p.check(
      "document_review_findings_outcome_check",
      sql`${table.outcome} IS NULL OR ${table.outcome} IN (${OUTCOME_SQL_VALUES})`,
    ),
    p.check(
      "document_review_findings_decision_values_check",
      sql`${table.decision} IN (${DECISION_SQL_VALUES})`,
    ),
    // "Open" and "undecided" are the same fact stated twice, so the schema
    // keeps them identical: a decided finding always names its moment, and an
    // open one never does. `decided_by` is deliberately outside this rule —
    // deleting the decider's account nulls it without reopening the finding.
    p.check(
      "document_review_findings_decision_timing_check",
      sql`(${table.decision} = ${OPEN_DECISION_SQL}) = (${table.decidedAt} IS NULL)`,
    ),
    // Every element is a flag the vocabulary names, and no finding holds more
    // flags than the vocabulary has. Drizzle's `enum` option is compile-time
    // only, and the array arrives element by element from the wire, so the
    // column states the rule itself.
    p.check(
      "document_review_findings_flags_values_check",
      sql`${table.flags} <@ ARRAY[${FINDING_FLAG_SQL_VALUES}]::text[]
        AND cardinality(${table.flags}) <= ${sql.raw(String(DOCUMENT_REVIEW_FINDING_FLAGS_MAX))}`,
    ),
    p.check(
      "document_review_findings_application_status_values_check",
      sql`${table.applicationStatus} IN (${APPLICATION_STATUS_SQL_VALUES})`,
    ),
    p.check(
      "document_review_findings_application_timing_check",
      sql`(${table.applicationStatus} = ${PENDING_APPLICATION_STATUS_SQL}) = (${table.appliedAt} IS NULL)`,
    ),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "document_review_findings_workspace_organization_fk",
      })
      .onDelete("cascade"),
    ...wsOrganizationPolicies("document_review_findings", { columns: table }),
  ],
);

/** Immutable reviewer decisions. The finding row remains the current-state
 * projection; these rows preserve every transition, including reopening. */
export const documentReviewFindingDecisions = p.pgTable(
  "document_review_finding_decisions",
  {
    id: pUuid<"documentReviewFindingDecision">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    findingId: safeUuid<"documentReviewFinding">("finding_id").notNull(),
    decision: p.text("decision").$type<ReviewDecision | null>(),
    reason: p.text("reason"),
    actorId: p
      .text("actor_id")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    // Named here: the derived name is longer than Postgres keeps.
    p
      .foreignKey({
        name: "document_review_finding_decisions_finding_fk",
        columns: [table.findingId],
        foreignColumns: [documentReviewFindings.id],
      })
      .onDelete("cascade"),
    p
      .index("document_review_finding_decisions_finding_created_idx")
      .on(table.findingId, table.createdAt),
    p.check(
      "document_review_finding_decisions_decision_check",
      sql`${table.decision} IS NULL OR ${table.decision} IN (${REVIEW_DECISION_SQL_VALUES})`,
    ),
    p.check(
      "document_review_finding_decisions_reason_length_check",
      sql`${table.reason} IS NULL OR char_length(${table.reason}) <= ${sql.raw(String(DOCUMENT_REVIEW_DECISION_REASON_MAX))}`,
    ),
    p.pgPolicy("document_review_finding_decisions_workspace_select", {
      for: "select",
      to: stella,
      using: workspaceCheck,
    }),
    p.pgPolicy("document_review_finding_decisions_workspace_insert", {
      for: "insert",
      to: stella,
      // The foreign key checks only the finding's id: the finding must also
      // be in the event's workspace, or one workspace could write another's
      // history. Outer columns are named by table, since both have them.
      withCheck: sql`(${workspaceCheck}) AND EXISTS (
        SELECT 1 FROM public.document_review_findings decided_finding
        WHERE decided_finding.id = document_review_finding_decisions.finding_id
          AND decided_finding.workspace_id = document_review_finding_decisions.workspace_id
      )`,
    }),
    p.pgPolicy("document_review_finding_decisions_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.document_review_finding_decisions'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.document_review_finding_decisions'::regclass)`,
    }),
  ],
);

/**
 * The target document's parties, detected once per document version so the
 * review launcher can show "We act for" before any proposal pass runs.
 *
 * One row per version: the answer is deterministic for a version's content,
 * so a re-detection overwrites the row (see `promptVersion` below) rather
 * than accumulating history the way a run does.
 */
export const documentReviewParties = p.pgTable(
  "document_review_parties",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"documentReviewParty">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id")
      .notNull()
      .references(() => entityVersions.id, { onDelete: "cascade" }),
    // Bumped when the detection prompt changes shape, so a stale row is
    // recomputed instead of read as today's answer.
    promptVersion: p.smallint("prompt_version").notNull(),
    parties: jsonb().$type<ReviewParty[]>().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .uniqueIndex("document_review_parties_entity_version_uidx")
      .on(table.entityVersionId),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "document_review_parties_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "document_review_parties_workspace_organization_fk",
      })
      .onDelete("cascade"),
    ...wsOrganizationPolicies("document_review_parties", {
      columns: table,
      references: new Map([
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
    p
      .index("document_review_parties_ef_entity_id_idx")
      .on(table.workspaceId, table.entityId),
  ],
);

/**
 * The words a reference-derived position quotes: one row per block of a
 * reference document version, owned by the matter that document belongs to.
 *
 * This is the only place reference text is persisted. Positions, run bases,
 * findings and playbooks hold the row's id and provenance, so a run in one
 * matter and a playbook shared across the organization never store another
 * matter's clauses; the matter's own row security decides, per reader, whether
 * the words come back. Rows are content-addressed by (version, block): a
 * block quoted by ten positions is one row.
 */
export const documentReviewReferencePassages = p.pgTable(
  "document_review_reference_passages",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"documentReviewReferencePassage">().primaryKey(),
    // Both scope FKs are named by hand: the generated names run past
    // Postgres's 63-byte identifier limit and would be silently truncated.
    organizationId: safeOrganizationId("organization_id").notNull(),
    // The matter the reference document lives in, not the matter of any run
    // that quotes it: that is what row security scopes by.
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    fileFieldId: safeUuid<"field">("file_field_id").notNull(),
    // Provenance, not a foreign key: a passage outlives the pruning of the
    // version it was read from as long as the document itself exists.
    entityVersionId: safeUuid<"entityVersion">("entity_version_id").notNull(),
    blockId: p.varchar("block_id", { length: 128 }).notNull(),
    text: p.text().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .uniqueIndex("document_review_reference_passages_version_block_uidx")
      .on(table.entityVersionId, table.blockId),
    p
      .foreignKey({
        columns: [table.organizationId],
        foreignColumns: [organization.id],
        name: "document_review_reference_passages_organization_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId],
        foreignColumns: [workspaces.id],
        name: "document_review_reference_passages_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "document_review_reference_passages_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "document_review_reference_passages_workspace_organization_fk",
      })
      .onDelete("cascade"),
    ...wsOrganizationPolicies("document_review_reference_passages", {
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
    p
      .index("document_review_reference_passages_ef_entity_id_idx")
      .on(table.workspaceId, table.entityId),
  ],
);
