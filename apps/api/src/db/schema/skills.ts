import * as p from "drizzle-orm/pg-core";

import { SKILL_ICONS } from "@stll/ui/skill-icon";

import {
  agentSkillCitationPolicies,
  denyStellaAccessPolicies,
  organizationCheck,
  stella,
  userOrganizationPolicies,
} from "@/api/db/rls";
import type { CitationReview } from "@/api/lib/agent-skills/citation-review";

import {
  agentSkillChildPolicies,
  agentSkillPolicies,
  agentSkillResourcePolicies,
  agentSkillRevisionPolicies,
  jsonb,
  member,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  timestamptz,
  user,
} from "./common";
import { contacts, workspaces } from "./contacts";
import {
  AGENT_SKILL_INVOCATIONS,
  AGENT_SKILL_ORIGINS,
  AGENT_SKILL_SCOPES,
} from "./files-views";
import { signals } from "./signals";

/** Whether a skill was ever published; see `agent_skills.publication`. */
export const AGENT_SKILL_PUBLICATIONS = ["unpublished", "published"] as const;
export type AgentSkillPublication = (typeof AGENT_SKILL_PUBLICATIONS)[number];

const sqlValueList = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

export const agentSkills = p.pgTable(
  "agent_skills",
  {
    id: pUuid<"agentSkill">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: p.text("scope", { enum: AGENT_SKILL_SCOPES }).notNull(),
    origin: p.text("origin", { enum: AGENT_SKILL_ORIGINS }).notNull(),
    slug: p.varchar({ length: 64 }).notNull(),
    name: p.varchar({ length: 64 }).notNull(),
    description: p.text().notNull(),
    version: p.varchar({ length: 64 }),
    license: p.text(),
    compatibility: p.text(),
    metadata: jsonb().$type<Record<string, string>>().notNull().default({}),
    sourceUrl: p.text("source_url"),
    contentHash: p.varchar("content_hash", { length: 64 }).notNull(),
    body: p.text().notNull(),
    enabled: p.boolean().notNull().default(true),
    // Whether the skill was ever published. An `unpublished` one is only its
    // editors' work in progress: edits write this row, and it stays off until
    // its first publication. Edits to a `published` skill go to its draft
    // (`agent_skill_drafts`), so readers of this row never see them.
    publication: p
      .text("publication", { enum: AGENT_SKILL_PUBLICATIONS })
      .notNull()
      .default("published"),
    invocation: p
      .text("invocation", { enum: AGENT_SKILL_INVOCATIONS })
      .notNull()
      .default("auto"),
    // Null until someone picks one; `skillIconOf` says what is shown.
    icon: p.text("icon", { enum: SKILL_ICONS }),
    // A skill bound to one matter, or to one client (every matter whose
    // `client_id` it is), is readable and usable only there; at most one is
    // set. `agentSkillPolicies` enforces the reach, and
    // `lib/agent-skills/binding.ts` decides where a model may use it.
    boundWorkspaceId: safeWorkspaceId("bound_workspace_id"),
    boundClientId: safeUuid<"contact">("bound_client_id"),
    // Optional slash-command handle. When set, the skill surfaces in
    // the chat slash menu. Uniqueness is enforced by partial indexes
    // below: team commands are unique per org, private commands are
    // unique per (org, user). Null means "no command" and never
    // collides.
    command: p.varchar({ length: 50 }),
    // Who last edited the skill. Null when
    // no person is known: system writes (starter seeding) and older rows
    // history cannot attribute.
    updatedBy: p.text("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Writes to the text and files so far, counted by the database. With the
    // draft's count it names the copy a client read (`copy-version.ts`).
    copyWrites: p.integer("copy_writes").notNull().default(1),
    // A check follows one copy, independently of edits to settings.
    // Human checks are separate from the build's own result.
    citationReview: jsonb("citation_review").$type<CitationReview>(),
    citationsCheckedBuildId: safeUuid<"skillBuild">(
      "citations_checked_build_id",
    ),
    citationsCheckedAt: timestamptz("citations_checked_at"),
    citationsCheckedHash: p.varchar("citations_checked_hash", { length: 64 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    // The database advances this on every update, including file changes.
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    // The scope decides who may read and write the row (see
    // `agentSkillPolicies`), so the database refuses values the code does not
    // know.
    p.check(
      "agent_skills_scope_check",
      sql`${table.scope} IN (${sqlValueList(AGENT_SKILL_SCOPES)})`,
    ),
    p.check(
      "agent_skills_origin_check",
      sql`${table.origin} IN (${sqlValueList(AGENT_SKILL_ORIGINS)})`,
    ),
    p.check(
      "agent_skills_invocation_check",
      sql`${table.invocation} IN (${sqlValueList(AGENT_SKILL_INVOCATIONS)})`,
    ),
    p.check(
      "agent_skills_publication_check",
      sql`${table.publication} IN (${sqlValueList(AGENT_SKILL_PUBLICATIONS)})`,
    ),
    p.check(
      "agent_skills_icon_check",
      sql`${table.icon} IN (${sqlValueList(SKILL_ICONS)})`,
    ),
    p.check(
      "agent_skills_unpublished_off_check",
      sql`${table.publication} <> 'unpublished' OR NOT ${table.enabled}`,
    ),
    p.check(
      "agent_skills_single_binding_check",
      sql`num_nonnulls(${table.boundWorkspaceId}, ${table.boundClientId}) <= 1`,
    ),
    // Composite references keep a binding inside the skill's organization.
    p
      .foreignKey({
        columns: [table.boundWorkspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "agent_skills_bound_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.organizationId, table.boundClientId],
        foreignColumns: [contacts.organizationId, contacts.id],
        name: "agent_skills_bound_client_fk",
      })
      .onDelete("cascade"),
    p
      .index("agent_skills_bound_workspace_idx")
      .on(table.boundWorkspaceId)
      .where(sql`bound_workspace_id IS NOT NULL`),
    p
      .index("agent_skills_bound_client_idx")
      .on(table.boundClientId)
      .where(sql`bound_client_id IS NOT NULL`),
    p
      .uniqueIndex("agent_skills_org_team_slug_uidx")
      .on(table.organizationId, table.slug)
      .where(sql`scope = 'team'`),
    p
      .uniqueIndex("agent_skills_user_private_slug_uidx")
      .on(table.organizationId, table.userId, table.slug)
      .where(sql`scope = 'private'`),
    p.index("agent_skills_org_scope_idx").on(table.organizationId, table.scope),
    // The skill's identity within its organization: a row that counts or
    // references a skill names both, so it cannot point into another
    // organization. Built by the online phase.
    p
      .uniqueIndex("agent_skills_id_org_uidx")
      .on(table.id, table.organizationId),
    p
      .index("agent_skills_org_enabled_idx")
      .on(table.organizationId, table.enabled),
    p.index("agent_skills_user_idx").on(table.userId),
    p
      .uniqueIndex("agent_skills_org_team_command_uidx")
      .on(table.organizationId, table.command)
      .where(sql`scope = 'team' AND command IS NOT NULL`),
    p
      .uniqueIndex("agent_skills_user_private_command_uidx")
      .on(table.organizationId, table.userId, table.command)
      .where(sql`scope = 'private' AND command IS NOT NULL`),
    p
      .index("agent_skills_org_command_idx")
      .on(table.organizationId, table.command)
      .where(sql`command IS NOT NULL`),
    ...agentSkillPolicies(),
  ],
);

export const agentSkillResources = p.pgTable(
  "agent_skill_resources",
  {
    id: pUuid<"agentSkillResource">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    skillId: safeUuid<"agentSkill">("skill_id")
      .notNull()
      .references(() => agentSkills.id, { onDelete: "cascade" }),
    path: p.varchar({ length: 512 }).notNull(),
    // The file's text: what models read and the editor shows. Empty for a
    // file that has no text (an image, an archive); its bytes are only in
    // the original below.
    content: p.text().notNull(),
    sizeBytes: p.integer("size_bytes").notNull(),
    // The file as it was uploaded or imported, byte for byte, in object
    // storage; null for a file that was only ever text. A write that changes
    // `content` drops it (trigger `agent_skill_resources_original_staleness`)
    // and a dropped or deleted original is queued for erasure.
    originalS3Key: p.text("original_s3_key"),
    originalSha256: p.varchar("original_sha256", { length: 64 }),
    originalSizeBytes: p.integer("original_size_bytes"),
    originalMediaType: p.text("original_media_type"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("agent_skill_resources_skill_path_uidx")
      .on(table.skillId, table.path),
    // Finds the row naming an original: the cleanup intent policy refuses a
    // key a stored file already names. Built in the online phase.
    p
      .index("agent_skill_resources_original_s3_key_idx")
      .on(table.originalS3Key)
      .where(sql`original_s3_key IS NOT NULL`),
    p
      .index("agent_skill_resources_path_billing_trgm_idx")
      .using("gin", sql`${table.path} gin_trgm_ops`),
    p.index("agent_skill_resources_skill_idx").on(table.skillId),
    p
      .index("agent_skill_resources_org_skill_idx")
      .on(table.organizationId, table.skillId),
    ...agentSkillResourcePolicies(),
  ],
);

/**
 * Immutable snapshots of a skill body. Rows are written by the
 * `record_agent_skill_revision` trigger on every body change, never by
 * application code, so no writer can forget one. Consecutive saves by the
 * same author inside a short window coalesce into the latest revision unless
 * a proposal or comment already anchors to it.
 */
export const agentSkillRevisions = p.pgTable(
  "agent_skill_revisions",
  {
    id: pUuid<"agentSkillRevision">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    skillId: safeUuid<"agentSkill">("skill_id")
      .notNull()
      .references(() => agentSkills.id, { onDelete: "cascade" }),
    revisionNumber: p.integer("revision_number").notNull(),
    body: p.text().notNull(),
    contentHash: p.varchar("content_hash", { length: 64 }).notNull(),
    // Null for system writes (seeding, installs) and after account deletion.
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("agent_skill_revisions_skill_number_uidx")
      .on(table.skillId, table.revisionNumber),
    p
      .index("agent_skill_revisions_org_skill_idx")
      .on(table.organizationId, table.skillId),
    p
      .uniqueIndex("agent_skill_revisions_org_skill_id_uidx")
      .on(table.organizationId, table.skillId, table.id),
    ...agentSkillRevisionPolicies(),
  ],
);

export const AGENT_SKILL_PROPOSAL_STATUSES = [
  "draft",
  "proposed",
  "accepted",
  "rejected",
  "scheduled",
  "stale",
] as const;
export type AgentSkillProposalStatus =
  (typeof AGENT_SKILL_PROPOSAL_STATUSES)[number];

const AGENT_SKILL_PROPOSAL_STATUS_SQL_VALUES = sqlValueList(
  AGENT_SKILL_PROPOSAL_STATUSES,
);

/** Reviewed proposals cannot be edited or reviewed again. Only the publisher can advance a schedule. */
export const DECIDED_AGENT_SKILL_PROPOSAL_STATUSES = [
  "accepted",
  "rejected",
  "scheduled",
  "stale",
] as const satisfies readonly AgentSkillProposalStatus[];

const SCHEDULED_OUTCOMES = [
  "scheduled",
  "stale",
] as const satisfies readonly AgentSkillProposalStatus[];
const DECIDED_AGENT_SKILL_PROPOSAL_STATUS_SQL_VALUES = sqlValueList(
  DECIDED_AGENT_SKILL_PROPOSAL_STATUSES,
);

/**
 * A proposed body for a skill, branched from a base revision. Accepting a
 * proposal writes its body to the skill (which records a revision) and links
 * that revision back as `resultRevisionId`.
 */
export const agentSkillProposals = p.pgTable(
  "agent_skill_proposals",
  {
    id: pUuid<"agentSkillProposal">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    skillId: safeUuid<"agentSkill">("skill_id")
      .notNull()
      .references(() => agentSkills.id, { onDelete: "cascade" }),
    baseRevisionId:
      safeUuid<"agentSkillRevision">("base_revision_id").notNull(),
    body: p.text().notNull(),
    summary: p.text().notNull().default(""),
    status: p
      .text("status", { enum: AGENT_SKILL_PROPOSAL_STATUSES })
      .notNull()
      .default("draft"),
    authorId: p
      .text("author_id")
      .references(() => user.id, { onDelete: "set null" }),
    reviewerId: p
      .text("reviewer_id")
      .references(() => user.id, { onDelete: "set null" }),
    decidedAt: timestamptz("decided_at"),
    lawSignalId: safeUuid<"signal">("law_signal_id"),
    lawCountry: p.varchar("law_country", { length: 3 }),
    publishAt: p.date("publish_at"),
    resultRevisionId: safeUuid<"agentSkillRevision">("result_revision_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    // The database advances this write base on every update.
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.check(
      "agent_skill_proposals_status_check",
      sql`${table.status} IN (${AGENT_SKILL_PROPOSAL_STATUS_SQL_VALUES})`,
    ),
    p.check(
      "agent_skill_proposals_decision_timing_check",
      sql`(${table.status} IN (${DECIDED_AGENT_SKILL_PROPOSAL_STATUS_SQL_VALUES})) = (${table.decidedAt} IS NOT NULL)`,
    ),
    p.check(
      "agent_skill_proposals_result_check",
      sql`(${table.status} = 'accepted') = (${table.resultRevisionId} IS NOT NULL)`,
    ),
    p
      .index("agent_skill_proposals_skill_status_idx")
      .on(table.skillId, table.status),
    p
      .index("agent_skill_proposals_org_skill_idx")
      .on(table.organizationId, table.skillId),
    p.index("agent_skill_proposals_base_revision_idx").on(table.baseRevisionId),
    // A signal leads to one proposal. The index starts at an instant,
    // 2027-01-04T00:00:00Z, so that building it depends on no proposal stored
    // before the rule; those keep their rows as they are, and the draft step
    // looks for them itself. The instant can go once no signal has two
    // proposals from before it: then an index without it replaces this one.
    // Counted in epoch seconds, which Postgres prints the same in every
    // session's time zone. Built by the online phase.
    p
      .uniqueIndex("agent_skill_proposals_law_signal_uidx")
      .on(table.organizationId, table.lawSignalId)
      .where(
        sql`law_signal_id IS NOT NULL AND created_at >= to_timestamp(1799020800)`,
      ),
    // Named explicitly: Drizzle's generated names exceed Postgres' 63-byte
    // identifier limit and would be truncated.
    p
      .foreignKey({
        name: "agent_skill_proposals_base_revision_fk",
        columns: [table.baseRevisionId],
        foreignColumns: [agentSkillRevisions.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "agent_skill_proposals_result_revision_fk",
        columns: [table.resultRevisionId],
        foreignColumns: [agentSkillRevisions.id],
      })
      .onDelete("set null"),
    p.foreignKey({
      name: "agent_skill_proposals_law_signal_fk",
      columns: [table.lawSignalId, table.organizationId],
      foreignColumns: [signals.id, signals.organizationId],
    }),
    p.check(
      "agent_skill_proposals_law_check",
      sql`(law_signal_id IS NULL) = (law_country IS NULL) AND (publish_at IS NULL OR law_signal_id IS NOT NULL) AND (status NOT IN (${sqlValueList(SCHEDULED_OUTCOMES)}) OR publish_at IS NOT NULL)`,
    ),
    ...agentSkillChildPolicies("agent_skill_proposals", "agent_skill_proposal"),
  ],
);

/**
 * A comment anchored to a character range of one revision (or of a
 * proposal's body when `proposalId` is set). `anchorText` keeps the quoted
 * source so the comment can be re-anchored or shown detached once the text
 * moves on.
 */
export const agentSkillComments = p.pgTable(
  "agent_skill_comments",
  {
    id: pUuid<"agentSkillComment">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    skillId: safeUuid<"agentSkill">("skill_id")
      .notNull()
      .references(() => agentSkills.id, { onDelete: "cascade" }),
    revisionId: safeUuid<"agentSkillRevision">("revision_id")
      .notNull()
      .references(() => agentSkillRevisions.id, { onDelete: "cascade" }),
    proposalId: safeUuid<"agentSkillProposal">("proposal_id").references(
      () => agentSkillProposals.id,
      { onDelete: "cascade" },
    ),
    rangeStart: p.integer("range_start").notNull(),
    rangeEnd: p.integer("range_end").notNull(),
    anchorText: p.text("anchor_text").notNull(),
    body: p.text().notNull(),
    authorId: p
      .text("author_id")
      .references(() => user.id, { onDelete: "set null" }),
    resolvedAt: timestamptz("resolved_at"),
    resolvedBy: p
      .text("resolved_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.check(
      "agent_skill_comments_range_check",
      sql`${table.rangeStart} >= 0 AND ${table.rangeEnd} >= ${table.rangeStart}`,
    ),
    p
      .index("agent_skill_comments_skill_created_idx")
      .on(table.skillId, table.createdAt),
    p
      .index("agent_skill_comments_org_skill_idx")
      .on(table.organizationId, table.skillId),
    p.index("agent_skill_comments_revision_idx").on(table.revisionId),
    p.index("agent_skill_comments_proposal_idx").on(table.proposalId),
    ...agentSkillChildPolicies("agent_skill_comments", "agent_skill_comment"),
  ],
);

const agentSkillOriginalCleanupOwnerAccess = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_original_cleanup_requests'::regclass)`;

/**
 * Skill file originals to erase from object storage: recorded by triggers on
 * `agent_skill_resources` in the transaction that deletes a row or drops its
 * original, whatever deleted it (a file, a skill, an account or an
 * organization). It has no foreign key because it must outlive those rows
 * until the erasure succeeds; the cleanup task deletes a row once its
 * objects are gone and backs a failed one off. Only the owner's trigger and
 * the scheduler reach it.
 */
export const agentSkillOriginalCleanupRequests = p.pgTable.withRLS(
  "agent_skill_original_cleanup_requests",
  {
    id: pUuid<"agentSkillOriginalCleanupRequest">()
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    organizationId: safeOrganizationId("organization_id").notNull(),
    s3Keys: p.text("s3_keys").array().notNull(),
    /** Erasures that failed; each one backs the next try off. */
    attempts: p.integer().notNull().default(0),
    /** When the cleanup task may next try. */
    nextAttemptAt: timestamptz("next_attempt_at").notNull().defaultNow(),
    /** Why the last attempt did not erase the objects. */
    lastError: p.text("last_error"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("agent_skill_original_cleanup_due_idx").on(table.nextAttemptAt),
    p.check(
      "agent_skill_original_cleanup_attempts_nonnegative",
      sql`attempts >= 0`,
    ),
    p.pgPolicy("agent_skill_original_cleanup_owner_access", {
      for: "all",
      to: "public",
      using: agentSkillOriginalCleanupOwnerAccess,
      withCheck: agentSkillOriginalCleanupOwnerAccess,
    }),
    ...denyStellaAccessPolicies(),
  ],
);

// -- Usage Entitlements & Ledger --

export const USAGE_ENTITLEMENT_STATUSES = [
  "trialing",
  "active",
  "past_due",
  "cancelled",
  "paused",
] as const;
export type UsageEntitlementStatus =
  (typeof USAGE_ENTITLEMENT_STATUSES)[number];

export const USAGE_ENTITLEMENT_SOURCES = ["hosted", "manual"] as const;
export type UsageEntitlementSource = (typeof USAGE_ENTITLEMENT_SOURCES)[number];

export const USAGE_ALLOCATION_REASONS = [
  "periodic",
  "addon",
  "manual",
  "promo",
] as const;
export type UsageAllocationReason = (typeof USAGE_ALLOCATION_REASONS)[number];

export const USAGE_ALLOCATION_SOURCES = [
  "hosted_entitlement",
  "hosted_allocation",
  "admin",
  "scheduler",
] as const;
export type UsageAllocationSource = (typeof USAGE_ALLOCATION_SOURCES)[number];

export const USAGE_ACTION_TYPES = [
  "chat",
  "anonymise",
  "doc_review",
  "case_law",
  "background",
  "subagent",
  "transcription",
] as const;
export type UsageActionType = (typeof USAGE_ACTION_TYPES)[number];

export const USAGE_SERVICE_TIERS = ["standard", "flex", "batch"] as const;
export type UsageServiceTier = (typeof USAGE_SERVICE_TIERS)[number];

export const USAGE_PROVIDER_WEBHOOK_RESULTS = [
  "ok",
  "ignored",
  "error",
] as const;
export type UsageProviderWebhookResult =
  (typeof USAGE_PROVIDER_WEBHOOK_RESULTS)[number];

/** The citations of the active body only. A coalesced edit replaces these too. */
export const agentSkillCitations = p.pgTable(
  "agent_skill_citations",
  {
    id: p.uuid().defaultRandom().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    skillId: safeUuid<"agentSkill">("skill_id").notNull(),
    revisionId: safeUuid<"agentSkillRevision">("revision_id").notNull(),
    country: p.varchar({ length: 3 }).notNull(),
    eli: p.varchar({ length: 512 }).notNull(),
    anchor: p.text().notNull(),
    provision: p.text().notNull(),
    passage: p.text().notNull(),
    documentId: safeUuid<"legislationDocument">("document_id").notNull(),
    kind: p.text({ enum: ["dated", "undated"] }).notNull(),
    appliedVersion: p.date("applied_version"),
    snapshotHash: p.varchar("snapshot_hash", { length: 64 }),
    snapshotText: p.text("snapshot_text"),
  },
  (t) => [
    p
      .foreignKey({
        name: "agent_skill_citations_skill_fk",
        columns: [t.skillId, t.organizationId],
        foreignColumns: [agentSkills.id, agentSkills.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "agent_skill_citations_revision_fk",
        columns: [t.organizationId, t.skillId, t.revisionId],
        foreignColumns: [
          agentSkillRevisions.organizationId,
          agentSkillRevisions.skillId,
          agentSkillRevisions.id,
        ],
      })
      .onDelete("cascade"),
    p.check(
      "agent_skill_citations_basis_check",
      sql`(kind = 'dated' AND applied_version IS NOT NULL AND snapshot_hash IS NULL AND snapshot_text IS NULL) OR (kind = 'undated' AND applied_version IS NULL AND snapshot_hash IS NOT NULL AND snapshot_text IS NOT NULL)`,
    ),
    p
      .index("agent_skill_citations_org_skill_idx")
      .on(t.organizationId, t.skillId, t.revisionId),
    p.index("agent_skill_citations_work_idx").on(t.country, t.eli, t.id),
    ...agentSkillCitationPolicies(),
  ],
);

const skillLawJobOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_jobs'::regclass)`;

const skillLawCallDayOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_call_days'::regclass)`;

/** The latest UTC day an organization's law suggestions started model calls on, and how many. */
export const agentSkillLawCallDays = p.pgTable(
  "agent_skill_law_call_days",
  {
    organizationId: safeOrganizationId("organization_id")
      .primaryKey()
      .references(() => organization.id, { onDelete: "cascade" }),
    day: p.date("day").notNull(),
    startedCalls: p.integer("started_calls").notNull(),
  },
  (t) => [
    p.check(
      "agent_skill_law_call_days_started_calls_check",
      sql`${t.startedCalls} > 0`,
    ),
    p.pgPolicy("agent_skill_law_call_days_owner", {
      for: "all",
      to: "public",
      using: skillLawCallDayOwner,
      withCheck: skillLawCallDayOwner,
    }),
    // The settings say when the day is used up; only the worker counts.
    p.pgPolicy("agent_skill_law_call_days_select", {
      for: "select",
      to: stella,
      using: organizationCheck,
    }),
  ],
);

/** A signal waits for its draft, then only dated proposals need a wake-up. */
export const agentSkillLawJobs = p.pgTable(
  "agent_skill_law_jobs",
  {
    signalId: safeUuid<"signal">("signal_id").primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    skillId: safeUuid<"agentSkill">("skill_id").notNull(),
    citationId: p.uuid("citation_id").notNull(),
    proposalId: safeUuid<"agentSkillProposal">("proposal_id").references(
      () => agentSkillProposals.id,
      { onDelete: "cascade" },
    ),
    runAt: timestamptz("run_at").defaultNow().notNull(),
    attempts: p.integer().default(0).notNull(),
    /**
     * Until when a draft may wait for a member's computer; null for one that
     * needs none. It stands from the first try that needs one, whatever becomes
     * of the tries, and the draft is dropped then.
     */
    waitsUntil: timestamptz("waits_until"),
    /**
     * When the model call of the draft's last try left; null while none did.
     * Until the try's lease ends, nothing else may take or drop the draft.
     */
    callStartedAt: timestamptz("call_started_at"),
  },
  (t) => [
    p
      .foreignKey({
        name: "agent_skill_law_jobs_signal_fk",
        columns: [t.signalId, t.organizationId],
        foreignColumns: [signals.id, signals.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "agent_skill_law_jobs_skill_fk",
        columns: [t.skillId, t.organizationId],
        foreignColumns: [agentSkills.id, agentSkills.organizationId],
      })
      .onDelete("cascade"),
    p.index("agent_skill_law_jobs_due_idx").on(t.runAt, t.signalId),
    p.index("agent_skill_law_jobs_skill_idx").on(t.skillId, t.organizationId),
    p.index("agent_skill_law_jobs_proposal_idx").on(t.proposalId),
    p
      .index("agent_skill_law_jobs_waiting_idx")
      .on(t.organizationId, t.waitsUntil)
      .where(sql`${t.waitsUntil} IS NOT NULL`),
    p.pgPolicy("agent_skill_law_jobs_owner", {
      for: "all",
      to: "public",
      using: skillLawJobOwner,
      withCheck: skillLawJobOwner,
    }),
  ],
);

/** What a member answered to writing law suggestions on their own computer. */
export const LAW_SUGGESTION_COMPUTER_ANSWERS = ["agreed", "declined"] as const;
export type LawSuggestionComputerAnswer =
  (typeof LAW_SUGGESTION_COMPUTER_ANSWERS)[number];

const skillLawMemberSettingsOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_member_settings'::regclass)`;

/**
 * Whether a member's computer may write an organization's law suggestions.
 * No row: the member was never asked.
 */
export const agentSkillLawMemberSettings = p.pgTable(
  "agent_skill_law_member_settings",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    answer: p
      .text("answer", { enum: LAW_SUGGESTION_COMPUTER_ANSWERS })
      .notNull(),
    answeredAt: timestamptz("answered_at").notNull(),
    /** Their computer takes none before then; set when the member stops one. */
    pausedUntil: timestamptz("paused_until"),
    /** When their computer last began one, for taking turns. */
    lastRunAt: timestamptz("last_run_at"),
    /**
     * The run writing one now. Only its own answer is stored, so a member who
     * takes the agreement back, or stops, clears it.
     */
    runningRunId: p.uuid("running_run_id"),
    /** After this the run is over, whatever became of the process that ran it. */
    runningUntil: timestamptz("running_until"),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    p.primaryKey({ columns: [t.organizationId, t.userId] }),
    p
      .foreignKey({
        name: "agent_skill_law_member_settings_organization_fk",
        columns: [t.organizationId],
        foreignColumns: [organization.id],
      })
      .onDelete("cascade"),
    // The agreement ends with the membership, whichever way that ends.
    p
      .foreignKey({
        name: "agent_skill_law_member_settings_member_fk",
        columns: [t.organizationId, t.userId],
        foreignColumns: [member.organizationId, member.userId],
      })
      .onDelete("cascade"),
    // Account deletion finds a member's rows across organizations.
    p.index("agent_skill_law_member_settings_user_idx").on(t.userId),
    p.check(
      "agent_skill_law_member_settings_answer_check",
      sql`${t.answer} IN (${sqlValueList(LAW_SUGGESTION_COMPUTER_ANSWERS)})`,
    ),
    p.check(
      "agent_skill_law_member_settings_running_check",
      sql`(${t.runningRunId} IS NULL) = (${t.runningUntil} IS NULL) AND (${t.runningRunId} IS NULL OR ${t.answer} = 'agreed')`,
    ),
    ...userOrganizationPolicies("organizationFirst"),
    // The worker reads who agreed and marks the run; account deletion erases.
    p.pgPolicy("agent_skill_law_member_settings_owner", {
      for: "all",
      to: "public",
      using: skillLawMemberSettingsOwner,
      withCheck: skillLawMemberSettingsOwner,
    }),
  ],
);
